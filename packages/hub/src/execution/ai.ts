/**
 * The hub's one aeye `AI`, the only caller of real providers, for every modality (chat, embeddings, images,
 * transcription, speech, decisions). Its hooks do what the hub promises about every model call: a `ModelCall` record of what it
 * used, cost and took; a budget reservation before it (refused or delayed when a limit is reached) and after it the
 * real cost settled into the ledger: a run's calls against its turn's limits (after a per-model rate check), added to
 * the run; the hub's own work (no run) against the hub, hub-work, person and model budgets (`Ledger.reserveWork`),
 * charged to the person it serves (`HubCallContext.actor`) or the hub; for a run's chat calls, the whole interaction
 * saved.
 *
 * aeye builds one context object per API call and hands the same object to `beforeRequest`, `afterRequest` and
 * `onError`, so the hooks pair a reservation with its settlement through a `WeakMap` keyed by that context.
 */
import type { BaseRequest, BaseResponse, GeneratedImage, Request, Response, Streamer, Usage } from '@aeye/core';
import {
  AI, transcriptionStreaming, type DecisionRequest, type DecisionResponse, type EmbeddingRequest, type ImageEditRequest, type ImageGenerationChunk, type ImageGenerationRequest,
  type LiveTranscriptionRequest, type ModelInfo, type Providers, type SpeechRequest, type TranscriptionRequest,
} from '@aeye/ai';
import { models as knownModels } from '@aeye/models';
import { deprecatedSince, isDeprecated } from '../models/sync.ts';
import { ActorId, CHATGPT_PROVIDER, compact, isFreeVariant, routesItself, ModelProvider, STOPPER_WORDS, zdrBlocked, type CacheSupport, type TextPrices, type LlmInteractionId, type ModelCallFailure, type ModelCallId, type ReservationId, type Usd } from '@fnloom/core';
import { limiter, type Limiter } from '@ayepi/rate';
import type { ModelCallLog, OpenModelCall } from '../metrics/index.ts';
import { executionEnv } from './env.ts';
import { BudgetRefused, EstimateTaken, LlmRateLimited, messageOf } from './errors.ts';
import type { CallSite, Ledger, WorkSite } from './index.ts';
import type { InteractionRecorder } from './interactions.ts';
import type { VaultGuard } from '../vault/guard.ts';
import {
  audioFile, audioMime, sizesOf, unitsOf, type DecideCall, type EmbedCall, type MediaRequest, type Heard, type HeardPart, type ImageCall, type ImageCost, type ListenCall, type MadeImage, type SpeechCall, type Spoken,
  type TranscribeCall,
} from './media.ts';
import type { EngineModel as ModelView, ExecutionBase, LlmEngine, RunCosts } from './ports.ts';
import type { CallReceipts, HubCallContext, HubCallMetadata, LlmCallScope } from './scope.ts';
import { stripRequestPictures } from './picture-privacy.ts';
import { guardStream, type StreamGuardOptions } from './stream-guard.ts';
import { BUILT_IN_MODEL_HOOKS, ModelCallHooks, ModelCallRefused, type ModelCallEnd, type ModelCallHook, type ModelCallVerdict, type ModelCallView } from './model-hooks.ts';
import type { EventBus } from '../bus.ts';
import type { ColdGpuModels } from '../models/cold-gpu.ts';
import { routedProvider, type ModelPools, type PoolLease } from '../models/pools.ts';
import { requestToWire, responseToWire, tokensOf, usageToWire } from './wire.ts';
import { failureOf, ModelStreamTimeout, stopperOf } from './failures.ts';
import { recordToolCosts } from './tool-costs.ts';
import type { HubStore } from '../store/index.ts';

/** The model a call went to, as the hooks see it. */
export interface CallModel {
  readonly id: string;
  readonly provider: string;
  /** Whether it reads a prompt cache, from its model info (`cacheSupportOf`); `unknown` when not said. */
  readonly caching?: CacheSupport | undefined;
  /** Its text prices, per million tokens, for splitting a chat call's cost by part (`tool-costs.ts`). */
  readonly pricing?: TextPrices | undefined;
}

/** A call between its start and its end. */
interface OpenCall {
  /** The run scope that pays for it; absent for the hub's own work. */
  readonly scope: LlmCallScope | undefined;
  readonly receipts: CallReceipts | undefined;
  /** Its modality with its typed request. */
  readonly media: MediaRequest;
  readonly model: CallModel;
  /** Its `ModelCall`. */
  readonly record: OpenModelCall;
  /** The budget hold and where the call is made: a run's site, or the hub's own work. */
  readonly held: { readonly reservation: ReservationId; readonly site: CallSite } | { readonly reservation: ReservationId; readonly work: WorkSite; readonly model: string } | undefined;
  /** The whole request and response, for chat calls a run makes. */
  readonly interaction: LlmInteractionId | undefined;
  /** The call as the model-call hooks see it. */
  readonly view: ModelCallView;
  /** The provider that answered, when a model pool moved the call off the one it started on (`moved`). */
  served?: string;
}

/** The chain with only the built-in hooks. */
const NO_HOOKS = new ModelCallHooks();

/**
 * Whether a model reads a prompt cache, from what its model info says: `yes` with a cached-input price, `no` when
 * it has text prices but none for cached input, `unknown` without prices (a model no list knows, a local one).
 */
export function cacheSupportOf(model: Pick<ModelInfo, 'pricing'> | undefined): CacheSupport {
  const text = model?.pricing.text;
  if (text?.cached !== undefined) return 'yes';
  return text?.input !== undefined || text?.output !== undefined ? 'no' : 'unknown';
}

/** True for a chat request (the hooks also see embedding and other requests, which carry no messages). */
function isChatRequest(request: BaseRequest): request is Request {
  return 'messages' in request && Array.isArray(request.messages);
}

/** True for a chat response. */
/**
 * The model a router picked (`routesItself`: `openrouter/auto`), from what the provider said answered (aeye's
 * `Response.model`, a name when the provider gave one): undefined for any other model, or when it named none.
 */
export function routedModel(requested: string, response: BaseResponse): string | undefined {
  if (!routesItself(requested)) return undefined;
  const served = response.model;
  return typeof served === 'string' && served !== '' && served !== requested ? served : undefined;
}

function isChatResponse(response: BaseResponse): response is Response {
  return 'content' in response && typeof response.content === 'string';
}

/** The purpose of a call no run pays for, when its caller didn't say. */
export const HUB_PURPOSE = 'hub';

