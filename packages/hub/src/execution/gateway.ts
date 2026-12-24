/**
 * The LLM gateway: how systems call an LLM. A system's aeye `AI` forwards every request to the hub over its link
 * (the hub is an aeye provider for systems), and the hub runs it like its own calls: on the LLM queue at the run's
 * priority, through the hub AI's hooks (rate limits, budget reservation and settlement, the saved interaction), and
 * against the model the hub picks. The request's schemas come as lenient JSON schema (the code shape) and are rebuilt as
 * `a` schemas; the provider plans them for its model, and what the model wrote is decoded through that plan before it
 * streams back (`AnswerDecoder`): finished tool calls in the code shape under their tool's own name (or with
 * `invalid`, what the model is told), a structured answer as one chunk of its decoded JSON. Then the real cost.
 *
 * The other modalities (embeddings, images, transcription, speech, decisions) go through the same AI as calls, for a system's
 * run or the hub's own work, each answered with its `ModelCall` and cost (the models module's `ModelGateway` is the
 * one caller: it picks the model and turns bytes into content refs).
 */
import type { DecisionResponse } from '@aeye/ai';
import type { Request } from '@aeye/core';
import { retry } from '@ayepi/core/retry';
import { isSettled, MAIN_INSTANCE, SystemName, type ActorId, type InstanceName, type LlmForward, type LlmForwardChunk, type LlmRequest, type ModelChoice, type Priority, type RunId, type SessionId, type TurnId } from '@fnloom/core';
import type { ContentStore } from '../api/index.ts';
import type { ModelSite, SiteAttribution } from '../models/index.ts';
import { actingAsHub } from '../store/acting.ts';
import { Channel } from './channel.ts';
import { BudgetRefused, causeOf, fnError, LlmRateLimited, messageOf } from './errors.ts';
import type { Listened, LlmGateway, Recorded, RunService } from './index.ts';
import type { DecideCall, EmbedCall, Heard, ImageCall, ImageCost, ListenCall, MadeImage, SpeechCall, Spoken, TranscribeCall } from './media.ts';
import type { ModelResolver } from './models.ts';
import type { EngineModel, ExecutionDeps, LlmEngine } from './ports.ts';
import { transientDelay, type ExecutionQueues } from './queues.ts';
import { CallReceipts, LlmCallScope, type HubCallContext } from './scope.ts';
import { servedPerson } from './serving.ts';
import { AnswerDecoder, ChunkWriter, requestFromWire, withContent } from './wire.ts';

/** What the gateway uses. */
export interface GatewayDeps extends Pick<ExecutionDeps, 'store' | 'clock' | 'log' | 'settings'> {
  readonly runs: Pick<RunService, 'get' | 'systemWork' | 'settle'>;
  readonly queues: Pick<ExecutionQueues, 'llm'>;
  readonly llm: LlmEngine;
  readonly models: Pick<ModelResolver, 'resolve'>;
  /** Reads what a system uploaded for its call (`LlmContentPart.ref`). */
  readonly content?: Pick<ContentStore, 'read'>;
  /** Wait between attempts; rejects when the signal aborts (default `abortableSleep`). */
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

/** Why a signal aborted, as an error. */
function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('stopped', { cause: signal.reason });
}

/** Resolves after `ms`, or rejects with the abort reason as soon as `signal` aborts. */
export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(abortError(signal)); return; }
    const timer = setTimeout(() => { signal.removeEventListener('abort', stop); resolve(); }, ms);
    function stop(): void { clearTimeout(timer); reject(abortError(signal)); }
    signal.addEventListener('abort', stop, { once: true });
  });
}

/** The kind of a forwarded failure, as the system's aeye classifies it. */
function errorKind(error: unknown): 'limit' | 'provider' {
  return causeOf(error, BudgetRefused) !== undefined || causeOf(error, LlmRateLimited) !== undefined ? 'limit' : 'provider';
}

/** The hub's LLM gateway. */
export class HubLlmGateway implements LlmGateway {
  readonly #deps: GatewayDeps & Required<Pick<GatewayDeps, 'sleep'>>;

  constructor(deps: GatewayDeps) {
    this.#deps = { ...deps, sleep: deps.sleep ?? abortableSleep };
  }