/** A call's context attribution and shares, for its budget hold and its ledger line. */
function attributedOf(ctx: HubCallContext): Pick<WorkSite, 'attribution' | 'shares'> {
  return { ...(ctx.attribution === undefined ? {} : { attribution: ctx.attribution }), ...(ctx.shares === undefined ? {} : { shares: ctx.shares }) };
}

/** Who the hub's own work is charged to when it serves no one and the hub's actor isn't given (tests). */
export const HUB_WORK_ACTOR = ActorId.parse('act_hub');

/**
 * The tokens a call is estimated to use, from aeye's estimated usage: every text, reasoning, audio, image and
 * embedding token (what a budget's `maxTokens` holds before the call).
 */
export function estimatedTokens(usage: Usage | undefined): number {
  if (usage === undefined) return 0;
  const sum = (counts: object | undefined): number => Object.values(counts ?? {}).reduce<number>((total, n) => total + (typeof n === 'number' ? n : 0), 0);
  const { text, reasoning, audio, embeddings } = usage;
  return Math.ceil(sum(text) + sum(reasoning) + (audio?.input ?? 0) + (audio?.output ?? 0) + (usage.image?.input ?? 0) + (usage.image?.tokens ?? 0) + (embeddings?.tokens ?? 0));
}

/** What the hooks use. */
export interface HubAiHooksDeps extends Pick<ExecutionBase, 'settings' | 'log' | 'clock'> {
  readonly ledger: Ledger;
  readonly recorder: InteractionRecorder;
  readonly costs: RunCosts;
  /** The record of every model call. */
  readonly calls: ModelCallLog;
  /** Per-model call starts, on the hub's rate store. */
  readonly modelLimit: Limiter;
  /** The vault: its guard masks every secret value in a chat call's messages before the model sees them. */
  readonly vault?: { readonly guard: Pick<VaultGuard, 'maskValue'> } | undefined;
  /** Who the hub's own work is charged to when it serves no one (`HUB_WORK_ACTOR` when absent). */
  readonly hubActor?: ActorId | undefined;
  /** The model-call hooks extensions added (`model-hooks.ts`); only the built-ins when absent. */
  readonly hooks?: ModelCallHooks | undefined;
  /** Where each chat call's cost by part is kept (`tool-costs.ts`); none: not kept. */
  readonly store?: HubStore | undefined;
  /** Where each ended call is told as the auditable event `model.call`. */
  readonly bus?: Pick<EventBus, 'publish'> | undefined;
}

/** Build the per-model call limiter from the execution settings on a rate store. */
export function modelLimiter(settings: ExecutionBase['settings'], store: Parameters<typeof limiter>[0]['store']): Limiter {
  return limiter({
    limit: settings.execution.FNLOOM_MODEL_RATE_LIMIT,
    window: settings.execution.FNLOOM_LLM_RATE_WINDOW,
    algorithm: 'sliding-window',
    prefix: 'llm:model:',
    ...(store === undefined ? {} : { store }),
  });
}

/** How a call ended, for its records. */
interface CallEnd {
  readonly status: 'done' | 'failed' | 'aborted';
  readonly response?: BaseResponse | undefined;
  readonly cost: Usd;
  readonly usage: Usage;
  readonly error?: string | undefined;
  /** Why it failed or was stopped, in the hub's terms. */
  readonly failure?: ModelCallFailure | undefined;
  /** Why a hook refused it, once its records were open. */
  readonly refused?: string | undefined;
}

/**
 * The hub's aeye hooks, around every call of every modality: a `ModelCall` for each; for calls a run pays for, a rate
 * check, a budget hold and its settlement into the ledger and the run; for a run's chat calls, the whole interaction.
 */
export class HubAiHooks {
  readonly #deps: HubAiHooksDeps;
  readonly #open = new WeakMap<object, OpenCall>();
  /**
   * Calls whose stream ended without finishing, by context, until aeye tells the error behind it (`onError` comes after
   * `afterRequest`): their records then say the provider's words and status instead of "the call ended early".
   */
  readonly #ended = new WeakMap<object, { readonly record: ModelCallId; readonly interaction: LlmInteractionId | undefined }>();

  constructor(deps: HubAiHooksDeps) {
    this.#deps = deps;
  }

  /**
   * Before a call, every picture it sends has its location and camera metadata taken out (`picture-privacy.ts`). Then the chain in order (`model-hooks.ts`): the Vault's mask (`vault.mask`); then refuse it if its model
   * is over its rate (`LlmRateLimited`, a run's calls) or a budget would go over (`BudgetRefused`, every call), else
   * hold the estimate, its cost times the margin, and its tokens (`budget`); then open its `ModelCall` and, for a
   * chat call, save the interaction as streaming (`records`). Added hooks run at their places and may refuse it.
   */
  async before(ctx: object & HubCallContext, request: BaseRequest, model: CallModel, estimate: Usd, usage?: Usage): Promise<void> {
    // only estimated: aeye picked the model and priced the call; nothing is held, recorded or sent
    if (ctx.estimating !== undefined) {
      ctx.estimating({ cost: estimate, model: model.id, provider: model.provider });
      throw new EstimateTaken();
    }
    // every picture on its way to a provider loses its location and camera metadata, whatever put it there
    await stripRequestPictures(request);
    const scope = ctx.call;
    // the engine method that made a non-chat call says what it is; anything else is the agent's chat
    const media: MediaRequest | undefined = ctx.media ?? (isChatRequest(request) ? { modality: 'chat', request } : undefined);
    if (media === undefined) throw new Error('a model call the hub did not make through its engine');
    const { modality } = media;
    const view: ModelCallView = {
      modality, request, model: { id: model.id, provider: model.provider }, estimate,
      ...(scope === undefined
        ? compact({ actor: ctx.actor, session: ctx.session, purpose: ctx.purpose ?? HUB_PURPOSE })
        : compact({ run: scope.run, actor: scope.actor, system: scope.system, fn: scope.fn, session: scope.session, purpose: ctx.purpose })),
    };
    let held: OpenCall['held'];
    let opened: Pick<OpenCall, 'record' | 'interaction'> | undefined;
    for (const step of (this.#deps.hooks ?? NO_HOOKS).steps()) {
      if ('hook' in step) {
        const verdict = await this.#ask(step.hook, view).catch(async (error: unknown) => {
          // refused once the records are open: closed as failed, with the reason
          if (opened !== undefined) await this.#finish({ scope, receipts: ctx.receipts, media, model, held, view, ...opened }, { status: 'failed', cost: 0, usage: {}, error: messageOf(error) });
          throw error;
        });
        if (verdict !== undefined) {
          const refused = new ModelCallRefused(step.hook.name, verdict.refuse);
          if (opened !== undefined) await this.#finish({ scope, receipts: ctx.receipts, media, model, held, view, ...opened }, { status: 'failed', cost: 0, usage: {}, error: refused.message, refused: verdict.refuse });
          // refused before its records opened: nothing was held or recorded, so the refusal is told here
          else this.#deps.bus?.publish('model.call', { modality, provider: model.provider, model: model.id, status: 'refused', cost: 0, tokens: 0, refused: verdict.refuse, ...compact({ run: scope?.run, purpose: view.purpose }) });
          throw refused;
        }
      } else if (step.builtIn === 'vault.mask') {
        // a model never sees a secret's value, only its placeholder: a pasted key, a result that slipped past its run's mask
        const guard = this.#deps.vault?.guard;
        if (guard !== undefined && isChatRequest(request)) {
          for (let index = 0; index < request.messages.length; index++) {
            const masked = guard.maskValue(request.messages[index], 'model');
            if (masked.hits.length > 0 && masked.value !== undefined) request.messages[index] = masked.value;
          }
        }
      } else if (step.builtIn === 'budget') {
        held = await this.#reserve(ctx, scope, model, estimate * this.#deps.settings.queue.FNLOOM_BUDGET_MARGIN, estimatedTokens(usage));
      } else {
        const interaction = scope !== undefined && isChatRequest(request) ? await this.#deps.recorder.open(scope, requestToWire(request), model) : undefined;
        const record = await this.#deps.calls.begin({
          modality, provider: model.provider, model: model.id,
          ...(scope === undefined
            ? { purpose: ctx.purpose ?? HUB_PURPOSE, ...(ctx.session === undefined ? {} : { session: ctx.session }) }
            : compact({ run: scope.run, turn: scope.turn, session: scope.session, system: scope.system, fn: scope.fn, priority: scope.priority, purpose: ctx.purpose, iteration: scope.iteration })),
          ...(ctx.attribution === undefined ? {} : { attribution: ctx.attribution }),
        }, scope?.queuedAt ?? this.#deps.clock());
        opened = { record, interaction };
      }
    }
    if (opened === undefined) throw new Error('the records hook did not run');
    this.#open.set(ctx, { scope, receipts: ctx.receipts, media, model, held, view, ...opened });
  }

  /**
   * Whether the added hooks that run before the budget hold (a model policy among them) let this call go to another
   * model: the reason one refuses, or undefined. Nothing is held or recorded; a cold GPU model's call asks before it
   * moves to the admin's fallback (`models/cold-gpu.ts`).
   */
  async allows(ctx: object & HubCallContext, request: BaseRequest, model: CallModel): Promise<string | undefined> {
    const scope = ctx.call;
    const media: MediaRequest | undefined = ctx.media ?? (isChatRequest(request) ? { modality: 'chat', request } : undefined);
    if (media === undefined) return undefined;
    const view: ModelCallView = {
      modality: media.modality, request, model: { id: model.id, provider: model.provider }, estimate: 0,
      ...(scope === undefined
        ? compact({ actor: ctx.actor, session: ctx.session, purpose: ctx.purpose ?? HUB_PURPOSE })
        : compact({ run: scope.run, actor: scope.actor, system: scope.system, fn: scope.fn, session: scope.session, purpose: ctx.purpose })),
    };
    for (const step of (this.#deps.hooks ?? NO_HOOKS).steps()) {
      if (!('hook' in step) || step.order >= BUILT_IN_MODEL_HOOKS.budget) continue;
      const verdict = await this.#ask(step.hook, view);
      if (verdict !== undefined) return verdict.refuse;
    }
    return undefined;
  }

  /** An added hook's verdict on a call. */
  async #ask(hook: ModelCallHook, view: ModelCallView): Promise<ModelCallVerdict> {
    return hook.before === undefined ? undefined : hook.before(view);
  }

  /**
   * Hold a call's estimate: a run's against its turn's limits (after its model's rate), the hub's own work against the
   * budgets that cover it, charged to the person it serves or the hub.
   */
  async #reserve(ctx: HubCallContext, scope: LlmCallScope | undefined, model: CallModel, estimate: Usd, tokens: number): Promise<OpenCall['held']> {
    if (scope !== undefined) {
      const rate = await this.#deps.modelLimit.check(model.id, { now: this.#deps.clock() });
      if (!rate.allowed) throw new LlmRateLimited(model.id, rate.retryAfter);
      const site: CallSite = { fn: scope.fn, model: model.id, ...(scope.system === undefined ? {} : { system: scope.system }), ...attributedOf(ctx) };
      const reserved = await this.#deps.ledger.reserve({ limits: scope.limits, estimate, tokens, run: scope.run, site });
      if (!reserved.ok) throw new BudgetRefused(reserved.reason, reserved.budget, reserved.wait, reserved.limit);
      return { reservation: reserved.reservation, site };
    }
    const work: WorkSite = { purpose: ctx.purpose ?? HUB_PURPOSE, actor: ctx.actor ?? this.#deps.hubActor ?? HUB_WORK_ACTOR, ...attributedOf(ctx) };
    const reserved = await this.#deps.ledger.reserveWork({ work, estimate, tokens, model: model.id });
    if (!reserved.ok) throw new BudgetRefused(reserved.reason, reserved.budget, reserved.wait, reserved.limit);
    return { reservation: reserved.reservation, work, model: model.id };
  }

  /**
   * After a call (finished, or ended early with what it streamed): settle the real cost and close its records as done,
   * aborted (its caller stopped it) or failed.
   */
  async after(ctx: object, response: BaseResponse, complete: boolean, aborted: boolean, usage: Usage, cost: Usd): Promise<void> {
    const call = this.#take(ctx);
    if (call === undefined) return;
    if (complete) return this.#finish(call, { status: 'done', response, cost, usage });
    if (aborted) {
      // what stopped it: the step's own signal says why (a newer message, the person, a limit), else aeye's
      const signal = 'signal' in ctx && ctx.signal instanceof AbortSignal ? ctx.signal : undefined;
      const reason: unknown = call.scope?.signal?.aborted === true ? call.scope.signal.reason : signal?.reason;
      // the stream guard stopped it because the model went quiet: a failure (timed out), tried again as one
      if (reason instanceof ModelStreamTimeout) return this.#finish(call, { status: 'failed', response, cost, usage, ...failureOf(reason) });
      const by = stopperOf(reason);
      return this.#finish(call, { status: 'aborted', response, cost, usage, error: STOPPER_WORDS[by], failure: { kind: 'stopped', by } });
    }
    // ended early: the provider's error, when there was one, arrives next (`failed`) and is written on the records
    this.#ended.set(ctx, { record: call.record.id, interaction: call.interaction });
    await this.#finish(call, { status: 'failed', response, cost, usage, failure: { kind: 'ended' } });
  }

  /**
   * A pooled call moved to another instance of its model (`models/pools.ts`): its `ModelCall`, receipt and event name
   * the provider that answered.
   */
  moved(ctx: object, provider: string): void {
    const call = this.#open.get(ctx);
    if (call === undefined) return;
    call.served = provider;
    call.record.moved?.(provider);
  }

  /** A call failed before `after` could run (a non-streaming call, or a refused one): release what it held. */
  async failed(ctx: object | undefined, error: unknown): Promise<void> {
    if (ctx === undefined) return;
    const call = this.#take(ctx);
    const why = failureOf(error);
    if (call !== undefined) {
      await this.#finish(call, { status: 'failed', cost: 0, usage: {}, ...why });
      return;
    }
    // its stream already ended and closed the records: say why on them now
    const ended = this.#ended.get(ctx);
    if (ended === undefined) return;
    this.#ended.delete(ctx);
    await this.#deps.calls.amend?.(ended.record, why);
    if (ended.interaction !== undefined) await this.#deps.recorder.amend(ended.interaction, why);
  }

  /** Settle, record on the run and the scope, and close the interaction and the model call. */
  async #finish(call: OpenCall, end: CallEnd): Promise<void> {
    const { scope, record, media } = call;
    const { modality } = media;
    const measured = unitsOf(media, end.response, end.usage);
    const units = measured.modality === 'chat' ? { ...measured, caching: call.model.caching ?? 'unknown' } : measured;
    const wire = usageToWire(end.usage);
    const tokens = units.modality === 'chat' ? tokensOf(wire) : 'tokens' in units ? units.tokens ?? 0 : 0;
    const held = call.held;
    if (held !== undefined && 'site' in held && scope !== undefined) {
      const { shares, ...site } = held.site;
      await this.#deps.ledger.settle(held.reservation, {
        cost: end.cost, tokens, actor: scope.actor, run: scope.run, modelCall: record.id, ...site,
        ...(call.interaction === undefined ? {} : { llmCall: call.interaction }),
        ...(scope.session === undefined ? {} : { session: scope.session }),
      }, shares);
    } else if (held !== undefined && 'work' in held) {
      await this.#deps.ledger.settle(held.reservation, {
        cost: end.cost, tokens: Math.max(0, Math.round(tokens)), actor: held.work.actor, purpose: held.work.purpose, model: held.model, modelCall: record.id,
        ...(held.work.attribution === undefined ? {} : { attribution: held.work.attribution }),
      }, held.work.shares);
    }
    if (call.interaction !== undefined) {
      const response = end.response !== undefined && isChatResponse(end.response) ? responseToWire(end.response, end.status === 'done') : undefined;
      const routedTo = end.response === undefined ? undefined : routedModel(call.model.id, end.response);
      await this.#deps.recorder.close(call.interaction, { status: end.status, response, usage: wire, cost: end.cost, error: end.error, failure: end.failure, modelCall: record.id, routedTo }, scope?.firstTokenAt);
      // what each part of the call (each fn's definition, args and carried results) cost of it
      if (scope !== undefined && this.#deps.store !== undefined && isChatRequest(media.request)) {
        await recordToolCosts(this.#deps.store, this.#deps.log, {
          modelCall: record.id, interaction: call.interaction, run: scope.run, turn: scope.turn, session: scope.session, actor: scope.actor, model: call.model.id,
          iteration: scope.iteration, request: requestToWire(media.request), response, usage: wire, cost: end.cost, prices: call.model.pricing, at: this.#deps.clock(),
        });
      }
    }
    if (scope !== undefined) {
      if (end.cost > 0) await this.#deps.costs.addCost(scope.run, end.cost);
      if (tokens > 0) await this.#deps.costs.addTokens(scope.run, tokens);
    }
    if (scope?.firstTokenAt !== undefined) record.firstByte(scope.firstTokenAt);
    if (end.status === 'done') {
      await record.done({ units, cost: end.cost, ...sizesOf(media, end.response), ...(call.interaction === undefined ? {} : { interaction: call.interaction }) });
    } else {
      await record.failed(end.error ?? (end.status === 'aborted' ? 'stopped by its caller' : 'the call ended early'), end.status === 'aborted', call.interaction, { units, cost: end.cost, failure: end.failure });
    }
    if (scope !== undefined && call.interaction !== undefined) scope.record({ interaction: call.interaction, modelCall: record.id, model: call.model.id, cost: end.cost, usage: wire });
    call.receipts?.record({ modelCall: record.id, model: call.model.id, cost: end.cost, provider: call.served ?? call.model.provider });
    this.#deps.log.info('llm.settled', {
      run: scope?.run ?? null, modality, call: record.id, interaction: call.interaction ?? null, model: call.model.id, status: end.status, cost: end.cost, tokens,
    });
    const ended: ModelCallEnd = { status: end.status, cost: end.cost, tokens, error: end.error, call: record.id };
    for (const step of (this.#deps.hooks ?? NO_HOOKS).steps()) {
      if (!('hook' in step) || step.hook.after === undefined) continue;
      try {
        await step.hook.after(call.view, ended);
      } catch (error) {
        this.#deps.log.error('llm.hook.after.failed', { hook: step.hook.name, call: record.id, error: messageOf(error) });
      }
    }
    this.#deps.bus?.publish('model.call', {
      call: record.id, modality, provider: call.served ?? call.model.provider, model: call.model.id, status: end.status, cost: end.cost, tokens,
      ...compact({ run: scope?.run, purpose: call.view.purpose, refused: end.refused }),
    });
  }

  #take(ctx: object): OpenCall | undefined {
    const call = this.#open.get(ctx);
    this.#open.delete(ctx);
    return call;
  }
}