  async *forward(input: LlmForward & { system: string; turn?: TurnId; instance?: InstanceName }, signal: AbortSignal): AsyncIterable<LlmForwardChunk> {
    // a call outside any run is the system's own work: a run of it, charged to its budgets, settled when the call ends
    const work = input.run === undefined ? await this.#deps.runs.systemWork(SystemName.parse(input.system), input.instance ?? MAIN_INSTANCE) : undefined;
    const scope = await this.#scope(work?.id ?? input.run, input.system);
    if (typeof scope === 'string') {
      if (work !== undefined) await this.#deps.runs.settle(work.id, { status: 'failed', error: fnError('caller', scope, 'refused') });
      yield { type: 'error', kind: 'limit', message: scope };
      return;
    }
    let request: Request;
    try {
      request = requestFromWire(await withContent(input.request, this.#deps.content));
    } catch (error) {
      yield { type: 'error', kind: 'tool', message: messageOf(error) };
      return;
    }
    const metadata = await this.#deps.models.resolve(input.model);
    const channel = new Channel<LlmForwardChunk>();
    const writer = new ChunkWriter();
    let sent = false;
    /** One attempt, holding an LLM slot only while it calls. */
    const attempt = () => this.#deps.queues.llm(scope.priority, async () => {
      // made per attempt: nothing is held over from one that failed before a chunk went out
      const decoder = new AnswerDecoder(request);
      for await (const chunk of this.#deps.llm.streamer(request, { call: scope }, metadata, signal)) {
        sent = true;
        scope.markFirstToken(this.#deps.clock());
        for (const out of decoder.chunk(chunk)) channel.push({ type: 'chunk', chunk: writer.write(out) });
      }
      for (const out of decoder.end()) channel.push({ type: 'chunk', chunk: writer.write(out) });
      const last = scope.last;
      if (last === undefined) throw new Error('the call finished without being recorded');
      channel.push({ type: 'done', usage: last.usage, cost: scope.cost, interaction: last.interaction, model: last.model });
    });
    // a transient limit (rate, budget wait) is retried after the wait it names, between attempts, so the wait holds no
    // slot; nothing is retried once a chunk went out or the caller stopped
    const task = retry(attempt, {
      attempts: this.#deps.settings.execution.FNLOOM_TRANSIENT_TRIES, base: 0, jitter: 0,
      on: (error) => (sent || signal.aborted ? false : transientDelay(error) ?? false),
      sleep: (ms) => this.#deps.sleep(ms, signal),
    }).then(async () => {
      if (work !== undefined) await this.#deps.runs.settle(work.id, { status: 'done', result: null });
    }, async (error: unknown) => {
      this.#deps.log.warn('llm.forward-failed', { run: scope.run, system: input.system, error: messageOf(error) });
      if (work !== undefined) await this.#deps.runs.settle(work.id, { status: 'failed', error: fnError('fatal', messageOf(error), 'model-call') });
      channel.push({ type: 'error', kind: errorKind(error), message: messageOf(error) });
    }).finally(() => { channel.close(); });
    yield* channel;
    await task;
  }

  embed(input: EmbedCall, site: ModelSite, signal: AbortSignal, priority?: Priority): Promise<Recorded<number[][]>> {
    return this.#call(site, signal, (ctx) => this.#deps.llm.embed(input, ctx, signal), priority);
  }

  image(input: ImageCall, site: ModelSite, signal: AbortSignal): Promise<Recorded<MadeImage[]>> {
    return this.#call(site, signal, (ctx) => this.#deps.llm.image(input, ctx, signal));
  }

  estimateImage(input: ImageCall, signal: AbortSignal): Promise<ImageCost> {
    // no queue slot, run or budget: nothing is sent
    return this.#deps.llm.estimateImage(input, {}, signal);
  }

  transcribe(input: TranscribeCall, site: ModelSite, signal: AbortSignal): Promise<Recorded<Heard>> {
    return this.#call(site, signal, (ctx) => this.#deps.llm.transcribe(input, ctx, signal));
  }

  async *listen(input: ListenCall, site: ModelSite, signal: AbortSignal): AsyncIterable<Listened> {
    const channel = new Channel<Listened>();
    let failure: { error: unknown } | undefined;
    // one call held on the queue while it listens: a person is waiting, so the hub's own dictation is interactive
    const task = this.#call(site, signal, async (ctx): Promise<Heard> => {
      let text = '';
      let whole: string | undefined;
      for await (const part of this.#deps.llm.listen(input, ctx, signal)) {
        if (part.delta !== undefined) {
          text += part.delta;
          channel.push({ delta: part.delta });
        }
        if (part.text !== undefined) whole = part.text;
      }
      return { text: (whole ?? text).trim() };
    }, 'interactive').then((done) => { channel.push({ done }); }, (error: unknown) => { failure = { error }; }).finally(() => { channel.close(); });
    yield* channel;
    await task;
    if (failure !== undefined) throw failure.error;
  }

  speech(input: SpeechCall, site: ModelSite, signal: AbortSignal): Promise<Recorded<Spoken>> {
    return this.#call(site, signal, (ctx) => this.#deps.llm.speech(input, ctx, signal));
  }

  decide(input: DecideCall, site: ModelSite, signal: AbortSignal): Promise<Recorded<DecisionResponse>> {
    return this.#call(site, signal, (ctx) => this.#deps.llm.decide(input, ctx, signal));
  }

  async chat(input: { request: LlmRequest; model?: ModelChoice; provider?: string; priority?: Priority }, site: ModelSite, signal: AbortSignal): Promise<Recorded<string>> {
    const request = requestFromWire(input.request);
    const resolved = await this.#deps.models.resolve(input.model);
    const metadata = input.provider === undefined ? resolved : { ...resolved, provider: input.provider };
    return this.#call(site, signal, async (ctx) => {
      // a structured answer comes back decoded through the plan the provider sent it with (the code shape)
      const decoder = new AnswerDecoder(request);
      let text = '';
      for await (const chunk of this.#deps.llm.streamer(request, ctx, metadata, signal)) {
        for (const out of decoder.chunk(chunk)) text += out.content ?? '';
      }
      for (const out of decoder.end()) text += out.content ?? '';
      return text;
    }, input.priority);
  }

  models(): Promise<EngineModel[]> {
    return Promise.resolve(this.#deps.llm.models());
  }

  serves(provider: string): boolean {
    return this.#deps.llm.serves?.(provider) ?? true;
  }

  /**
   * One non-chat call: paid by its run when it has one (refused when a system names a run that isn't its own, or none),
   * on the LLM queue at the run's priority (the hub's own work waits as background), with its record read back.
   */
  #call<T>(site: ModelSite, signal: AbortSignal, call: (ctx: HubCallContext) => Promise<T>, priority?: Priority): Promise<Recorded<T>> {
    // the call's budget checks and records are the hub's, even inside a person's read (a search's query embedding)
    return actingAsHub(() => this.#recorded(site, signal, call, priority));
  }

  async #recorded<T>(site: ModelSite, signal: AbortSignal, call: (ctx: HubCallContext) => Promise<T>, priority?: Priority): Promise<Recorded<T>> {
    const system = 'system' in site ? site.system : undefined;
    // a system's call outside any run is its own work: a run of it, charged to its budgets and recorded as its
    const work = system !== undefined && site.run === undefined ? await this.#deps.runs.systemWork(system, ('instance' in site ? site.instance : undefined) ?? MAIN_INSTANCE) : undefined;
    const purpose = 'purpose' in site ? site.purpose : undefined;
    // the hub's own work is charged to the person it serves: named by its site, or by the work in progress (`serving`)
    const actor = 'purpose' in site ? site.actor ?? servedPerson() : undefined;
    const attributed = { attribution: site.attribution, shares: site.shares };
    // the chat the hub's own work is for, kept on its record (chat suggestions)
    const session = 'purpose' in site ? site.session : undefined;
    if (work === undefined) return this.#callIn(site.run, system, purpose, signal, call, priority, actor, attributed, session);
    try {
      const recorded = await this.#callIn(work.id, system, purpose, signal, call, priority, undefined, attributed);
      await this.#deps.runs.settle(work.id, { status: 'done', result: null });
      return recorded;
    } catch (error) {
      await this.#deps.runs.settle(work.id, { status: 'failed', error: fnError('fatal', messageOf(error), 'model-call') });
      throw error;
    }
  }

  /** One call in a run's scope (none for the hub's own calls). */
  async #callIn<T>(
    run: RunId | undefined, system: SystemName | undefined, purpose: string | undefined, signal: AbortSignal, call: (ctx: HubCallContext) => Promise<T>, priority?: Priority, actor?: ActorId,
    attributed?: SiteAttribution, session?: SessionId,
  ): Promise<Recorded<T>> {
    const scope = run === undefined ? undefined : await this.#scope(run, system);
    if (typeof scope === 'string') throw new Error(scope);
    const receipts = new CallReceipts();
    const ctx: HubCallContext = {
      receipts, ...(scope === undefined ? {} : { call: scope }), ...(purpose === undefined ? {} : { purpose }), ...(scope === undefined && actor !== undefined ? { actor } : {}),
      ...(scope === undefined && session !== undefined ? { session } : {}),
      ...(attributed?.attribution === undefined ? {} : { attribution: attributed.attribution }), ...(attributed?.shares === undefined ? {} : { shares: attributed.shares }),
    };
    if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('stopped');
    const value = await this.#deps.queues.llm(scope?.priority ?? priority ?? 'background', () => call(ctx));
    const last = receipts.last;
    if (last === undefined) throw new Error('the call finished without being recorded');
    return { value, call: last.modelCall, cost: receipts.cost, model: last.model, ...(last.provider === undefined ? {} : { provider: last.provider }) };
  }

  /** The scope that pays for a call made inside a run (by its system, when one forwarded it); a reason when there is none. */
  async #scope(id: RunId | undefined, system: string | undefined): Promise<LlmCallScope | string> {
    if (id === undefined) return 'There is no run to charge the call to.';
    const run = await this.#deps.runs.get(id);
    if (run === undefined) return `There is no run ${id}.`;
    if (system !== undefined && run.system !== system) return `Run ${id} is not ${system}'s.`;
    if (isSettled(run.status)) return `Run ${id} has already finished.`;
    const turn = await this.#deps.store.table('turns').get(run.turn);
    if (turn === undefined) return `Run ${id} names no turn.`;
    return new LlmCallScope({
      run: run.id, turn: run.turn, session: run.session, system: run.system, fn: run.fn, actor: run.actor, iteration: 0, priority: run.priority,
      limits: turn.limits, queuedAt: this.#deps.clock(),
    });
  }
}