/** What the hub AI is made from. */
export interface HubAiInput {
  readonly providers: Providers;
  readonly hooks: Pick<HubAiHooks, 'before' | 'after' | 'failed'> & Partial<Pick<HubAiHooks, 'moved' | 'allows'>>;
  /**
   * The model pools (`models/pools.ts`): a chat or decision call to a member of a pool is spread over the pool's
   * instances and moves to another when one fails. None: every call goes to the provider picked.
   */
  readonly pools?: Pick<ModelPools, 'of'> | undefined;
  /**
   * Models served by GPU pools that scale (`models/cold-gpu.ts`): a call waits for a GPU worker to answer and says so,
   * up to the admin's limit; while one is cold, calls someone waits on go to the admin's fallback model.
   */
  readonly cold?: Pick<ColdGpuModels, 'isGpu' | 'fallbackFor' | 'fallbackModel' | 'wrap'> | undefined;
  /** The models selection can pick from; defaults to `@aeye/models`. */
  readonly models?: ModelInfo[];
  readonly log: ExecutionBase['log'];
  /**
   * Every call requires zero data retention (the admin's `zdr` hub option): aeye picks only models that can be called
   * keeping nothing, refuses a named one that can't before sending, and each provider sends what holds it.
   */
  readonly zdr?: boolean;
}

/**
 * An image call's usage priced the way its model prices pictures. aeye prices each picture by the quality and size it
 * was asked for (`ImageQuality`, `1024x1024`), and a model priced per picture under other names (Replicate's
 * `standard`) or only some sizes comes to $0 for it: a budget would hold a fallback cent and settle nothing. Each
 * picture without a price of its own is counted at the model's nearest priced one instead: the quality asked for when
 * priced, else the model's first priced quality (aeye's own choice when none is asked for); within it, the same size,
 * else the nearest by area. Usage of a model priced by tokens, or already priced, comes back as it was.
 */
export function pricedImageUsage(model: Pick<ModelInfo, 'pricing'>, usage: Usage): Usage {
  const priced = model.pricing.image?.output ?? [];
  const outputs = usage.image?.output;
  if (priced.length === 0 || outputs === undefined || outputs.length === 0) return usage;
  const output = outputs.map((wanted) => {
    const tier = priced.find((entry) => entry.quality === wanted.quality) ?? priced[0];
    if (tier === undefined || tier.sizes.length === 0) return wanted;
    const area = wanted.size.width * wanted.size.height;
    const size = tier.sizes.find((s) => s.width === wanted.size.width && s.height === wanted.size.height)
      ?? [...tier.sizes].sort((a, b) => Math.abs(a.width * a.height - area) - Math.abs(b.width * b.height - area))[0];
    if (size === undefined || (tier.quality === wanted.quality && size.width === wanted.size.width && size.height === wanted.size.height)) return wanted;
    return { ...wanted, quality: tier.quality, size: { width: size.width, height: size.height } };
  });
  return output.some((entry, index) => entry !== outputs[index]) ? { ...usage, image: { ...usage.image, output } } : usage;
}

/**
 * A model aeye's data marks deprecated (its provider no longer lists it, or says so; `models/sync.ts`), with the day it
 * was first missing when known.
 */
export function deprecationOf(model: Pick<ModelInfo, 'metadata'>): Pick<ModelView, 'deprecated' | 'deprecatedSince'> {
  if (!isDeprecated(model)) return {};
  const since = deprecatedSince(model);
  return { deprecated: true, ...(since === undefined ? {} : { deprecatedSince: since }) };
}

/** Make the hub's aeye `AI` with its hooks installed. */
export function createHubAi(input: HubAiInput) {
  const { hooks, log, pools, cold } = input;
  /** Each pooled call's first lease, by its context, so a call refused before it reached its member releases it. */
  const leases = new WeakMap<object, PoolLease>();
  const settle = (promise: Promise<void>, what: string): Promise<void> =>
    promise.catch((error: unknown) => { log.error('llm.hook-failed', { hook: what, error: messageOf(error) }); });
  return AI.with<HubCallContext, Pick<HubCallMetadata, 'provider'>>()
    .providers(input.providers)
    .create({
      models: input.models ?? knownModels,
      // a person's ChatGPT plan costs nothing per token, so every choice by cost would land on it: it is used only when named
      defaultMetadata: { providers: { deny: [CHATGPT_PROVIDER] }, ...(input.zdr === true ? { zdr: true } : {}) },
    })
    .withHooks({
      onModelSelected: async (ctx, request, selected) => {
        // a cold GPU-pool model (no worker started within the admin's limit): a call someone waits on goes to the
        // admin's fallback model, when there is one and the hub's checks (the model policy among them) allow it for this
        // call; refused, the call stays on the GPU model and waits its turn like any other
        const coldFallback = await (async () => {
          const fallback = cold === undefined || ctx.call === undefined || ctx.estimating !== undefined ? undefined : cold.fallbackFor(selected.model.provider, selected.model.id);
          const model = fallback === undefined ? undefined : ctx.ai.registry.getModel(fallback);
          const provider = model === undefined ? undefined : ctx.ai.registry.getProvider(model.provider);
          if (model === undefined || provider === undefined) return undefined;
          const refused = await hooks.allows?.(ctx, request, { id: model.id, provider: model.provider });
          if (refused !== undefined) {
            log.info('models.gpu.fallback.refused', { from: `${selected.model.provider}/${selected.model.id}`, to: fallback, why: refused });
            return undefined;
          }
          return { model, provider };
        })();
        const picked = ((): typeof selected | undefined => {
        const pinned = ctx.metadata?.provider;
        let chosen = selected;
        if (coldFallback !== undefined) {
          log.info('models.gpu.fallback', { from: `${chosen.model.provider}/${chosen.model.id}`, to: `${coldFallback.model.provider}/${coldFallback.model.id}` });
          return { ...chosen, model: coldFallback.model, provider: coldFallback.provider };
        }
        if (pinned !== undefined && selected.model.provider !== pinned) {
          const provider = ctx.ai.registry.getProvider(pinned);
          if (provider === undefined) throw new Error(`The provider ${pinned} is not set up.`);
          // the pinned provider's own record of the model when it lists one (its prices), else the same model under it
          chosen = { ...selected, model: ctx.ai.registry.getModel(`${pinned}/${selected.model.id}`) ?? { ...selected.model, provider: pinned }, provider };
        }
        // a chat or decision call to an instance of a pooled model goes to the instance that should answer soonest, and
        // moves to another if that one fails before answering (an estimate only prices, so it never takes a member)
        const modality = ctx.media?.modality ?? 'chat';
        const pool = pools === undefined || ctx.estimating !== undefined || (modality !== 'chat' && modality !== 'decide') ? undefined : pools.of(chosen.model.provider, chosen.model.id);
        const first = pool?.choose();
        if (pool === undefined || first === undefined) return chosen === selected ? undefined : chosen;
        // the member counts the call from now, so calls chosen at once spread; a call that never reaches it lets it go
        const lease = pool.begin(first);
        leases.set(ctx, lease);
        const routed = routedProvider({
          pool, first, log, lease, provider: (key) => ctx.ai.registry.getProvider(key), moved: (to) => { hooks.moved?.(ctx, to); }, aborted: () => ctx.signal?.aborted === true,
        });
        const model = first === chosen.model.provider ? chosen.model : ctx.ai.registry.getModel(`${first}/${chosen.model.id}`) ?? { ...chosen.model, provider: first };
        return { ...chosen, model, provider: routed };
        })();
        const result = picked ?? selected;
        // a model a GPU pool serves: its calls wait for a GPU worker to answer and say so (an estimate never waits)
        if (cold === undefined || ctx.estimating !== undefined || !cold.isGpu(result.model.provider, result.model.id)) return picked;
        const call = {
          run: ctx.call?.run, aborted: () => ctx.signal?.aborted === true,
          // past the limit, the call itself goes to the admin's fallback model, when the hub's checks allow it for this call
          fallback: async () => {
            const id = cold.fallbackModel(result.model.provider, result.model.id);
            const model = id === undefined ? undefined : ctx.ai.registry.getModel(id);
            const provider = model === undefined ? undefined : ctx.ai.registry.getProvider(model.provider);
            if (model === undefined || provider === undefined) return undefined;
            const refused = await hooks.allows?.(ctx, request, { id: model.id, provider: model.provider });
            if (refused !== undefined) return { refused };
            hooks.moved?.(ctx, model.provider);
            return { provider, model, price: (usage: Usage) => ctx.ai.calculateCost(model, usage) };
          },
        };
        return { ...result, provider: cold.wrap(result.provider, { provider: result.model.provider, model: result.model.id }, call) };
      },
      beforeRequest: (ctx, request, selected, usage, estimate) => {
        // a picture priced under another quality or size than asked: priced as the model prices it (`pricedImageUsage`)
        const priced = ctx.media?.modality === 'image' ? pricedImageUsage(selected.model, usage) : usage;
        const held = priced === usage ? estimate : ctx.ai.guardEstimate(selected.model, ctx.ai.calculateCost(selected.model, priced), 'image');
        return hooks.before(ctx, request, { id: selected.model.id, provider: selected.model.provider, caching: cacheSupportOf(selected.model), pricing: selected.model.pricing.text }, held, priced);
      },
      afterRequest: (ctx, _request, response, complete, selected, usage, cost) => {
        // a provider that reported no cost: the pictures priced as the model prices them, like the estimate
        const priced = ctx.media?.modality === 'image' && usage.cost === undefined ? pricedImageUsage(selected.model, usage) : usage;
        const settled = priced === usage ? cost : ctx.ai.calculateCost(selected.model, priced);
        return settle(hooks.after(ctx, response, complete, ctx.signal?.aborted === true, priced, settled), 'afterRequest');
      },
      onError: (type, message, error, ctx) => {
        if (ctx !== undefined) leases.get(ctx)?.release();
        if (error instanceof EstimateTaken) return;
        // the provider's own words and status, not only aeye's "Chat streaming failed"
        const why = failureOf(error ?? message);
        log.warn('llm.error', { type, message, error: why.error, kind: why.failure.kind, ...(why.failure.status === undefined ? {} : { status: why.failure.status }) });
        void settle(hooks.failed(ctx, error ?? message), 'onError');
      },
    });
}

/** The hub AI's type. */
export type HubAi = ReturnType<typeof createHubAi>;

/**
 * The hub AI behind a switch: callers keep this one engine while `use` swaps in an AI built with new providers (an
 * admin configured one). Calls already streaming finish on the AI they started on.
 */
export class SwitchingLlm implements LlmEngine {
  #current: LlmEngine;
  /** The keys of the providers the current AI was built with. */
  #keys: ReadonlySet<string>;
  readonly #make: (providers: Providers) => RefreshableEngine;

  constructor(make: (providers: Providers) => RefreshableEngine, providers: Providers) {
    this.#make = make;
    this.#current = make(providers);
    this.#keys = new Set(Object.keys(providers));
  }

  /** Whether the AI calls switch to now has this provider (a pin to one it hasn't is refused as not set up). */
  serves(provider: string): boolean {
    return this.#keys.has(provider);
  }

  get streamer(): Streamer<HubCallContext, HubCallMetadata> {
    return this.#current.streamer;
  }

  embed(input: EmbedCall, ctx: HubCallContext, signal?: AbortSignal): Promise<number[][]> {
    return this.#current.embed(input, ctx, signal);
  }

  image(input: ImageCall, ctx: HubCallContext, signal?: AbortSignal): Promise<MadeImage[]> {
    return this.#current.image(input, ctx, signal);
  }

  estimateImage(input: ImageCall, ctx: HubCallContext, signal?: AbortSignal): Promise<ImageCost> {
    return this.#current.estimateImage(input, ctx, signal);
  }

  transcribe(input: TranscribeCall, ctx: HubCallContext, signal?: AbortSignal): Promise<Heard> {
    return this.#current.transcribe(input, ctx, signal);
  }

  listen(input: ListenCall, ctx: HubCallContext, signal?: AbortSignal): AsyncIterable<HeardPart> {
    return this.#current.listen(input, ctx, signal);
  }

  speech(input: SpeechCall, ctx: HubCallContext, signal?: AbortSignal): Promise<Spoken> {
    return this.#current.speech(input, ctx, signal);
  }

  decide(input: DecideCall, ctx: HubCallContext, signal?: AbortSignal): Promise<DecisionResponse> {
    return this.#current.decide(input, ctx, signal);
  }

  models(): ModelView[] {
    return this.#current.models();
  }

  /**
   * Build the AI again with these providers, and ask each for the models it serves before calls switch over, so a
   * provider whose models no list knows (a local Ollama) offers them at once.
   */
  async use(providers: Providers): Promise<void> {
    const next = this.#make(providers);
    await next.refresh();
    this.#current = next;
    this.#keys = new Set(Object.keys(providers));
  }
}

/** An engine that can ask its providers for the models they serve now. */
export interface RefreshableEngine extends LlmEngine {
  refresh(): Promise<void>;
}

/** A request's model, when the metadata names one (weights choose a model instead). */
function modelOf(metadata: HubCallMetadata): { model?: string } {
  return metadata.model === undefined ? {} : { model: metadata.model };
}

/**
 * An embedding model's vectors and task prefixes from aeye's model data (`ModelInfo.embedding`), as the hub's model
 * view carries them; undefined for other models or when aeye says neither.
 */
export function embeddingOf(model: Pick<ModelInfo, 'capabilities' | 'embedding'>): ModelView['embedding'] {
  if (!model.capabilities.has('embedding') && !model.capabilities.has('imageEmbedding')) return undefined;
  const { dimensions, prefixes } = model.embedding ?? {};
  const known = { ...(dimensions === undefined ? {} : { dimensions }), ...(prefixes === undefined ? {} : { prefixes: { ...prefixes } }) };
  return Object.keys(known).length === 0 ? undefined : known;
}

/**
 * A model's zero data retention as the hub's model view carries it (`zdr.ts`): whether its provider can call it
 * keeping nothing (`zdrReason` when not, from aeye's model data and the provider's account), and while the hub
 * requires it, why it can't be picked (`blocked`).
 */
export function zdrOf(refusal: string | undefined, required: boolean): Pick<ModelView, 'zdr' | 'zdrReason' | 'blocked'> {
  if (refusal === undefined) return { zdr: true };
  return { zdr: false, zdrReason: refusal, ...(required ? { blocked: zdrBlocked(refusal) } : {}) };
}

/** The aeye context of a non-chat call: the hub's part, its selection metadata and its stop signal. */
function contextOf(ctx: HubCallContext, media: MediaRequest, metadata: HubCallMetadata, signal: AbortSignal | undefined): HubCallContext & { metadata: HubCallMetadata; signal?: AbortSignal } {
  return { ...ctx, media, metadata, ...(signal === undefined ? {} : { signal }) };
}

/** An image call as aeye's request: an edit when it sends a picture, else a generation; `streamed` asks for its drafts. */
function imageRequest(input: ImageCall, streamed: boolean): ImageGenerationRequest | ImageEditRequest {
  const base: ImageGenerationRequest = {
    prompt: input.prompt, responseFormat: 'b64_json', outputFormat: input.format ?? 'png', ...modelOf(input.metadata),
    ...(input.size === undefined ? {} : { size: input.size }), ...(input.count === undefined ? {} : { n: input.count }),
    ...(input.quality === undefined ? {} : { quality: input.quality }), ...(input.background === undefined ? {} : { background: input.background }),
    ...(input.seed === undefined ? {} : { seed: input.seed }), ...(streamed && input.drafts !== undefined ? { streamCount: input.drafts } : {}),
  };
  if (input.image === undefined) return base;
  const file = (picture: MadeImage, name: string): File => new File([new Uint8Array(picture.bytes)], `${name}.${picture.mime.split('/')[1] ?? 'png'}`, { type: picture.mime });
  return {
    ...base,
    image: file(input.image, 'image'),
    ...(input.mask === undefined ? {} : { mask: file(input.mask, 'mask') }),
    ...(input.references === undefined || input.references.length === 0 ? {} : { references: input.references.map((picture, index) => file(picture, `reference-${index + 1}`)) }),
    ...(input.fidelity === undefined ? {} : { inputFidelity: input.fidelity }),
  };
}

/** The type of the pictures an image call asked for. */
function imageMime(format: ImageCall['format']): string {
  return format === 'jpeg' ? 'image/jpeg' : format === 'webp' ? 'image/webp' : 'image/png';
}

/** A picture a model answered with: its bytes (fetched when it gave a link) and type. */
async function madeImage(image: GeneratedImage, mime: string, signal: AbortSignal | undefined): Promise<MadeImage> {
  if (image.b64_json !== undefined) return { bytes: Uint8Array.from(Buffer.from(image.b64_json, 'base64')), mime };
  if (image.url === undefined) throw new Error('the image model answered with no image');
  const fetched = await fetch(image.url, signal === undefined ? {} : { signal });
  return { bytes: new Uint8Array(await fetched.arrayBuffer()), mime: fetched.headers.get('content-type') ?? mime };
}

/** The hub AI as the agent loop and gateway use it. */
export class AeyeLlm implements RefreshableEngine {
  readonly #ai: HubAi;
  readonly streamer: Streamer<HubCallContext, HubCallMetadata>;
  /**
   * Each model's view, kept by the model's own object: the model list replaces a model's object whenever anything about
   * it changes (a refresh, new pricing, an override), so a kept view is never stale. Dropped whole when the providers or
   * the zero data retention requirement it was made under change (`#viewsFor`).
   */
  #views = new WeakMap<ModelInfo, ModelView | null>();
  #viewsFor = '';

  /** `guard`: the stream guard's settings (`stream-guard.ts`); `FNLOOM_STREAM_BLANK_RUN`'s default, and no waits, when absent. */
  constructor(ai: HubAi, guard: StreamGuardOptions<HubCallContext> = { blankRun: executionEnv.get('FNLOOM_STREAM_BLANK_RUN') }) {
    this.#ai = ai;
    this.streamer = guardStream(ai.chat.createStreamer(), guard);
  }

  /** Ask every provider for the models it serves (a provider that can't answer keeps the known list's models). */
  refresh(): Promise<void> {
    return this.#ai.models.refresh();
  }

  async embed(input: EmbedCall, ctx: HubCallContext, signal?: AbortSignal): Promise<number[][]> {
    // `task`: aeye puts the model's prefix for it before each text, or sends the API's task type
    const request: EmbeddingRequest = { inputs: [...input.inputs], ...modelOf(input.metadata), ...(input.task === undefined ? {} : { task: input.task }) };
    const response = await this.#ai.embed.get(request, contextOf(ctx, { modality: 'embed', request }, input.metadata, signal));
    return [...response.embeddings].sort((a, b) => a.index - b.index).map((e) => e.embedding);
  }

  /**
   * Images made (`ai.image.generate`) or, with a picture, edited (`ai.image.edit`). With drafts asked for and someone
   * to hear them, the call streams: each draft goes to `onDraft` as it comes, and only the finished pictures come back.
   */
  async image(input: ImageCall, ctx: HubCallContext, signal?: AbortSignal): Promise<MadeImage[]> {
    const onDraft = (input.drafts ?? 0) > 0 ? input.onDraft : undefined;
    const streamed = onDraft !== undefined;
    const request = imageRequest(input, streamed);
    const context = contextOf(ctx, { modality: 'image', request }, input.metadata, signal);
    const mime = imageMime(input.format);
    if (onDraft === undefined) {
      const response = 'image' in request ? await this.#ai.image.edit.get(request, context) : await this.#ai.image.generate.get(request, context);
      return Promise.all(response.images.map((image) => madeImage(image, mime, signal)));
    }
    const chunks: AsyncIterable<ImageGenerationChunk> = 'image' in request ? this.#ai.image.edit.stream(request, context) : this.#ai.image.generate.stream(request, context);
    const made: MadeImage[] = [];
    let drafted = 0;
    for await (const chunk of chunks) {
      if (chunk.image === undefined) continue;
      const image = await madeImage(chunk.image, mime, signal);
      if (chunk.done === true) made.push(image);
      else await onDraft(image, drafted++);
    }
    return made;
  }

  /**
   * What an image call would cost, on the model aeye would pick (or the one named) and its provider: aeye's own priced
   * estimate, taken in the hooks before anything is held or sent (`HubCallContext.estimating`). The pinned provider,
   * zero data retention and the model's own parameters apply as they would to the call.
   */
  async estimateImage(input: ImageCall, ctx: HubCallContext, signal?: AbortSignal): Promise<ImageCost> {
    const request = imageRequest(input, false);
    let taken: ImageCost | undefined;
    const context = { ...contextOf(ctx, { modality: 'image', request }, input.metadata, signal), estimating: (estimate: ImageCost) => { taken = estimate; } };
    try {
      if ('image' in request) await this.#ai.image.edit.get(request, context);
      else await this.#ai.image.generate.get(request, context);
    } catch (error) {
      if (taken !== undefined && error instanceof EstimateTaken) return taken;
      throw error;
    }
    throw new Error('the image call ran when it was only to be estimated');
  }

  async transcribe(input: TranscribeCall, ctx: HubCallContext, signal?: AbortSignal): Promise<Heard> {
    const request: TranscriptionRequest = {
      audio: audioFile(input.audio, input.mime), ...modelOf(input.metadata), ...(input.language === undefined ? {} : { language: input.language }),
    };
    const response = await this.#ai.transcribe.get(request, contextOf(ctx, { modality: 'transcribe', request }, input.metadata, signal));
    return {
      text: response.text,
      ...(response.segments === undefined ? {} : { segments: response.segments.map((s) => ({ start: s.start, end: s.end, text: s.text })) }),
    };
  }

  /**
   * Speech heard while it is recorded, through aeye's `transcribe.live`: a model that hears live gets the PCM as it
   * comes and its text streams back; any other gets the whole clip when it ends. One model call (modality
   * `transcribe`), its seconds from the PCM heard.
   */
  async *listen(input: ListenCall, ctx: HubCallContext, signal?: AbortSignal): AsyncIterable<HeardPart> {
    const request: LiveTranscriptionRequest = {
      audio: { chunks: input.audio, sampleRate: input.sampleRate }, ...modelOf(input.metadata), ...(input.language === undefined ? {} : { language: input.language }),
    };
    for await (const chunk of this.#ai.transcribe.live.stream(request, contextOf(ctx, { modality: 'transcribe', request }, input.metadata, signal))) {
      if (chunk.delta !== undefined && chunk.delta !== '') yield { delta: chunk.delta };
      if (chunk.text !== undefined) yield { text: chunk.text };
    }
  }

  async speech(input: SpeechCall, ctx: HubCallContext, signal?: AbortSignal): Promise<Spoken> {
    const format = input.format === 'ogg' ? 'opus' : input.format;
    const request: SpeechRequest = {
      text: input.text, ...modelOf(input.metadata), ...(input.voice === undefined ? {} : { voice: input.voice }), ...(format === undefined ? {} : { responseFormat: format }),
    };
    const response = await this.#ai.speech.get(request, contextOf(ctx, { modality: 'speech', request }, input.metadata, signal));
    return { audio: new Uint8Array(await new Response(response.audio).arrayBuffer()), mime: audioMime(response.responseFormat ?? format) };
  }

  /** One decision call; aeye refuses one over the model's `maxQuestions` or `maxRequestBytes` (callers split, `models/decide.ts`). */
  decide(input: DecideCall, ctx: HubCallContext, signal?: AbortSignal): Promise<DecisionResponse> {
    const images = input.images?.map((image) => `data:${image.mime};base64,${Buffer.from(image.bytes).toString('base64')}`);
    const request: DecisionRequest = { input: input.input, questions: input.questions, ...(images === undefined ? {} : { images }), ...modelOf(input.metadata) };
    return this.#ai.decide.get(request, contextOf(ctx, { modality: 'decide', request }, input.metadata, signal));
  }

  /**
   * The models of the providers this AI was built with, each once (the model list also knows models of providers it
   * lacks, and can hold a model both from the given list and from its provider): configured providers by kind, and
   * the providers connected systems bring (`<system>/<name>`).
   */
  models(): ModelView[] {
    const providers = new Set(Object.keys(this.#ai.providers));
    const required = this.#ai.config.defaultMetadata?.zdr === true;
    const under = `${[...providers].sort().join(',')}|${String(required)}`;
    if (under !== this.#viewsFor) {
      this.#views = new WeakMap();
      this.#viewsFor = under;
    }
    const seen = new Set<string>();
    const out: ModelView[] = [];
    // aeye's list leaves out models that run only in provider batches (`batchOnly`): no live call can use one
    for (const model of this.#ai.models.list()) {
      let view = this.#views.get(model);
      if (view === undefined) {
        view = this.#view(model, providers, required);
        this.#views.set(model, view);
      }
      if (view === null) continue;
      const key = `${view.provider}/${view.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(view);
    }
    return out;
  }

  /** One model's view, or null for a model no live call of these providers can use. */
  #view(model: ModelInfo, providers: ReadonlySet<string>, required: boolean): ModelView | null {
    const kind = ModelProvider.safeParse(model.provider);
    if (model.batchOnly === true || !kind.success || !providers.has(kind.data)) return null;
    // a provider's free variant is listed without a price: it costs nothing, which isn't the same as not knowing
    const listed = model.pricing.text;
    const text: typeof listed = listed?.input === undefined && listed?.output === undefined && isFreeVariant(model.id) ? { input: 0, output: 0 } : listed;
    return {
      id: model.id, provider: kind.data, name: model.name, contextWindow: model.contextWindow, capabilities: [...model.capabilities], tier: model.tier,
      // a provider that doesn't know the cap says 0: no cap is known then
      ...(model.maxOutputTokens === undefined || model.maxOutputTokens < 1 ? {} : { maxOutputTokens: Math.floor(model.maxOutputTokens) }),
      ...(model.maxQuestions === undefined ? {} : { maxQuestions: model.maxQuestions }),
      ...(model.maxRequestBytes === undefined ? {} : { maxRequestBytes: model.maxRequestBytes }),
      ...(text?.input === undefined && text?.output === undefined ? {} : { pricing: { input: text.input ?? 0, output: text.output ?? 0, ...(text.cached === undefined ? {} : { cached: text.cached }) } }),
      ...(embeddingOf(model) === undefined ? {} : { embedding: embeddingOf(model) }),
      ...(model.imageMask === undefined ? {} : { imageMask: model.imageMask }),
      ...(model.capabilities.has('hearing') ? { transcription: transcriptionStreaming(model) } : {}),
      ...zdrOf(this.#ai.registry.zdrRefusalFor(model, true), required),
      ...deprecationOf(model),
    };
  }
}
