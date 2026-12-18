/**
 * The agent loop: every `hub/llm` run is an aeye `Prompt`, run one iteration per queued LLM job. An iteration renders
 * the agent's instructions and context, offers its tools (built from fn signatures), and streams one model answer
 * (aeye retries bad tool arguments and bad output inside the job). Each tool call the model makes suspends the prompt
 * and becomes a queued run; when every run of the iteration has settled or gone to the background, the next job
 * continues from the saved conversation with the results appended. The run ends when the model answers without
 * tool calls. A system's agent with an output hook (`validate.output`) has its answer checked by its system first: a
 * refusal goes back to the model to answer again, as many times as `FNLOOM_VALIDATE_RETRIES` allows, then fails it.
 *
 * A session's agent continues the session's transcript and streams its answer into an assistant message; any other
 * agent keeps its conversation on its run. The run's `resume` holds the loop's state (`AgentState`), so a pause, a
 * cancel or a restart picks up exactly where it was.
 */
import { chatInstructionsXml, flow, instructionsToTell, Timeline, type TimelineRecorder, reasonRequest, settingsChangedXml, type ChatMessage, type SettingChange, type ToldPart } from '@fnloom/core';
import { fillRequest, planRequest, Prompt, ToolInputError, type Context, type Message, type PromptInput, type Request, type Streamer, type ToolResolution, type Usage } from '@aeye/core';
import { a, fillDeferred, LENIENT, plainDeferred, type Bindable, type Bundle } from '@aeye/schema';
import { LlmPayloadType, parseValue, type LlmPayload } from '@fnloom/sdk';
import {
  formatCost,
  ArgRepair, FnExamplesPage, ginValueCheck, HarnessGrammar, InstanceName, isSettled, Json, JsonObject, LlmInteractionId, type FnNameSpelling, type HarnessGrammarArgs, type ModelFnNames, LlmMessage, MessageId, ModelChoice, modelFnName, namesModel, QualifiedName, RunId, SelectionReport, type PromptPreview, splitName, type ActorId, type FnError, type FnRecord, type InvalidInput,
  type OutcomeWire, type Run, type RunSettled, workingTranscript, type Session, SUBAGENT_FN, type SubagentScope, durationWords, limitHit, limitInfo, limitValueText, type Turn, type LimitHit, type LimitKind, type RunControlAction, type TableReading, type UserInfo,
} from '@fnloom/core';
import { z } from 'zod';
import type { AccessScope } from '../access/index.ts';
import { HUB_SYSTEM } from '../catalog/availability.ts';
import type { FnSignature } from '../catalog/index.ts';
import { bindable, isObjectBound, jsonSchemaOf } from '../catalog/signature.ts';
import type { MessageEnricher } from '../chat/index.ts';
import { ensureAgentActor, escapeAttribute, escapeBody, INTERRUPTED } from '../chat/support.ts';
import { citationsNotice, withCiteId } from '../chat/cite-rule.ts';
import { runningChat } from '../chat/setting-policy.ts';
import { pictureParts, SEND_FN, shownMessage, type ConversationMedia } from '../chat/shown.ts';
import type { Asking } from '../resources/index.ts';
import type { CallPlan, ExposedTo, ModelCallOut, PlannedPrompt, PromptPlanner, TokenEstimates } from '../contextor/index.ts';
import { HubCompactor } from './compaction.ts';
import { inlineDeferred, spelled } from '../contextor/examples.ts';
import { AUTO_MODEL } from '../contextor/limits.ts';
import { suggestedExamples } from '../chat/enrich.ts';
import { editedReply } from './edits.ts';
import { parseRunBlocks, problemLines, resultText, RunBlockFilter, splitThinking, ThinkingFilter } from '../contextor/render.ts';
import { BudgetRefused, causeOf, fnError, messageOf, RunRefused } from './errors.ts';
import { TURN_CAP } from './ledger.ts';
import { OUTPUT_REFUSED, SystemGone } from './executors.ts';
import { rows } from '../store/rows.ts';
import { AGENT_KIND, type AgentKind, type AgentLoop, type RunInput } from './index.ts';
import type { ModelResolver } from './models.ts';
import type { ControlAnswer, Conversation, ExecutionDeps, ExecutionJob, LlmEngine, RunExecutor } from './ports.ts';
import { transientDelay, type ExecutionQueues } from './queues.ts';
import { failureKind, failureOf, isRetryNote, isTransient, ModelStreamTimeout, retryNote, retryWait, StepRetry } from './failures.ts';
import { rollUpStep } from './tool-costs.ts';
import { runTags, tag } from './queue-tags.ts';
import { DECLINED_CODE, isSubagentAgent, PROPOSED_KEY, selfCallsOf, settledOf, type HubRunService } from './runs.ts';
import { LlmCallScope, type HubCallContext, type HubCallMetadata } from './scope.ts';
import { stepWaits } from './claims.ts';
import { agentTool, agentTools, PendingCalls, type AgentTool, type CalledFnResolver } from './tools.ts';
import { refusedCall } from '../contextor/modes.ts';
import { messageFromWire, messageToWire, replyText } from './wire.ts';

/**
 * A call held back until earlier calls of its iteration have settled, since they claim the same things (`claims.ts`):
 * which calls it waits for, and what it starts with then. Kept on the agent's state, so a restart starts it as well.
 */
export const HeldCall = z.object({
  /** The tool call ids of the earlier calls it waits for, in the model's order. */
  after: z.array(z.string()).min(1),
  args: Json,
  /** The fleet instance the model named. */
  on: InstanceName.optional(),
  /** The model call that made it. */
  llmCall: LlmInteractionId.optional(),
  /** What core repaired in the args it decoded (a field sent as a string of its JSON), recorded on the run. */
  repairs: z.array(ArgRepair).optional(),
});
export type HeldCall = z.infer<typeof HeldCall>;

/** One call of the last iteration (a native tool call, or a `<run>` block), and the run it became (or why it didn't). */
export const PendingCall = z.object({
  toolCallId: z.string(),
  /** The fn it runs; for a call refused before it ran, the name the model gave. */
  fn: z.string(),
  run: RunId.optional(),
  error: z.string().optional(),
  /** Refused before it ran (invalid input): the reply the model reads, with what was wrong. */
  invalid: z.string().optional(),
  /** It came as a `<run>` block in the model's text, so its reply goes back as a `<result>` message. */
  block: z.boolean().optional(),
  /** Not started yet: it waits for earlier calls that claim the same things. Cleared when it starts. */
  held: HeldCall.optional(),
  /** A held call that will never start: the agent stopped waiting (cancelled, timed out, or let its calls run on). */
  skipped: z.literal(true).optional(),
});
export type PendingCall = z.infer<typeof PendingCall>;

/** The agent loop's state, kept on the agent run (`run.resume`). */
export const AgentState = z.object({
  /** The next iteration to run. */
  iteration: z.number().int().min(0),
  /** The iteration its step limit counts from: 0, or where a person last continued it (Continue gives a fresh budget). */
  from: z.number().int().min(0).optional(),
  /** The tool calls of the last iteration, in call order, waiting to be answered. */
  pending: z.array(PendingCall),
  /** Where the assistant message holding those calls is in the conversation. */
  anchor: z.number().int(),
  /** Iterations in a row whose tool calls all failed. */
  failures: z.number().int().min(0),
  /** The conversation, for an agent that isn't a session's (a session's agent continues the session's transcript). */
  messages: z.array(LlmMessage).optional(),
  /** The assistant message a session's agent streams its answer into. */
  message: MessageId.optional(),
  /** Whether a session's agent has put its turn's user message into the transcript. */
  seeded: z.boolean().optional(),
  /** What the contextor chose for this message, so later and retried iterations keep it (`perMessage`). */
  selection: SelectionReport.optional(),
  /** Answers its fn's output hook sent back so far (a system's agent with `validate.output`). */
  refusals: z.number().int().min(0).optional(),
  /** A subagent was told its time, steps or spend are nearly used up (once per start or Continue). */
  warned: z.boolean().optional(),
  /** Messages that joined this turn while it ran (`ChatMessage.joined`), already put in its conversation. */
  joined: z.array(MessageId).optional(),
});
export type AgentState = z.infer<typeof AgentState>;

/** What an agent's earlier run says when a new message takes over (`chat/support.ts`, where chat reads it too). */
export { INTERRUPTED } from '../chat/support.ts';

/** What the model is told about messages a newer one took over from (`ChatMessage.covers`). */
export const UNANSWERED_NOTE = 'These messages came in before the one after this block and were not answered: a newer message took over. Answer each of them as well as the newer one, and address each person by name.';

/** The code of a saved llm fn's run whose answer never fit its result type. */
export const OUTPUT_INVALID = 'output-invalid';

/** The code of a saved llm fn's run that reached its spend limit (`limits.maxSpend`). */
export const OVER_SPEND = 'budget';

/** The message a saved llm fn's conversation opens with: its args, as JSON. */
export function argsMessage(args: Json): string {
  return `<args>\n${JSON.stringify(args, null, 2)}\n</args>`;
}

/** What is wrong with an answer against a fn's result type (the code shape, unknown keys refused); empty when it fits. */
export function resultProblems(signature: FnSignature, result: Json): string[] {
  const shape = ginValueCheck(signature.returns, { ...(signature.scope === undefined ? {} : { scope: signature.scope }), unknownKeys: 'refuse' }).render(LENIENT).parse(result, { inPlace: false, repair: false });
  if (!shape.ok) return shape.issues.map((issue) => (issue.codePath.length === 0 ? issue.message : `${issue.codePath.join('.')}: ${issue.message}`));
  try {
    signature.returns.parse(result);
    return [];
  } catch (error) {
    return [messageOf(error)];
  }
}

/**
 * The steps an agent has taken since it started or was last continued: rounds of fn calls. Its answers sent back to
 * it (a result that didn't fit its type, an output hook's refusal) are not steps, and a model call's retries happen
 * inside one step.
 */
export function stepsTaken(state: Pick<AgentState, 'iteration' | 'from' | 'refusals'>): number {
  return Math.max(0, state.iteration - (state.from ?? 0) - (state.refusals ?? 0));
}

/** The step limit of a subagent with none: practically none (its time and spend bound it). */
export const NO_STEP_LIMIT = 100_000;

/** A subagent's step limit: what it was given, else none. */
export function subagentSteps(scope: Pick<SubagentScope, 'maxSteps' | 'limits'>): number {
  return scope.limits.maxSteps ?? scope.maxSteps ?? NO_STEP_LIMIT;
}

/** The code of an agent run that stopped at its step limit (`maxIterations`); Continue can carry it on. */
export const MAX_ITERATIONS = 'max-iterations';

/** A fresh agent's state. */
export const START: AgentState = { iteration: 0, pending: [], anchor: -1, failures: 0 };

/** What a run is told while its next model call waits for a call slot, and while it waits in the queue otherwise. */
export const QUEUED_NOTE = 'Waiting for a free model slot';
export const QUEUE_NOTE = 'Waiting in the queue for the model';

/** Whether a progress message is what a run was told while its model call waited in the queue (`#noteQueued`). */
export function isQueueNote(message: string | undefined): boolean {
  return message !== undefined && (message.startsWith(QUEUED_NOTE) || message.startsWith(QUEUE_NOTE));
}

/** Don't wait on it: what ends a hand-over (the person works on it on its card, and its result comes by itself). */
const DONT_WAIT = 'end your turn now: don\'t wait for it, check on it or read it again (no hub/run_wait, hub/run_status or hub/plan_get). When it is done, its result comes to you by itself.';

/**
 * Fns whose runs the person works on, on their card in the chat, rather than the agent (a plan and its research): what
 * the model reads with the run going on in the background, and after it is done, so its natural move is to hand over
 * and end its turn rather than wait on it or poll it.
 */
const HAND_OVER: Readonly<Record<string, { readonly background: string; readonly done?: string }>> = {
  'hub/plan': {
    background: `The plan is being written: its card in this chat fills in live as the questions are written, and the person can watch it there (Watch the plan). Tell the person in a sentence that the plan is being written on its card, and ${DONT_WAIT}`,
    done: 'The plan is on its card in this chat, where the person answers it (Open). Say in a sentence or two what it covers and which decisions come first, tell them to press Open on its card, and end your turn: don\'t read it again or wait for their answers.',
  },
  'hub/plan_expand': {
    background: `Planning deeper goes on in the background: the plan's card in this chat fills in as the new questions are written. Tell the person in a sentence, and ${DONT_WAIT}`,
  },
  'hub/plan_research': {
    background: `The plan's research runs on its card in this chat: the person approves it there first, then can watch the plan agent work (Watch the agent). Tell the person in a sentence, and ${DONT_WAIT}`,
  },
};

/** The marker a tool call gets when its run goes to the background (with what to do instead of waiting, for a fn the person works on). */
export function backgroundReply(run: RunId, fn?: string): string {
  const note = fn === undefined ? undefined : HAND_OVER[fn]?.background;
  return note === undefined ? `Running in the background as run ${run}; its result will be posted to you when it finishes, so there is no need to check on it.` : `Running in the background as run ${run}. ${note}`;
}

/**
 * What the model reads for a settled tool run; a table result shows its first `reading.rows` rows, said to be shown or
 * not. `fn`, when known, adds a hand-over (`HAND_OVER`): a plan's run says to hand it to the person and stop.
 */
export function settledReply(settled: RunSettled, reading: TableReading, encode?: (value: Json) => Json, fn?: string): string {
  switch (settled.status) {
    case 'done': {
      const text = replyText(settled.result, reading, encode);
      const note = fn === undefined ? undefined : HAND_OVER[fn]?.done;
      return note === undefined ? text : `${text}\n\n${note}`;
    }
    case 'failed': return `Error: ${settled.error.message}`;
    case 'cancelled': return settled.error === undefined ? 'The run was cancelled before it finished.' : settled.error.message;
    case 'background': return backgroundReply(settled.run, fn);
  }
}

/** A session agent's conversation: the session's transcript, which chat appends each user message to. */
export class SessionConversation implements Conversation {
  readonly #deps: Pick<ExecutionDeps, 'store'>;
  readonly #session: Session['id'];

  constructor(deps: Pick<ExecutionDeps, 'store'>, session: Session['id']) {
    this.#deps = deps;
    this.#session = session;
  }

  async messages(): Promise<LlmMessage[]> {
    return (await this.#deps.store.table('sessions').get(this.#session))?.transcript ?? [];
  }

  append(messages: readonly LlmMessage[]): Promise<number> {
    return this.#change((transcript) => {
      const at = transcript.length;
      return { transcript: [...transcript, ...messages], result: at };
    });
  }

  answer(anchor: number, replies: readonly LlmMessage[]): Promise<void> {
    return this.#change((transcript) => ({ transcript: [...transcript.slice(0, anchor + 1), ...replies, ...transcript.slice(anchor + 1)], result: undefined }));
  }

  async #change<T>(change: (transcript: LlmMessage[]) => { transcript: LlmMessage[]; result: T }): Promise<T> {
    return this.#deps.store.tx(async (tx) => {
      const session = await tx.table('sessions').get(this.#session);
      if (session === undefined) throw new Error(`no session ${this.#session}`);
      const { transcript, result } = change(session.transcript);
      await tx.table('sessions').update(session.id, { transcript });
      return result;
    });
  }
}

/** Any other agent's conversation: kept in its state, saved with it. */
export class RunConversation implements Conversation {
  #messages: LlmMessage[];

  constructor(messages: readonly LlmMessage[]) {
    this.#messages = [...messages];
  }

  get saved(): LlmMessage[] {
    return [...this.#messages];
  }

  messages(): Promise<LlmMessage[]> {
    return Promise.resolve([...this.#messages]);
  }

  append(messages: readonly LlmMessage[]): Promise<number> {
    const at = this.#messages.length;
    this.#messages.push(...messages);
    return Promise.resolve(at);
  }

  answer(anchor: number, replies: readonly LlmMessage[]): Promise<void> {
    this.#messages.splice(anchor + 1, 0, ...replies);
    return Promise.resolve();
  }
}

/** What the agent loop uses. */
export interface AgentLoopDeps extends ExecutionDeps {
  readonly runs: Pick<HubRunService, 'start' | 'get' | 'wait' | 'settle' | 'background' | 'cancel' | 'info' | 'reopen' | 'onSettled'> & Partial<Pick<HubRunService, 'progress' | 'stream'>>;
  readonly queues: Pick<ExecutionQueues, 'enqueueLlm' | 'cancelRun'> & Partial<Pick<ExecutionQueues, 'llmBusy'>>;
  /**
   * How long a run's next model call may wait in the queue before the run is told so ("Waiting for a free model slot"),
   * in ms (0: never); read when the call is queued (the model wait setting's note, `model-wait.ts`). Absent: never.
   */
  readonly waitNote?: (() => number) | undefined;
  readonly llm: Pick<LlmEngine, 'streamer'> & Partial<Pick<LlmEngine, 'models'>>;
  readonly models: Pick<ModelResolver, 'resolve'>;
  /** How a chat message reads to the LLM (mentions, extras and hooks as tagged blocks). */
  readonly enrich: Pick<MessageEnricher, 'render'>;
  /**
   * Resources shown in a conversation, made for the model each call goes to (`chat/shown.ts`): pictures for a model
   * that sees, `<image>` blocks it can ask about otherwise. Absent: the conversation goes as it is kept.
   */
  readonly media?: Pick<ConversationMedia, 'expand'> | undefined;
  /** What each prompt holds, within the model's limits, and what the model's calls mean. */
  readonly planner: Pick<PromptPlanner, 'plan' | 'interpret' | 'exposed' | 'settled' | 'names' | 'draft' | 'writeArgs' | 'room' | 'calledTool'>;
  /** Each model's limits and token estimates, for chat compaction (`compaction.ts`); without them chats are never compacted. */
  readonly tokens?: Pick<TokenEstimates, 'forModel'> | undefined;
}

/** An agent prompt's tools (given each iteration by `retool`), typed so the prompt's events name them. */
type AgentTools = [AgentTool, ...AgentTool[]];

/** An agent's prompt; it logs when aeye's `forget` drops messages, which the planner's budget should never let happen. */
class AgentPrompt extends Prompt<HubCallContext, HubCallMetadata, 'agent', AgentInput, AgentOutput, AgentTools> {
  readonly #forgot: (dropped: number) => void;

  constructor(input: PromptInput<HubCallContext, HubCallMetadata, 'agent', AgentInput, AgentOutput, AgentTools>, forgot: (dropped: number) => void) {
    super(input);
    this.#forgot = forgot;
  }

  protected override forget(request: Request, ctx: Context<HubCallContext, HubCallMetadata>, usage?: Usage): Message[] {
    const kept = super.forget(request, ctx, usage);
    if (kept.length < request.messages.length) this.#forgot(request.messages.length - kept.length);
    return kept;
  }
}

/** The input an agent's instructions are rendered with. */
interface AgentInput {
  args: Json;
  context: string;
  /** The agent's injected section (`PlannedPrompt.injectedContext`). */
  injectedContext?: string;
  /** The agent's step limit (`payload.maxIterations`), for instructions that tell the model how many steps it has. */
  maxIterations?: number;
}

/** An agent's answer: text, or a structured value (wrapped in `result` when it isn't an object). */
type AgentOutput = string | object;

/** How long a cancelled agent waits for its cancelled tool calls to settle before it answers them as having no result. */
const CANCEL_SETTLE = 1_000;

/** How one iteration went. */
type IterationEnd = 'waiting-for-tools' | 'done' | { failed: FnError };

/** The agent loop, also the executor of `hub/llm` runs. */
export class HubAgentLoop implements AgentLoop, RunExecutor {
  readonly #deps: AgentLoopDeps;
  readonly #iterating = new Map<RunId, AbortController>();
  readonly #jobs = new Map<RunId, string>();
  /**
   * Agent runs this hub waits on for their fn calls (`#await`), each with what ends that wait here: an update hands
   * the run to another hub at this step boundary (`handOver`), and that hub waits instead.
   */
  readonly #awaiting = new Map<RunId, () => void>();
  /**
   * Runs being cancelled, interrupted or stopped here: from the moment that starts until the run is settled, no next
   * iteration is queued or run for them. Stopping a run cancels its tool calls (or moves them to the background) first,
   * and a call that settles wakes the agent (`#await`) before the run itself is settled; with a store that answers over
   * the network that wake could otherwise read the run as still waiting and ask the model again.
   */
  readonly #stopping = new Map<RunId, number>();

  /** Mark a run as stopping; the returned function unmarks it once (overlapping stops of one run each count). */
  #stopFor(id: RunId): () => void {
    this.#stopping.set(id, (this.#stopping.get(id) ?? 0) + 1);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const left = (this.#stopping.get(id) ?? 1) - 1;
      if (left <= 0) this.#stopping.delete(id);
      else this.#stopping.set(id, left);
    };
  }
  readonly #agents = new Map<QualifiedName, ActorId>();
  /** Chat compaction: a session's agent compacts its chat when it is over its threshold (`compaction.ts`). */
  readonly compaction: HubCompactor;
  /** Checks and loads a fn the model called by name that its step didn't send (dynamic tool calling); none: such a call is "not found". */
  #calledFns: CalledFnResolver | undefined;

  /**
   * Resolve fns a chat's model calls by name without loading them first (`calledFnResolver`: exactly `hub/fns_load`'s
   * checks, and the load), set once the hub fns are (the boot wires it).
   */
  resolveCalledWith(resolver: CalledFnResolver): void {
    this.#calledFns = resolver;
  }

  constructor(deps: AgentLoopDeps) {
    this.#deps = deps;
    this.compaction = new HubCompactor({
      ...deps, request: (input) => this.compactionRequest(input),
      room: async (session, model) => {
        const fn = await deps.catalog.fn(session.agent);
        return fn === undefined || deps.planner.room === undefined ? undefined : deps.planner.room(fn, model);
      },
    });
  }

  async start(input: RunInput & { kind: AgentKind }): Promise<{ run: RunId }> {
    const { kind: _kind, ...run } = input;
    const started = await this.#deps.runs.start(run);
    return { run: started.run };
  }

  /**
   * The run worker dequeued an agent run (new, or resumed): queue its next iteration, after its tool calls settle if
   * it was waiting on some. The loop settles the run itself.
   */
  async execute(job: ExecutionJob): Promise<'detached'> {
    const state = stateOf(job.run);
    if (state.pending.length === 0) {
      this.#queue(job.run, state.iteration, await this.#modelOf(job.run));
    } else {
      const waiting = await this.#deps.store.table('runs').update(job.run.id, { status: 'waiting', ...(this.#deps.host === undefined ? {} : { host: this.#deps.host.boot }) });
      void this.#await(waiting, state);
    }
    return 'detached';
  }

  /** The LLM queue's handler: run one iteration; transient limits are rethrown so the queue defers the job. */
  async handle(job: { run: RunId; iteration: number }, signal: AbortSignal): Promise<void> {
    this.#jobs.delete(job.run);
    const end = await this.iterate(job.run, job.iteration, signal);
    if (typeof end === 'object') this.#deps.log.warn('agent.failed', { run: job.run, iteration: job.iteration, error: end.failed.message });
  }

  async iterate(id: RunId, iteration: number, signal: AbortSignal): Promise<IterationEnd> {
    const { runs, store, log } = this.#deps;
    const run = await runs.get(id);
    if (run === undefined || (run.status !== 'running' && run.status !== 'waiting') || this.#stopping.has(id)) return 'done';
    const state = stateOf(run);
    if (state.iteration !== iteration) return 'done';
    // a step tried again, or a call that waited in the queue: its "trying again in…" or "Waiting…" status goes
    if (run.progress !== undefined && 'fraction' in run.progress && (isRetryNote(run.progress.message) || isQueueNote(run.progress.message))) await this.#deps.runs.progress?.(id, { fraction: 0, message: '' }).catch(() => undefined);
    const controller = new AbortController();
    const stop = (): void => { controller.abort(signal.reason); };
    signal.addEventListener('abort', stop, { once: true });
    this.#iterating.set(id, controller);
    try {
      if (run.status === 'waiting') await store.table('runs').update(id, { status: 'running', ...(this.#deps.host === undefined ? {} : { host: this.#deps.host.boot }) });
      return await this.#iterate(run, state, controller.signal);
    } catch (error) {
      if (controller.signal.aborted) return 'done';
      if (transientDelay(error) !== undefined) throw error;
      // a passing failure of the model call (a rate limit, a dropped stream): the same step again after a wait
      const retry = await this.#retryStep(run, iteration, error);
      if (retry !== undefined) throw retry;
      const failed = await this.#errorOf(run, error);
      log.error('agent.error', { run: id, iteration, error: failed.message });
      const latest = await runs.get(id);
      await this.#fail(run, latest === undefined ? state : stateOf(latest), failed);
      return { failed };
    } finally {
      signal.removeEventListener('abort', stop);
      this.#iterating.delete(id);
    }
  }

  /** The messages that joined a turn and the agent hasn't read yet, oldest first. */
  async #joinedNow(run: Run, state: AgentState): Promise<ChatMessage[]> {
    const seen = new Set(state.joined ?? []);
    const rows = await this.#deps.store.table('messages').find({ where: { turn: run.turn, role: 'user' }, order: [['createdAt', 'asc']], limit: 200 });
    return rows.items.filter((row) => row.joined === true && !seen.has(row.id));
  }

  /**
   * Put the messages that joined the turn into its conversation, each read as any message is; the answer streamed so
   * far stays as it is (no note), and the agent's next words go in a new answer under them.
   */
  async #takeJoined(run: Run, given: AgentState, conversation: Conversation, session: Session, prompt: ExposedTo): Promise<AgentState> {
    const joined = await this.#joinedNow(run, given);
    if (joined.length === 0) return given;
    if (given.message !== undefined) await this.#deps.turns.finish(given.message, [], 'done', { keep: true });
    for (const row of joined) await this.#seed(conversation, row.id, session, prompt);
    const { message: _message, ...rest } = given;
    const state: AgentState = { ...rest, joined: [...(given.joined ?? []), ...joined.map((row) => row.id)], ...this.#saved(conversation) };
    await this.#deps.store.table('runs').update(run.id, { resume: Json.parse(state) });
    this.#deps.log.info('agent.joined', { run: run.id, messages: joined.length });
    return state;
  }

  /**
   * The limit a subagent is close to, if any: under a minute of its time left (or a fifth of it, when it has less than
   * five minutes in all), its last two steps, or most of its spend used. Undefined when none is close.
   */
  async #nearLimit(run: Run, turn: Turn, state: AgentState, maxSteps: number): Promise<NearLimit | undefined> {
    const now = this.#deps.clock();
    const time = turn.limits.turn.time;
    // time its calls waited for a person doesn't count (Turn.waited: the clock paused meanwhile)
    const left = (turn.continuedAt ?? turn.createdAt) + time + (turn.waited ?? 0) - now;
    if (left <= wrapUpMargin(time)) return { kind: 'subagent-time', left };
    if (maxSteps < NO_STEP_LIMIT && maxSteps - stepsTaken(state) <= WRAP_UP_STEPS) return { kind: 'subagent-steps', left: maxSteps - stepsTaken(state) };
    const spent = (await this.#deps.runs.get(run.id))?.totalCost ?? 0;
    const cap = turn.limits.turn.cost;
    if (cap > 0 && spent >= cap * WRAP_UP_SPEND) return { kind: 'subagent-cost', left: Math.max(0, cap - spent) };
    return undefined;
  }

  /**
   * When a subagent waiting on its fn calls should stop waiting and wrap up: a minute (or a fifth) before its time runs
   * out. Undefined for any other agent, or one already told.
   */
  async #wrapUpAt(run: Run, state: AgentState): Promise<number | undefined> {
    if (state.warned === true || run.session === undefined || !isSubagentAgent(run)) return undefined;
    const turn = await this.#deps.store.table('turns').get(run.turn);
    if (turn === undefined) return undefined;
    const time = turn.limits.turn.time;
    return (turn.continuedAt ?? turn.createdAt) + time + (turn.waited ?? 0) - wrapUpMargin(time);
  }

  /**
   * What an iteration that threw failed with: a budget that refused its model call names that limit (the turn's or
   * subagent's own spend cap, or a budget an admin set), anything else is the agent's error.
   */
  async #errorOf(run: Run, error: unknown): Promise<FnError> {
    const refused = causeOf(error, BudgetRefused);
    if (refused === undefined) {
      const failed = fnError(causeOf(error, RunRefused)?.error.class ?? 'fatal', messageOf(error), 'agent');
      const kind = providerLimitOf(failed.message);
      if (kind === undefined) return failed;
      // a provider said a limit stopped the model call: name it, and where it is changed
      const model = await this.#modelOf(run);
      const info = model === undefined ? undefined : this.#deps.llm.models?.().find((one) => namesModel(model, one));
      const value = kind === 'context-window' ? numberOf(info, 'contextWindow') : kind === 'output-tokens' ? numberOf(info, 'maxOutputTokens') : 0;
      return { ...failed, code: kind, limit: limitHit(kind, value, { where: { place: limitInfo(kind).place, turn: run.turn, run: run.id, ...(run.session === undefined ? {} : { session: run.session }) } }) };
    }
    const session = await this.#session(run);
    const turn = await this.#deps.store.table('turns').get(run.turn);
    const name = agentName(run, session);
    if (refused.budget === TURN_CAP && turn !== undefined) {
      // the cap's limit that refused it: its tokens or model calls are named as such, never as its spend
      const over = refused.limit ?? 'cost';
      const kind = `${session?.subagent === undefined ? 'turn' : 'subagent'}-${over}` as const;
      const cap = turn.limits.turn;
      const from = over === 'cost' ? turn.limits.turnFrom?.cost : session?.subagent?.limits.from?.[over];
      return {
        ...fnError('fatal', `${name} stopped: ${refused.message}.`, OVER_SPEND),
        limit: limitHit(kind, (over === 'cost' ? cap.cost : cap[over]) ?? 0, {
          where: limitWhere(run, session), ...(over === 'cost' ? { used: turn.cost } : {}), ...(from === undefined ? {} : { from }),
        }),
      };
    }
    const rule = await this.#deps.store.table('budgets').get(refused.budget);
    return {
      ...fnError('fatal', `${name} stopped: ${refused.message}.`, OVER_SPEND),
      limit: limitHit('budget', rule?.maxCost ?? 0, { where: { ...limitWhere(run, session), place: 'admin-limits', budget: refused.budget } }),
    };
  }

  /**
   * A step whose model call failed for a passing reason (`failures.ts`: a rate limit, an overloaded provider, a dropped
   * stream, a provider error), to be tried again after a wait while it has tries left (`FNLOOM_LLM_STEP_RETRIES`); none
   * for a refused request or once the tries are spent, so the run fails with the provider's words. The step's last
   * call says when it is tried again, and so does the agent's status ("Rate limited (429): trying again in 12s"). The
   * step count stays where it is: a retry is the same step.
   */
  async #retryStep(run: Run, iteration: number, error: unknown): Promise<StepRetry | undefined> {
    const kind = failureKind(error);
    if (!isTransient(kind)) return undefined;
    const { store, settings, log } = this.#deps;
    // a model that went quiet gets the model wait setting's tries (never more than any step's): each try took minutes
    const quiet = causeOf(error, ModelStreamTimeout);
    const most = quiet === undefined ? settings.execution.FNLOOM_LLM_STEP_RETRIES : Math.min(settings.execution.FNLOOM_LLM_STEP_RETRIES, quiet.retries);
    const tries = (await store.table('modelCalls').find({ where: { run: run.id, iteration }, order: [['startedAt', 'desc']], limit: most + 2 })).items;
    // a quiet call whose provider never closed its stream is still open: it counts as the try it was
    const failed = tries.filter((call) => call.status === 'failed' || (quiet !== undefined && call.status === 'running')).length;
    if (failed > most) return undefined;
    const wait = retryWait(error, Math.max(1, failed), settings.execution.FNLOOM_LLM_RETRY_WAIT);
    const why = failureOf(error, wait);
    const last = tries[0];
    if (last !== undefined && last.status === 'failed') {
      await store.table('modelCalls').update(last.id, { error: why.error, failure: why.failure });
      if (last.interaction !== undefined) await store.table('llmInteractions').update(last.interaction, { error: why.error, failure: why.failure }).catch(() => undefined);
    }
    log.warn('agent.retry', { run: run.id, iteration, kind, wait, tries: failed, error: why.error });
    const note = quiet === undefined ? retryNote(why.failure) : `${quiet.short}: trying again in ${String(Math.max(1, Math.round(wait / 1_000)))}s`;
    await this.#deps.runs.progress?.(run.id, { fraction: 0, message: note }).catch(() => undefined);
    return new StepRetry(wait, why.error);
  }

  /**
   * The request a session's agent would send for a new message (`message`: as the model reads it, the hub's and hooks'
   * blocks added), built as a turn's first step builds it: the planner's draft (which keeps nothing) and the same aeye
   * prompt, whose request is caught before it reaches any model. For the admins' prompt preview.
   */
  async preview(input: { session: Session; user: ActorId; message: string; model?: string | undefined; count?: readonly string[] | undefined }): Promise<PromptPreview> {
    const { catalog } = this.#deps;
    const { session } = input;
    const fn = await catalog.fn(session.agent);
    if (fn === undefined) throw new Error(`${session.agent} no longer exists`);
    const payload = parseValue(LlmPayloadType, fn.decl.payload);
    const metadata = await this.#deps.models.resolve(input.model === undefined ? session.model ?? ModelChoice.optional().parse(payload.model) : { model: input.model }, input.user);
    const model = metadata.model ?? AUTO_MODEL;
    // the agent's own system prompt: a chat's own instructions ride on the message (`#told`), never in it
    const instructions = payload.instructions;
    const told = toldText(await this.#told(await this.#withLocks(session), undefined, false));
    const message = told === '' ? input.message : `${told}\n\n${input.message}`;
    const planned = await this.#deps.planner.draft({
      session, agent: fn, model, instructions, user: input.user,
      transcript: await this.#media([...workingTranscript(session), { role: 'user', content: message }], model, { actor: input.user, session: session.id }),
    });
    const caught = await this.#capture(fn, payload, planned, metadata, session.id);
    // its examples written through the plan its provider makes for the model (`fillRequest`), as the model reads them
    const info = this.#deps.llm.models?.().find((one) => namesModel(model, one));
    const plan = planRequest(caught, info);
    const request: Request = { ...caught, ...fillRequest(caught, plan) };
    const context = fillDeferred(planned.context, plan);
    const { estimator } = planned.ctx;
    const textOf = (content: Message['content']): string => (typeof content === 'string' ? content : content.map((part) => (part.type === 'text' && typeof part.content === 'string' ? part.content : `[${part.type}]`)).join('\n'));
    const system = request.messages.filter((m) => m.role === 'system').map((m) => textOf(m.content)).join('\n\n');
    // the instructions as rendered: the system message without what follows them and without the injected section
    let instructionsText = context !== '' && system.endsWith(context) ? system.slice(0, system.length - context.length).trimEnd() : system;
    if (planned.injectedContext !== '') instructionsText = instructionsText.replace(planned.injectedContext, '').replace(/\n{3,}/g, '\n\n').trim();
    // the tools as the request carries them (what core plans for the model), their parameters in the code shape
    const specs = new Map(planned.tools.map((tool) => [tool.name, tool.spec]));
    const guide = planned.rendered.names.text(planned.mode.guide(planned.ctx));
    return {
      agent: fn.name, model, window: planned.contextWindow, maxTokens: planned.maxTokens, estimate: planned.estimate, system,
      tools: (request.tools ?? []).map((tool) => {
        const spec = specs.get(tool.name);
        return { name: tool.name, description: tool.description ?? '', parameters: Json.parse(jsonSchemaOf(tool.parameters)), tokens: spec === undefined ? 0 : estimator.tool(spec) };
      }),
      messages: request.messages.filter((m) => m.role !== 'system').map((m) => ({ role: m.role, content: textOf(m.content), tokens: estimator.text(textOf(m.content)) })),
      parts: {
        instructions: instructionsText, injected: planned.injectedContext, context, guide,
        tokens: {
          instructions: estimator.text(instructionsText), injected: estimator.text(planned.injectedContext), context: estimator.text(context), guide: estimator.text(guide), system: estimator.text(system),
        },
      },
      counts: (input.count ?? []).map((text) => estimator.text(text)),
      report: SelectionReport.parse(planned.report),
    };
  }

  /**
   * The request a session's agent would send now with `ask` as one more user message, built as `preview` builds it (the
   * planner's draft, the same aeye prompt, caught before any model): the same system prompt, fn declarations and
   * messages as the chat's last call, so a provider's prompt cache reads most of it. For a compaction's summary.
   */
  async compactionRequest(input: { session: Session; user: ActorId; model: string; metadata: HubCallMetadata; ask: string }): Promise<{ request: Request; planned: PlannedPrompt }> {
    const { session } = input;
    const fn = await this.#deps.catalog.fn(session.agent);
    if (fn === undefined) throw new Error(`${session.agent} no longer exists`);
    const payload = parseValue(LlmPayloadType, fn.decl.payload);
    // the agent's own system prompt, as the chat's calls send it (a chat's own instructions are on its messages)
    const instructions = payload.instructions;
    const planned = await this.#deps.planner.draft({
      session, agent: fn, model: input.model, instructions, user: input.user,
      transcript: await this.#media([...workingTranscript(session), { role: 'user', content: input.ask }], input.model, { actor: input.user, session: session.id }),
    });
    return { request: await this.#capture(fn, payload, planned, input.metadata, session.id), planned };
  }

  /** The request the agent's aeye prompt makes from a planned prompt, caught where a model would be called. */
  async #capture(fn: FnRecord, payload: LlmPayload, planned: PlannedPrompt, metadata: HubCallMetadata, session: Session['id']): Promise<Request> {
    const own = modelFnName(fn.name);
    const tools = agentTools(planned.tools.filter((tool) => tool.name !== own), new PendingCalls());
    const output = outputOf(await this.#deps.catalog.signature(fn.name), planned.rendered.names);
    const prompt = new AgentPrompt({
      name: 'agent', description: fn.decl.description, content: `${planned.instructions}{{#if context}}\n\n{{{context}}}{{/if}}`,
      input: (given) => ({ args: given?.args ?? null, context: given?.context ?? '', injectedContext: given?.injectedContext ?? '', maxIterations: given?.maxIterations ?? payload.maxIterations }),
      ...(output.schema === undefined ? {} : { schema: output.schema }), schemaDelivery: tools.length > 0 ? 'prompt' : 'auto', config: { maxTokens: planned.maxTokens, cacheKey: session }, retool: () => tools, toolExecution: payload.toolExecution, metadata,
    }, () => undefined);
    let caught: Request | undefined;
    const stop = new AbortController();
    // the request is caught where a model would be called, and the prompt stopped there
    const capture = async function* (request: Request): AsyncGenerator<never, never> {
      caught = request;
      stop.abort();
      await Promise.resolve();
      yield* [];
      throw new Error('preview: no model is called');
    };
    const ctx = { messages: planned.messages.map(messageFromWire), signal: stop.signal, stream: capture, contextWindow: planned.contextWindow, maxOutputTokens: planned.maxTokens };
    try {
      for await (const _event of prompt.get('stream', { args: null, context: planned.context, injectedContext: planned.injectedContext, maxIterations: payload.maxIterations }, ctx)) { /* nothing streams */ }
    } catch (error) {
      if (caught === undefined) throw error;
    }
    if (caught === undefined) throw new Error('the prompt sent no request');
    return caught;
  }

  async #iterate(run: Run, given: AgentState, signal: AbortSignal): Promise<IterationEnd> {
    let state = given;
    const { catalog, store, clock } = this.#deps;
    // each step up to the request, timed: a turn's first step goes on with the timeline of the send that woke it
    // (`TurnService.prep`), any other step starts its own (`chat.turn.prep`, `agent.step.prep`, the call's `prep`)
    const sent = run.parent === undefined && given.seeded !== true ? this.#deps.turns.prep?.(run.turn) : undefined;
    const timeline = sent ?? new Timeline();
    const trace = timeline.under('agent');
    const { fn, session, turn } = await flow({ timeline: trace })
      .step('fn', () => catalog.fn(run.fn))
      .step('session', () => this.#session(run))
      .step('turn', () => store.table('turns').get(run.turn))
      .run();
    if (fn === undefined) throw new Error(`${run.fn} no longer exists`);
    // a subagent's step limit is its own (none unless its caller or the admin set one), never its agent's per-message one
    const declared = parseValue(LlmPayloadType, fn.decl.payload);
    const conversation = this.#conversation(session, state);
    if (turn === undefined) throw new Error(`run ${run.id} names no turn ${run.turn}`);
    // the person's access, read once for the step
    let scoped: Promise<AccessScope> | undefined;
    const access = (): Promise<AccessScope> => (scoped ??= this.#deps.access.scope(turn.user.id));
    // a chat's turn may have its own step limit (the chat's, or raised for this turn), read at each step
    const payload = session?.subagent !== undefined ? { ...declared, maxIterations: subagentSteps(session.subagent) }
      : session !== undefined && turn.limits.turn.steps !== undefined ? { ...declared, maxIterations: turn.limits.turn.steps } : declared;
    // a chat's own model choice wins over the one its agent fn makes
    const metadata = await trace.span('model', () => this.#deps.models.resolve(session?.model ?? ModelChoice.optional().parse(payload.model), turn.user.id));
    const model = metadata.model ?? AUTO_MODEL;
    // a chat over its compaction threshold is compacted when the next message is sent, before that message goes in
    if (session !== undefined && state.seeded !== true) await trace.span('compaction', () => this.compaction.auto({ session: session.id, run, turn, model, metadata, trigger: 'threshold', signal }));
    if (session !== undefined && state.seeded !== true) {
      await trace.span('seed', async () => this.#seed(conversation, turn.message, session, { session, agent: fn, model, access: await access() }, trace.under('seed')));
      state = { ...state, seeded: true };
      await trace.span('saved', () => store.table('runs').update(run.id, { resume: Json.parse(state) }));
    }
    // a saved llm fn sees its args and its prompt, nothing else: its args open its conversation, so every model has a
    // message to answer and its fns can be given args its prompt doesn't show
    if (session === undefined && payload.args !== undefined && state.iteration === 0 && (state.messages ?? []).length === 0) {
      await conversation.append([{ role: 'user', content: argsMessage(run.args) }]);
      state = { ...state, ...this.#saved(conversation) };
      await store.table('runs').update(run.id, { resume: Json.parse(state) });
    }
    // the agent fn's own system prompt; a chat's own instructions (`Session.instructions`, a compare variant's too) go
    // to the model on the person's message (`#told`), so the system prompt and its cache stay the agent's
    const instructions = payload.instructions;
    if (state.pending.length > 0) {
      // Answered and saved at once, so a job that runs again (after a rate limit) never answers twice.
      const replies = await trace.span('replies', async () => this.#replies(state.pending, { session, agent: fn, model, access: await access() }));
      await conversation.answer(state.anchor, replies.messages);
      state = { ...state, pending: [], failures: replies.allFailed ? state.failures + 1 : 0, ...this.#saved(conversation) };
      await store.table('runs').update(run.id, { resume: Json.parse(state) });
      if (replies.stopped !== undefined) {
        await this.#fail(run, state, replies.stopped);
        return { failed: replies.stopped };
      }
      if (state.failures >= this.#deps.settings.execution.FNLOOM_AGENT_TOOL_FAILURES) {
        const failed: FnError = {
          ...fnError('fatal', `${agentName(run, session)} stopped: its fn calls failed ${String(state.failures)} times in a row.`, 'tool-failures'),
          limit: limitHit('tool-failures', this.#deps.settings.execution.FNLOOM_AGENT_TOOL_FAILURES, { where: limitWhere(run, session) }),
        };
        await this.#fail(run, state, failed);
        return { failed };
      }
    }
    // messages sent while it works joined its turn: they go in now, after its calls' replies, and its answer goes on below them
    if (session !== undefined && session.subagent === undefined && state.seeded === true) state = await trace.span('joined', async () => this.#takeJoined(run, state, conversation, session, { session, agent: fn, model, access: await access() }));
    // checked once the last iteration's calls are answered, so their real results are in the transcript (and no call is
    // left without a reply) when the run stops; Continue carries on from there
    if (stepsTaken(state) >= payload.maxIterations) {
      const failed: FnError = {
        ...fnError('fatal', `${agentName(run, session)} stopped at its step limit (${limitValueText(payload.maxIterations, 'steps')}) without an answer.`, MAX_ITERATIONS),
        limit: limitHit(session?.subagent === undefined ? 'turn-steps' : 'subagent-steps', payload.maxIterations, { where: limitWhere(run, session), from: (session?.subagent === undefined ? turn.limits.turnFrom?.steps : session.subagent.limits.from?.steps) ?? 'agent' }),
      };
      await this.#fail(run, state, failed);
      return { failed };
    }
    // a subagent close to its time, steps or spend is told once to stop calling fns and answer with what it has
    if (session?.subagent !== undefined && state.warned !== true) {
      const near = await this.#nearLimit(run, turn, state, payload.maxIterations);
      if (near !== undefined) {
        await conversation.append([{ role: 'user', content: wrapUpNote(near) }]);
        state = { ...state, warned: true, ...this.#saved(conversation) };
        await store.table('runs').update(run.id, { resume: Json.parse(state) });
        this.#deps.log.info('agent.wrap-up', { run: run.id, limit: near.kind });
      }
    }
    // a saved llm fn's spend limit (`limits.maxSpend`): no model call starts once its run has spent that much
    const maxSpend = payload.limits?.maxSpend;
    if (maxSpend !== undefined) {
      const spent = (await this.#deps.runs.get(run.id))?.totalCost ?? 0;
      if (spent >= maxSpend) {
        const failed: FnError = {
          ...fnError('caller', `${run.fn} stopped: it spent ${formatCost(spent)} of its ${formatCost(maxSpend)} limit after ${String(stepsTaken(state))} steps, without an answer.`, OVER_SPEND),
          limit: limitHit('llm-fn-spend', maxSpend, { used: spent, fn: run.fn, where: { place: 'agent', run: run.id } }),
        };
        await this.#fail(run, state, failed);
        return { failed };
      }
    }
    if (session === undefined) this.#progress(run, state.iteration - (state.from ?? 0), payload.maxIterations, state.iteration === 0 ? 'Starting…' : 'Thinking…');
    // between a turn's steps (its calls answered, none running), a chat over its threshold is compacted before the next step
    if (session !== undefined && given.seeded === true) await trace.span('compaction', () => this.compaction.auto({ session: session.id, run, turn, model, metadata, trigger: 'mid-turn', signal }));
    const cached = state.selection;
    const { plan: planned, signature } = await flow({ timeline: trace })
      // read again after a compaction (its summary, the search fns it loads); a compacted chat's model reads the summary in
      // place of the messages it stands for
      .step('current', async () => (session === undefined ? undefined : this.#withLocks((await store.table('sessions').get(session.id)) ?? session)))
      .step('messages', () => conversation.messages())
      // shown resources and images as this model takes them: pictures for one that sees, blocks it can ask about otherwise
      .step('media', ['current', 'messages'], ({ current, messages }) => this.#media(workingTranscript({ transcript: messages, compacted: current?.compacted }), model, {
        actor: turn.user.id, run: run.id, admin: turn.user.role === 'admin', ...(run.session === undefined ? {} : { session: run.session }),
      }))
      .step('plan', ['current', 'media'], ({ current, media }) => this.#deps.planner.plan({ session: current, turn, agent: fn, model, instructions, cached, transcript: media }))
      .step('signature', () => catalog.signature(fn.name))
      .run();
    if (state.selection === undefined) {
      await trace.span('selection', async () => {
        if (planned.considered !== undefined && session !== undefined && turn.message !== undefined) await this.#deps.turns.suggested(turn.message, planned.considered);
        state = { ...state, selection: planned.report };
        await store.table('runs').update(run.id, { resume: Json.parse(state) });
      });
    }
    const calls = new PendingCalls();
    // an agent never calls itself (a session that loaded its fn would otherwise offer it back to it), unless its payload
    // lets it (`selfCalls`, a saved llm fn's); the run service holds it to that many copies
    const own = modelFnName(fn.name);
    const self = selfCallsOf(fn) > 0;
    const tools = agentTools(planned.tools.filter((tool) => self || tool.name !== own), calls);
    // a fn the model calls by name that this step didn't send: checked and loaded as hub/fns_load would, then recorded like any call
    const called = this.#calledTools(run, session, turn.user.id, planned, calls, self ? undefined : fn.name);
    const blocks = planned.rendered.protocol === 'text' ? new RunBlockFilter() : undefined;
    const output = outputOf(signature, planned.rendered.names);
    const message = session === undefined ? undefined : await trace.span('message', () => this.#message(run, state, turn.message));
    if (message !== undefined && state.message !== message) {
      state = { ...state, message };
      await trace.span('saved', () => store.table('runs').update(run.id, { resume: Json.parse(state) }));
    }
    const scope = new LlmCallScope({
      run: run.id, turn: run.turn, session: run.session, fn: run.fn, actor: run.actor, iteration: state.iteration, priority: run.priority, limits: turn.limits, queuedAt: clock(), signal,
    });
    const prompt = new AgentPrompt({
      name: 'agent',
      description: fn.decl.description,
      // the injected section is the hub's own text, filled in raw where the instructions say (never read as a template)
      content: `${planned.instructions}{{#if context}}\n\n{{{context}}}{{/if}}`,
      input: (input) => ({ args: input?.args ?? null, context: input?.context ?? '', injectedContext: input?.injectedContext ?? '', maxIterations: input?.maxIterations ?? payload.maxIterations }),
      ...(output.schema === undefined ? {} : { schema: output.schema }),
      // with tools, the answer's schema goes in the prompt: a wire schema makes many models answer at once instead of calling them
      schemaDelivery: tools.length > 0 ? 'prompt' : 'auto',
      // the session is the prompt cache's key: OpenAI routes a conversation's calls to its cache (`prompt_cache_key`), and
      // aeye prices the part of the prompt the session's last call sent as a cache read (a tighter estimate)
      config: { maxTokens: planned.maxTokens, ...(run.session === undefined ? {} : { cacheKey: run.session }), ...reasonConfig(session?.reasoning) },
      retool: () => tools,
      ...(called === undefined ? {} : { resolveTool: called.resolve }),
      toolExecution: payload.toolExecution,
      metadata,
    }, (dropped) => { this.#deps.log.warn('agent.forget', { run: run.id, iteration: state.iteration, model, dropped, estimate: planned.estimate }); });

    const collected: LlmMessage[] = [];
    let answer: AgentOutput | undefined;
    let suspended = false;
    let reasoning = '';
    const stream = (text: string): void => {
      if (text === '') return;
      if (message !== undefined) this.#deps.turns.stream(message, { text });
      // an agent outside a chat (a saved llm fn) streams on its run, for its card
      else this.#deps.runs.stream?.(run, { text });
    };
    // thinking a model writes into its answer (`<think>…</think>`) streams as reasoning, never as the answer
    const thinking = new ThinkingFilter();
    const answerText = (split: { text: string; reasoning: string }): void => {
      if (message !== undefined && split.reasoning !== '') this.#deps.turns.stream(message, { reasoning: split.reasoning });
      stream(blocks === undefined ? split.text : blocks.push(split.text));
    };
    // the request goes out when the prompt calls the model: what came before it is the step's preparing (`#prepared`)
    const building = timeline.now();
    let requested: number | undefined;
    const learned = learning(this.#deps.llm.streamer, planned.rendered.names);
    const streamer: typeof learned = (request, context, meta, stop) => {
      if (requested === undefined) {
        requested = timeline.now();
        trace.record('request', building, requested);
      }
      return learned(request, context, meta, stop);
    };
    const prepared = { logged: false };
    const tokenNow = (): void => {
      scope.markFirstToken(clock());
      if (prepared.logged) return;
      prepared.logged = true;
      // the model's first token: its wait in the hub's queue and the provider's answer, then the step's breakdown is logged
      if (requested !== undefined) timeline.record('model.first-token', requested, timeline.now(), ['agent.request']);
      this.#prepared(run, state.iteration, timeline, sent !== undefined);
    };
    const ctx = {
      // a cut model name in a call reads back only once learned: each finished call is learned before core decodes it
      call: scope, messages: planned.messages.map(messageFromWire), signal, stream: streamer, contextWindow: planned.contextWindow,
      maxOutputTokens: planned.maxTokens,
    };
    // calls core answered itself (args that don't fit their tool), and what it repaired in the calls it decoded
    const refusedCalls: RefusedCall[] = [];
    const repaired = new Map<string, ArgRepair[]>();
    for await (const event of prompt.get('stream', { args: run.args, context: planned.context, injectedContext: planned.injectedContext, maxIterations: payload.maxIterations }, ctx)) {
      switch (event.type) {
        case 'textPartial':
          tokenNow();
          answerText(thinking.push(event.content));
          break;
        case 'reasonPartial': {
          tokenNow();
          const full = event.reasoning.content ?? '';
          if (full.length > reasoning.length) {
            if (message !== undefined) this.#deps.turns.stream(message, { reasoning: full.slice(reasoning.length) });
            else this.#deps.runs.stream?.(run, { reasoning: full.slice(reasoning.length) });
          }
          reasoning = full;
          break;
        }
        case 'toolParseName':
          tokenNow();
          break;
        case 'message':
          collected.push(messageToWire(event.message));
          break;
        case 'complete':
          answer = event.output;
          break;
        case 'suspend':
          suspended = true;
          break;
        case 'textTruncated':
          // the answer hit the model's output limit: what it wrote stands as the answer
          this.#deps.log.warn('agent.answer-cut-off', { run: run.id, iteration: state.iteration, model, continuing: event.continuing });
          break;
        // the rest are seen through the scope's own hooks (usage, requests) or do not change the turn
        case 'text': case 'textReset': case 'textComplete': case 'reason': case 'audioPartial': case 'images': case 'citations':
        case 'refusal': case 'moderation': case 'request': case 'requestUsage': case 'responseTokens': case 'usage':
        case 'reviewStart': case 'reviewPass': case 'reviewFeedback': case 'schemaFallback':
        case 'toolParseArguments': case 'toolStart': case 'toolOutput': case 'toolInterrupt': case 'toolSuspend':
          break;
        case 'toolResolve':
          // dynamic tool calling: one lookup per name the model called that the step didn't send
          this.#deps.log.info('agent.tool-resolve', {
            run: run.id, iteration: state.iteration, tool: event.name, status: event.status,
            ...(event.status === 'resolved' ? { keep: event.keep } : {}), ...(event.status === 'failed' ? { error: messageOf(event.error) } : {}),
          });
          break;
        case 'toolArgRepairAttempt':
          if (event.success) repaired.set(event.toolCallId, repairsOfFields(event.tool.name, event.fields));
          break;
        case 'toolError':
          // core answered it (the tool reply is in the conversation already); the hub records it as a run. What was
          // repaired in it goes with it: a retry may reuse the call id, and its own repairs (if any) come again.
          if (event.failure instanceof ToolInputError) repaired.delete(event.toolCallId);
          if (event.failure instanceof ToolInputError) refusedCalls.push({ toolCallId: event.toolCallId, tool: toolNameOf(event.tool, event.failure.tool), error: event.error, ...(event.rawArgs === undefined ? {} : { rawArgs: event.rawArgs }) });
          break;
      }
    }
    // a step that never had a token (a failed or empty answer) is logged once it ends
    if (!prepared.logged) this.#prepared(run, state.iteration, timeline, sent !== undefined);
    if (signal.aborted) return 'done';
    answerText(thinking.end());
    if (blocks !== undefined) stream(blocks.end());
    const at = await conversation.append(collected);
    const last = scope.last;
    // every call of the iteration (its retries and repairs too) was made from the same selection
    // its first call holds how the step's request was made (its retries were made from the same)
    const prep = timeline.steps.map(({ after, ...step }) => ({ ...step, ...(after === undefined ? {} : { after: [...after] }) }));
    for (const [index, call] of scope.calls.entries()) { await store.table('llmInteractions').update(call.interaction, { selection: planned.report, ...(index === 0 && prep.length > 0 ? { prep } : {}) }); }
    await this.#recordRefused(run, state.iteration, refusedCalls, planned.rendered.names, planned.rendered.fns, last?.interaction, message);

    const made = suspended ? this.#toolCalls(collected, calls) : this.#blockCalls(collected, answer, state.iteration);
    if (made !== undefined) {
      const interpreting = called?.prompt() ?? planned;
      const interpreted = await Promise.all(made.calls.map(async (call) => ({ ...call, plan: called?.refused(call.out) ?? await this.#deps.planner.interpret(call.out, interpreting) })));
      const pending = await this.#startCalls(run, state.iteration, interpreted, last?.interaction, { user: turn.user, sequential: payload.toolExecution === 'sequential' }, repaired);
      // each fn run starts with its args' share of the call that made them (`tool-costs.ts`)
      await rollUpStep(store, run.id, state.iteration, made.calls.map((call) => call.toolCallId)).catch((error: unknown) => { this.#deps.log.warn('tool-costs.roll-up-failed', { run: run.id, error: messageOf(error) }); });
      const used = pending.flatMap((call) => ((call.run === undefined && call.held === undefined) || call.invalid !== undefined ? [] : [QualifiedName.parse(call.fn)]));
      await this.#deps.planner.settled({ model, estimate: planned.estimate, actual: last?.usage.input, used });
      if (message !== undefined) await this.#deps.turns.track(message, pending.flatMap((call) => {
        const fn = QualifiedName.safeParse(call.fn);
        return call.run === undefined || !fn.success ? [] : [{ run: call.run, fn: fn.data }];
      }));
      const next: AgentState = { ...state, iteration: state.iteration + 1, pending, anchor: at + made.index, ...this.#saved(conversation) };
      // the hub that ran this iteration watches its calls
      await store.table('runs').update(run.id, { status: 'waiting', resume: Json.parse(next), ...(this.#deps.host === undefined ? {} : { host: this.#deps.host.boot }) });
      if (session === undefined) this.#progress(run, next.iteration - (next.from ?? 0), payload.maxIterations, `Asking ${[...new Set(pending.map((call) => call.fn))].join(', ')}…`);
      void this.#await(run, next);
      return 'waiting-for-tools';
    }
    await this.#deps.planner.settled({ model, estimate: planned.estimate, actual: last?.usage.input, used: [] });

    if (answer === undefined) throw new Error(`${run.fn} ended without an answer`);
    const produced = output.result(answer);
    const result = typeof produced === 'string' ? splitThinking(produced).text : produced;
    // a saved llm fn's answer must fit its result type, as a system fn's result does on the wire; what doesn't goes back
    // to the model with the problems, on the same retry count as an output hook's refusals
    const misfit = payload.args === undefined ? [] : resultProblems(signature, result);
    if (misfit.length > 0) {
      if ((state.refusals ?? 0) < this.#deps.settings.execution.FNLOOM_VALIDATE_RETRIES) {
        if (session === undefined) this.#progress(run, state.iteration + 1 - (state.from ?? 0), payload.maxIterations, 'Checking its answer…');
        await conversation.append([{ role: 'user', content: `Your answer does not fit the result type. Fix these and answer again:\n${misfit.map((line) => `- ${line}`).join('\n')}` }]);
        const next: AgentState = { ...state, iteration: state.iteration + 1, refusals: (state.refusals ?? 0) + 1, ...this.#saved(conversation) };
        await store.table('runs').update(run.id, { resume: Json.parse(next) });
        this.#queue(run, next.iteration, model);
        return 'waiting-for-tools';
      }
      const failed = fnError('retry', `${run.fn}'s answer did not fit its result type after ${String((state.refusals ?? 0) + 1)} tries: ${misfit.join(' ')}`, OUTPUT_INVALID);
      await this.#fail(run, { ...state, ...this.#saved(conversation) }, failed);
      return { failed };
    }
    const refused = await this.#refused(run, fn, result, state, signal);
    if (refused?.action === 'retry') {
      // the model reads why and answers again, in the same conversation
      await conversation.append([{ role: 'user', content: `Your answer was not accepted: ${refused.reason}` }]);
      const next: AgentState = { ...state, iteration: state.iteration + 1, refusals: (state.refusals ?? 0) + 1, ...this.#saved(conversation) };
      await store.table('runs').update(run.id, { resume: Json.parse(next) });
      this.#queue(run, next.iteration, model);
      return 'waiting-for-tools';
    }
    if (refused !== undefined) {
      const failed = fnError('fatal', refused.reason, OUTPUT_REFUSED);
      await this.#fail(run, state, failed);
      return { failed };
    }
    // a message joined while it answered: this answer stands, and it carries on in the same turn to answer that one
    if (session !== undefined && session.subagent === undefined && (await this.#joinedNow(run, state)).length > 0) {
      if (message !== undefined) await this.#deps.turns.finish(message, [{ type: 'text', text: replyText(result, { rows: this.#deps.settings.execution.FNLOOM_TOOL_RESULT_ROWS, watched: true }) }], 'done');
      const { message: _answered, ...rest } = state;
      const next: AgentState = { ...rest, iteration: state.iteration + 1, ...this.#saved(conversation) };
      await store.table('runs').update(run.id, { resume: Json.parse(next) });
      this.#queue(run, next.iteration, model);
      return 'waiting-for-tools';
    }
    await store.table('runs').update(run.id, { resume: Json.parse({ ...state, ...this.#saved(conversation) }) });
    if (message !== undefined) await this.#deps.turns.finish(message, [{ type: 'text', text: replyText(result, { rows: this.#deps.settings.execution.FNLOOM_TOOL_RESULT_ROWS, watched: true }) }], 'done');
    await this.#deps.runs.settle(run.id, { status: 'done', result });
    return 'done';
  }

  /**
   * Whether the output hook of a system's agent (`validate.output`) refuses its answer: `retry` while tries are left
   * (`FNLOOM_VALIDATE_RETRIES`), else `stop`; undefined when it passes or the fn has no hook.
   */
  async #refused(run: Run, fn: FnRecord, result: Json, state: AgentState, signal: AbortSignal): Promise<{ action: 'retry' | 'stop'; reason: string } | undefined> {
    if (fn.decl.validate?.output !== true || fn.system === HUB_SYSTEM) return undefined;
    // an agent runs in the hub; the system that declared it answers its hook
    const connection = run.system === fn.system ? this.#deps.link.connection(fn.system, run.instance) : this.#deps.link.connection(fn.system);
    if (connection === undefined) throw new SystemGone(fn.system);
    const refusals = state.refusals ?? 0;
    const verdict = await connection.peer.call('validate', {
      phase: 'output', run: await this.#deps.runs.info(run), fn: splitName(fn.name).local, args: run.args, result, attempt: refusals + 1,
    }, { signal: AbortSignal.any([signal, connection.signal]) });
    if (verdict.ok) return undefined;
    const action = 'action' in verdict ? verdict.action : 'retry';
    return { action: action === 'retry' && refusals < this.#deps.settings.execution.FNLOOM_VALIDATE_RETRIES ? 'retry' : 'stop', reason: verdict.reason };
  }

  /**
   * A new user message arrived while the agent works on an earlier one: its tool calls go to the background (they go
   * on, and their cards stay where they are) and are answered with that in the transcript, its streaming stops, and
   * the run ends quietly: its answer keeps what it had with no note in the chat (`ChatMessage.takenOver`; the run's
   * result says why). The agent run of the new message continues the conversation (it sees the "still running" replies
   * and the new message) and answers at once, so it reads as one conversation.
   */
  async interrupt(id: RunId): Promise<void> {
    const done = this.#stopFor(id);
    try {
      await this.#interrupt(id);
    } finally {
      done();
    }
  }

  async #interrupt(id: RunId): Promise<void> {
    const run = await this.#deps.runs.get(id);
    if (run === undefined || isSettled(run.status)) return;
    this.#iterating.get(id)?.abort('interrupted');
    // its next model call, whichever hub queued it
    await this.#deps.queues.cancelRun(id, 'interrupted', this.#jobs.get(id));
    this.#jobs.delete(id);
    const state = stateOf(run);
    await this.#backgroundCalls(state);
    if (state.pending.length > 0) {
      const conversation = this.#conversation(await this.#session(run), state);
      await conversation.answer(state.anchor, (await this.#replies(state.pending, undefined)).messages);
      await this.#deps.store.table('runs').update(id, { resume: Json.parse({ ...state, pending: [], ...this.#saved(conversation) }) });
    }
    // the chat carries on in the new message's answer: this one keeps what it had, with no note (run details say why)
    if (state.message !== undefined) await this.#deps.turns.finish(state.message, [], 'done', { takenOver: true });
    await this.#deps.runs.settle(id, { status: 'done', result: INTERRUPTED });
    this.#deps.log.info('agent.interrupted', { run: id, pending: state.pending.length });
  }

  /**
   * Carry on an agent run that stopped at its step limit or was cancelled (Continue): the same run, from where it
   * stopped, with its conversation kept and a fresh step budget. Its calls left unanswered are answered first (a
   * cancelled one says so), its failure count starts again, and its answer goes into a new message (the stopped one
   * keeps saying why it stopped). Refused (`RunRefused`) for any other run.
   */
  async continue(id: RunId, by: ActorId): Promise<void> {
    const run = await this.#deps.runs.get(id);
    if (run?.kind !== AGENT_KIND || !continuable(run)) throw new RunRefused(fnError('caller', 'Only an agent run that stopped at its step limit or was cancelled can continue.', 'not-continuable'));
    const { message: _message, refusals: _refusals, warned: _warned, ...state } = stateOf(run);
    const next: AgentState = { ...state, from: state.iteration, failures: 0 };
    if (!(await this.#deps.runs.reopen(id, Json.parse(next), by))) throw new RunRefused(fnError('caller', 'The run is no longer stopped.', 'not-continuable'));
    this.#deps.log.info('agent.continued', { run: id, by, iteration: next.iteration, pending: next.pending.length });
  }

  /** Move an iteration's running tool calls to the background (those that allow it). */
  async #backgroundCalls(state: AgentState): Promise<void> {
    for (const call of state.pending) {
      if (call.run !== undefined) await this.#deps.runs.background(call.run);
    }
  }

  /**
   * Log how a step's request was made, step by step (`Timeline`): `chat.turn.prep` for a turn's first step, which goes
   * on from the send that woke it (the person's message stored, the agent woken), `agent.step.prep` (debug) for any other.
   */
  #prepared(run: Run, iteration: number, timeline: Timeline, fromSend: boolean): void {
    const steps = timeline.steps;
    const request = steps.find((step) => step.name === 'agent.request');
    const fields = { run: run.id, turn: run.turn, iteration, ms: timeline.elapsed(), ...(request === undefined ? {} : { requestAt: request.start + request.ms }), steps };
    if (fromSend) this.#deps.log.info('chat.turn.prep', fields);
    else this.#deps.log.debug('agent.step.prep', fields);
  }

  /**
   * The session whose conversation an agent run continues: only a session's own agent has one, a turn's root run or a
   * subagent's agent (which runs under its `hub/subagent` run, answering in a chat of its own).
   */
  async #session(run: Run): Promise<Session | undefined> {
    if (run.session === undefined || (run.parent !== undefined && !isSubagentAgent(run))) return undefined;
    const session = await this.#deps.store.table('sessions').get(run.session);
    return session === undefined ? undefined : this.#withLocks(session);
  }

  /**
   * A chat as its turns use it: the settings its owner's admin locked are the admin's, and each person hears about it as
   * their own rules say (`runningChat`).
   */
  async #withLocks(session: Session): Promise<Session> {
    return runningChat(this.#deps.store, session);
  }

  /** The conversation an agent run continues. */
  #conversation(session: Session | undefined, state: AgentState): Conversation {
    return session === undefined ? new RunConversation(state.messages ?? []) : new SessionConversation(this.#deps, session.id);
  }

  /**
   * Put the turn's user message, as the LLM reads it, into the session transcript. When the chat's "Use citations"
   * changed since the model was last told (a compare variant's own setting too), it starts with a hidden
   * `<citations_changed>` block, once per change; what was told is kept on the session (and put back by undo).
   */
  async #seed(conversation: Conversation, message: MessageId | undefined, session: Session, prompt: ExposedTo, trace?: TimelineRecorder): Promise<void> {
    if (message === undefined) return;
    const row = await this.#deps.store.table('messages').get(message);
    if (row === undefined) return;
    // what the hub tells the model with this message (`#told`), kept on it so the chat can show it ("+N hidden"); told
    // once: a step that runs again reads what was recorded. A compare fork reads its chat's message: what it is told is
    // its own, and isn't recorded on that message.
    const own = row.session === session.id;
    const recorded = own ? row.parts.filter((part): part is ToldPart => part.type === 'told') : [];
    // a suggested fn's example args as the model would send them for that fn here
    const asks = suggestedExamples(row);
    // what the model reads with the message, each part on its own, at once
    const { told, written, covered, from } = await flow({ timeline: trace })
      .step('told', () => (recorded.length > 0 ? recorded : this.#told(session, row, true)))
      .step('record', ['told'], async ({ told: said }) => {
        if (!own || recorded.length > 0 || said.length === 0) return;
        const updated = await this.#deps.store.table('messages').update(row.id, { parts: [...row.parts, ...said] });
        this.#deps.bus.publish('message', { message: updated });
      })
      .step('written', () => (asks.length === 0 ? [] : this.#deps.planner.writeArgs(prompt, asks)))
      .step('covered', () => this.#covered(row.covers ?? []))
      // a chat shared with other people: the model reads who wrote each message, so it answers the right person
      .step('from', () => this.#from(session, row.author))
      .run();
    const rendered = this.#deps.enrich.render(row, new Map(asks.map((ask, index) => [ask.fn, written[index] ?? JSON.stringify(ask.args)])));
    const text = `${covered}${from}${rendered}`;
    const head = toldText(told);
    await conversation.append([{ role: 'user', content: head === '' ? text : `${head}\n\n${text}` }]);
  }

  /**
   * What the hub tells the model with a person's message, as `told` parts (each exactly the text the model reads): a
   * subagent's brief (how it works, its limits), citations going on or off, the settings the person changed since
   * their last message (their `settings-change` notes), and the chat's own instructions (the first time, when they
   * changed, or again after a compaction). `record`: what was told is noted on the chat (`citationsTold`,
   * `instructionsTold`), so it isn't told again; a preview records nothing.
   */
  async #told(session: Session, row: ChatMessage | undefined, record: boolean): Promise<ToldPart[]> {
    const { store } = this.#deps;
    const out: ToldPart[] = [];
    // a subagent reads how it works and what its limits are with each message it is handed (its command, a follow-up)
    if (session.subagent !== undefined) out.push({ type: 'told', kind: 'brief', title: 'How a subagent works', text: subagentBrief(session.subagent) });
    const cites = citationsNotice(session.citationsTold, session.citations === true);
    if (record && cites.told !== session.citationsTold) await store.table('sessions').update(session.id, { citationsTold: cites.told });
    if (cites.notice !== undefined) out.push({ type: 'told', kind: 'citations', title: session.citations === true ? 'Citations turned on' : 'Citations turned off', text: cites.notice });
    if (row !== undefined) {
      const changed = settingsChangedXml(await this.#changesBefore(row));
      if (changed !== undefined) out.push({ type: 'told', kind: 'settings', title: 'Settings you changed', text: changed });
    }
    const compaction = session.compacted?.compaction;
    const tell = instructionsToTell(session.instructionsTold, session.instructions, compaction);
    if (tell !== undefined) {
      const title = tell.text === undefined ? 'Instructions removed' : tell.why === 'changed' ? 'Changed instructions' : 'Chat instructions';
      out.push({ type: 'told', kind: 'instructions', title, text: chatInstructionsXml(tell.text, tell.why) });
      if (record) await store.table('sessions').update(session.id, { instructionsTold: { ...(tell.text === undefined ? {} : { text: tell.text }), ...(compaction === undefined ? {} : { compaction }) } });
    }
    return out;
  }

  /** The settings the person changed between their last message and this one (the chat's `settings-change` notes), oldest first. */
  async #changesBefore(row: ChatMessage): Promise<SettingChange[]> {
    const { store } = this.#deps;
    const before = (await store.table('messages').find({ where: { session: row.session, role: 'user', createdAt: { lt: row.createdAt } }, order: [['createdAt', 'desc']], limit: 1 })).items[0];
    const notes = (await store.table('messages').find({
      where: { session: row.session, role: 'note', createdAt: { gt: before?.createdAt ?? 0, lte: row.createdAt } }, order: [['createdAt', 'asc']], limit: 100,
    })).items;
    return notes.flatMap((note) => note.parts.flatMap((part) => (part.type === 'settings-change' ? part.changes : [])));
  }

  /**
   * The messages this one took over from, still unanswered (`ChatMessage.covers`): each with who wrote it, and the ask
   * to answer every one of them, each person by name, with this message. Nothing when it covers none.
   */
  async #covered(covers: readonly MessageId[]): Promise<string> {
    const messages = (await Promise.all(covers.map((id) => this.#deps.store.table('messages').get(id)))).filter((one) => one !== undefined);
    if (messages.length === 0) return '';
    const lines = await Promise.all(messages.map(async (message) => {
      const actor = await this.#deps.store.table('actors').get(message.author);
      const who = actor?.kind === 'user' ? ` from="${escapeAttribute(actor.name)}" email="${escapeAttribute(actor.email)}"` : '';
      const words = message.parts.flatMap((part) => (part.type === 'text' ? [part.text] : part.type === 'mention' ? [part.label] : [])).join(' ');
      return `<message${who}>${escapeBody(words)}</message>`;
    }));
    return `<unanswered note="${UNANSWERED_NOTE}">\n${lines.join('\n')}\n</unanswered>\n`;
  }

  /** `<from name="Bo" email="…" />` and a line break when the chat has more than one person in it; nothing otherwise. */
  async #from(session: Session, author: ActorId): Promise<string> {
    if (session.participants.filter((p) => p.role !== 'agent').length < 2) return '';
    const actor = await this.#deps.store.table('actors').get(author);
    if (actor?.kind !== 'user') return '';
    return `<from name="${escapeAttribute(actor.name)}" email="${escapeAttribute(actor.email)}" />\n`;
  }

  async control(run: Run, action: RunControlAction): Promise<ControlAnswer> {
    const done = this.#stopFor(run.id);
    try {
      return await this.#control(run, action);
    } finally {
      done();
    }
  }

  async #control(run: Run, action: RunControlAction): Promise<ControlAnswer> {
    this.#iterating.get(run.id)?.abort(action);
    // its next model call, whichever hub queued it (its calls are cancelled one by one below, each clearing its own)
    await this.#deps.queues.cancelRun(run.id, action, this.#jobs.get(run.id));
    this.#jobs.delete(run.id);
    // Read after stopping: the iteration saves its state as it goes, so the run handed in may be behind.
    const state = stateOf((await this.#deps.runs.get(run.id)) ?? run);
    if (action === 'cancel') {
      // held calls never start once it is cancelled, Continue included; a pause keeps them held
      await this.#skipHeld(run.id);
      const calls = state.pending.flatMap((call) => (call.run === undefined ? [] : [call.run]));
      for (const call of calls) await this.#deps.runs.cancel(call, run.actor);
      // a system that honours the cancel answers at once: wait a moment for it, so each call's reply says it was
      // cancelled rather than that it has no result (however quickly the store records it)
      if (calls.length > 0) await Promise.race([Promise.all(calls.map((call) => this.#deps.runs.wait(call))), sleep(CANCEL_SETTLE)]);
      // read again: skipping held calls saved them
      await this.#closeOpen(run, stateOf((await this.#deps.runs.get(run.id)) ?? run), 'cancelled');
      if (state.message !== undefined) await this.#deps.turns.finish(state.message, [{ type: 'text', text: 'Cancelled.' }], 'failed');
      await this.#deps.runs.settle(run.id, { status: 'cancelled' });
    } else {
      await this.#deps.runs.settle(run.id, { status: 'paused', resume: Json.parse(state) });
    }
    return { accepted: true };
  }

  /** The run's deadline passed: stop its iteration and its tool calls, and say so in its message. The run service settles it. */
  async stop(run: Run, error: FnError): Promise<void> {
    // the run service settles the run once this returns: until then no next iteration
    const done = this.#stopFor(run.id);
    const off = this.#deps.runs.onSettled((one) => {
      if (one.id !== run.id) return;
      done();
      off();
    });
    try {
      await this.#stop(run, error);
    } catch (thrown) {
      // the run service won't settle a run whose stop failed here: don't keep it marked
      done();
      off();
      throw thrown;
    }
  }

  async #stop(run: Run, error: FnError): Promise<void> {
    this.#iterating.get(run.id)?.abort('timeout');
    await this.#deps.queues.cancelRun(run.id, 'timeout', this.#jobs.get(run.id));
    this.#jobs.delete(run.id);
    const state = stateOf((await this.#deps.runs.get(run.id)) ?? run);
    await this.#skipHeld(run.id);
    for (const call of state.pending) {
      if (call.run === undefined) continue;
      // a subagent has time of its own, not its caller's turn's: it goes on in the background and reports back
      if (call.fn === SUBAGENT_FN && await this.#deps.runs.background(call.run)) continue;
      await this.#deps.runs.cancel(call.run, run.actor);
    }
    await this.#closeOpen(run, stateOf((await this.#deps.runs.get(run.id)) ?? run), 'stopped');
    if (state.message !== undefined) await this.#deps.turns.finish(state.message, [{ type: 'text', text: failureText(error) }], 'failed');
    this.#deps.log.info('agent.stopped', { run: run.id, code: error.code });
  }

  /** An agent outside a chat reports how far it is: steps taken of its limit, and what it is doing. */
  #progress(run: Run, step: number, of: number, message: string): void {
    void this.#deps.runs.progress?.(run.id, { fraction: Math.min(1, Math.max(0, step / Math.max(1, of))), message }).catch(() => undefined);
  }

  /** Agents have no undo of their own: their tool runs are undone one by one. */
  undo(): Promise<{ status: 'gone' }> {
    return Promise.resolve({ status: 'gone' });
  }

  /**
   * A run a session's agent no longer waits for has settled: a tool run it stopped waiting for (it went to the
   * background), or a run a system proposed while serving one of its calls (`propose`), which waited for the person's
   * approval after that call returned. How it ended goes into the session's transcript, for the agent alone to read, and
   * the agent is woken to follow up in its own words (a new turn, unless it is answering in the session already and
   * will read it on its next step). The run's card stays where it was, under the answer that started it, and resolves
   * there. Runs of other callers, of agents that aren't the session's, and runs outside a session are left alone.
   */
  async reportBack(run: Run, settled: RunSettled): Promise<void> {
    if (run.parent === undefined || run.session === undefined || settled.status === 'background') return;
    const proposed = run.key.startsWith(PROPOSED_KEY);
    if (!run.background && !proposed) return;
    // a background run is the agent's own tool call; a proposed run hangs under a system's run in the agent's turn
    const parent = await this.#deps.runs.get(proposed ? run.root : run.parent);
    if (parent?.kind !== AGENT_KIND || parent.parent !== undefined) return;
    const session = await this.#deps.store.table('sessions').get(run.session);
    if (session?.agent !== parent.fn) return;
    const reading = await this.#reading(run);
    const result = proposed ? proposedResult(run, settled, reading) : backgroundResult(run, settled, reading);
    const content = session.citations === true ? withCiteId(run.id, result) : result;
    await new SessionConversation(this.#deps, session.id).append([{ role: 'user', content }]);
    const turn = await this.#deps.turns.followUp({ turn: run.turn, agent: await this.#agentActor(parent) });
    this.#deps.log.info('agent.reported-back', { run: run.id, fn: run.fn, parent: parent.id, status: settled.status, followUp: turn ?? null });
  }

  /**
   * Re-arm the wait of every agent run that was waiting for its tools (after a restart). Another running hub's agent
   * runs are its own to watch; a gone hub's are taken over by one hub, which stamps them as its own.
   */
  async recover(only?: (run: Run) => boolean): Promise<void> {
    const { store, host } = this.#deps;
    for await (const found of rows(store.table('runs'), { where: { status: 'waiting', kind: AGENT_KIND } })) {
      if (only !== undefined && !only(found)) continue;
      if (host !== undefined && !await host.claim(found)) continue;
      const run = host === undefined || found.host === host.boot ? found : await store.table('runs').update(found.id, { host: host.boot });
      void this.#await(run, stateOf(run));
    }
  }

  /**
   * Wait until every call of an iteration has settled or gone to the background, then queue the next iteration. Held
   * calls start as the calls they wait for settle (`#release`). Everything it goes by is on the stored state, so after a
   * restart (`recover`) it carries on where it was. When the person is still there after the tool timeout, the running
   * calls go to the background and the held ones are skipped: the agent answers with what it has.
   */
  async #await(run: Run, state: AgentState): Promise<void> {
    const { runs, presence, settings, log } = this.#deps;
    const timeout = settings.queue.FNLOOM_TOOL_TIMEOUT;
    let release = (): void => undefined;
    const released = new Promise<'released'>((resolve) => { release = () => { resolve('released'); }; });
    this.#awaiting.set(run.id, release);
    const mine = (): boolean => this.#awaiting.get(run.id) === release;
    for (;;) {
      const now = await this.#release(run.id, state.iteration);
      if (now === undefined || !mine()) { if (mine()) this.#awaiting.delete(run.id); return; }
      const held = now.state.pending.filter(isHeld);
      // while calls are held, wake when one they wait for settles; then, when every call has settled or gone to the background
      const watch = held.length === 0 ? undefined : this.#anySettled(blockersOf(now.state, held));
      const progress = watch?.settled ?? Promise.all(now.state.pending.flatMap((call) => (call.run === undefined ? [] : [runs.wait(call.run)])));
      const wrapAt = await this.#wrapUpAt(run, now.state);
      const wrapIn = wrapAt === undefined ? undefined : Math.max(0, wrapAt - this.#deps.clock());
      const tick = wrapIn === undefined || wrapIn > timeout ? sleep(timeout).then(() => 'timeout' as const) : sleep(wrapIn).then(() => 'wrap-up' as const);
      const outcome = await Promise.race([progress.then(() => 'progress' as const), tick, released]).finally(() => { watch?.stop(); });
      // handed to another hub: it waits from here
      if (outcome === 'released' || !mine()) return;
      if (outcome === 'progress') {
        if (held.length === 0) break;
        continue;
      }
      // a subagent near its time limit stops waiting, so it can answer with what it has before it runs out
      if (outcome === 'wrap-up') {
        log.info('agent.wrap-up-wait', { run: run.id, iteration: state.iteration });
        await this.#backgroundCalls(now.state);
        await this.#skipHeld(run.id);
        break;
      }
      // a subagent whose calls all wait on the person's approval, for a while, reports back instead of waiting out its limit
      if (isSubagentAgent(run) && await this.#blocked(now.state)) {
        log.info('agent.blocked', { run: run.id, iteration: state.iteration });
        await this.#backgroundCalls(now.state);
        await this.#skipHeld(run.id);
        break;
      }
      if (run.session !== undefined && (await presence.active(run.session))) {
        log.info('agent.tool-timeout', { run: run.id, iteration: state.iteration, held: held.length });
        await this.#backgroundCalls(now.state);
        await this.#skipHeld(run.id);
        break;
      }
    }
    const current = await runs.get(run.id);
    // handed over meanwhile: the other hub queues the next step
    if (!mine()) return;
    this.#awaiting.delete(run.id);
    if (current?.status === 'waiting' && stateOf(current).iteration === state.iteration) this.#queue(current, state.iteration, await this.#modelOf(current));
  }

  /**
   * Whether every call an agent still waits on is waiting for the person's approval, and the first has waited at least
   * `FNLOOM_SUBAGENT_BLOCKED`.
   */
  async #blocked(state: AgentState): Promise<boolean> {
    const open: Run[] = [];
    for (const call of state.pending) {
      if (call.run === undefined) continue;
      const child = await this.#deps.runs.get(call.run);
      if (child !== undefined && !isSettled(child.status) && !child.background) open.push(child);
    }
    if (open.length === 0 || open.some((child) => child.status !== 'awaiting-approval')) return false;
    const since = Math.min(...open.map((child) => child.createdAt));
    return this.#deps.clock() - since >= this.#deps.settings.execution.FNLOOM_SUBAGENT_BLOCKED;
  }

  /** Agent runs this hub waits on for their fn calls now (each can be handed to another hub). */
  awaitingHere(): RunId[] {
    return [...this.#awaiting.keys()];
  }

  /**
   * Hand an agent run this hub waits on to another hub (an update): this hub stops waiting, the run is stamped with
   * `to`'s boot, and that hub waits for its calls and queues its next step (`adopt`). False when this hub isn't
   * waiting on it (its next step is already queued, so any hub takes it, or it isn't this hub's).
   */
  async handOver(id: RunId, to: string): Promise<boolean> {
    const release = this.#awaiting.get(id);
    if (release === undefined || this.#deps.host === undefined) return false;
    this.#awaiting.delete(id);
    release();
    await this.#deps.store.table('runs').update(id, { host: to });
    this.#deps.log.info('agent.handed-over', { run: id, to });
    return true;
  }

  /** Wait on an agent run another hub handed to this one (or this hub's own that nothing here waits on). */
  async adopt(id: RunId): Promise<boolean> {
    const { store, host } = this.#deps;
    // waited on here already, or its next step is queued from here
    if (this.#awaiting.has(id) || this.#jobs.has(id)) return false;
    const run = await store.table('runs').get(id);
    if (run?.status !== 'waiting' || run.kind !== AGENT_KIND || (host !== undefined && run.host !== host.boot)) return false;
    void this.#await(run, stateOf(run));
    return true;
  }

  /** This hub's own waiting agent runs that nothing here waits on (handed to it while it missed the word): wait on each. */
  async adoptOwn(): Promise<void> {
    const host = this.#deps.host;
    if (host === undefined) return;
    for await (const found of rows(this.#deps.store.table('runs'), { where: { status: 'waiting', kind: AGENT_KIND, host: host.boot } })) {
      if (!this.#awaiting.has(found.id) && !this.#jobs.has(found.id)) void this.#await(found, stateOf(found));
    }
  }

  /**
   * Queue a run's next model call, tagged with the model it goes to (`model:<id>`, when one is named rather than picked
   * by weights), so model calls are counted per model across hubs (`QueueView.byModel`).
   */
  #queue(run: Run, iteration: number, model?: string): void {
    if (this.#stopping.has(run.id)) return;
    const job = this.#deps.queues.enqueueLlm({
      run: run.id, turn: run.turn, iteration, priority: run.priority, ...(run.session === undefined ? {} : { session: run.session }),
    }, { tags: [...runTags(run), ...(model === undefined || model === AUTO_MODEL ? [] : [tag.model(model)])] });
    this.#jobs.set(run.id, job);
    this.#noteQueued(run.id, iteration, job);
  }

  /**
   * Tell a run whose next model call still waits in the queue after the note's time what it waits on, so the chat never
   * says only "Working…" meanwhile: every call slot busy ("Waiting for a free model slot (4 of 4 in use)"), else its turn
   * in the queue (a rate limit, a budget's window, another hub taking the work). Said again as the wait goes on; the
   * call starting clears it (`iterate`). Never said once the run has settled or moved on, or its call is running
   * (another hub may have taken it).
   */
  #noteQueued(run: RunId, iteration: number, job: string): void {
    const after = this.#deps.waitNote?.() ?? 0;
    if (after <= 0 || this.#deps.runs.progress === undefined) return;
    const queuedAt = Date.now();
    const tell = async (): Promise<void> => {
      // the call started here (or the run moved on): nothing to say
      if (this.#jobs.get(run) !== job) return;
      const row = await this.#deps.runs.get(run);
      if (row === undefined || isSettled(row.status) || stateOf(row).iteration !== iteration) return;
      const calling = await this.#deps.store.table('modelCalls').find({ where: { run, iteration, status: 'running' }, limit: 1 });
      if (calling.items.length > 0 || this.#jobs.get(run) !== job) return;
      const busy = this.#deps.queues.llmBusy?.();
      const waited = durationWords(Math.floor((Date.now() - queuedAt) / 1_000) * 1_000);
      const message = busy !== undefined && busy.running >= busy.max
        ? `${QUEUED_NOTE} (${String(busy.running)} of ${String(busy.max)} in use, ${waited})`
        : `${QUEUE_NOTE} (${waited})`;
      await this.#deps.runs.progress?.(run, { fraction: 0, message });
      setTimeout(() => { void tell().catch(() => undefined); }, Math.max(after, 5_000)).unref();
    };
    setTimeout(() => { void tell().catch(() => undefined); }, after).unref();
  }

  /**
   * The model a run's next model call goes to, as its iteration resolves it (the chat's own choice, else its agent fn's,
   * else the person's default or the chat role); undefined when it can't be told now (the call still runs untagged).
   */
  async #modelOf(run: Run): Promise<string | undefined> {
    try {
      const fn = await this.#deps.catalog.fn(run.fn);
      if (fn === undefined) return undefined;
      const payload = parseValue(LlmPayloadType, fn.decl.payload);
      const session = await this.#session(run);
      const turn = await this.#deps.store.table('turns').get(run.turn);
      return (await this.#deps.models.resolve(session?.model ?? ModelChoice.optional().parse(payload.model), turn?.user.id)).model;
    } catch {
      return undefined;
    }
  }

  /**
   * Dynamic tool calling for one step (aeye's `resolveTool`): a fn the model called by name that the step didn't send
   * (it read the name in search results or context) is checked and loaded into the chat as `hub/fns_load` loads it
   * (`#calledFns`), and its tool joins the step: its call is recorded and suspends like every call, so it runs on the
   * hub's run path (policies, approvals, flags) and reads as a loaded fn's call afterwards. Kept (`keep`) when it joined
   * the chat's tools; when the agent's tools are full it runs this step only. A fn the hub refuses reads as "not found",
   * unless the model should hear what blocks it (`tell`): then the call is answered with that, and runs nothing. None
   * outside a chat, for the text protocol, or without a resolver. `agent`: the agent's own fn, never one of its tools
   * (unless it may call itself).
   */
  #calledTools(run: Run, session: Session | undefined, person: ActorId, planned: PlannedPrompt, calls: PendingCalls, agent: QualifiedName | undefined): CalledTools | undefined {
    const resolver = this.#calledFns;
    const planner = this.#deps.planner;
    if (resolver === undefined || planner.calledTool === undefined || session === undefined || planned.rendered.protocol !== 'native') return undefined;
    const runs = new Map<string, QualifiedName>();
    const fleet = new Set<string>();
    const refused = new Map<string, CallPlan>();
    const log = this.#deps.log;
    const resolve = async (name: string): Promise<ToolResolution<HubCallContext, HubCallMetadata> | undefined> => {
      // the name as the model wrote it, read back through the prompt's names (a cut name is learned first)
      await planned.rendered.names.learn([name]);
      const fn = QualifiedName.safeParse(planned.rendered.names.fn(name)).data;
      // the mode's own tools stand for some hub fns (static mode's load and find), never offered by their names
      if (fn === undefined || fn === agent || planned.mode.replaces.has(fn)) return undefined;
      const found = await resolver({ agent: run, person, fn });
      if (found.status === 'refused') {
        if (!found.tell) return undefined;
        // any args: the call only records it, to answer it with what blocks the fn (its own args would be asked about first)
        const name = modelFnName(fn);
        refused.set(name, refusedCall(fn, found.reason, found.blocked));
        log.info('agent.called-fn.refused', { run: run.id, fn, reason: found.reason });
        const spec = { name, description: found.reason, parameters: { type: 'object' } };
        return { tool: agentTool({ name, description: found.reason, schema: ANY_ARGS, spec }, calls), keep: false };
      }
      const made = await planner.calledTool?.(planned, fn);
      if (made === undefined) return undefined;
      const tool = agentTool(made.tool, calls);
      runs.set(made.tool.name, fn);
      if (made.fleet) fleet.add(made.tool.name);
      log.info('agent.called-fn', { run: run.id, fn, status: found.status, ...(found.status === 'loaded' && found.dropped.length > 0 ? { dropped: [...found.dropped] } : {}) });
      return { tool, keep: found.status === 'loaded' };
    };
    return {
      resolve: (name) => resolve(name),
      refused: (call) => (call.type === 'tool' ? refused.get(call.name) : undefined),
      prompt: () => (runs.size === 0 ? planned : {
        ...planned, rendered: { ...planned.rendered, fns: new Map([...planned.rendered.fns, ...runs]), fleet: new Set([...planned.rendered.fleet, ...fleet]) },
      }),
    };
  }

  /**
   * Record the calls core refused (args that don't fit their tool's schema) as runs settled invalid-input at once, so
   * the chat shows each calmly, as retried, and the fn's metrics count it ("Thinking harder"). Core already answered
   * each in the conversation and asked the model again in the same job, so nothing is answered here. A call that names
   * no fn (a garbled name) is answered by core alone. Keyed by iteration and call id, like every call's run.
   */
  async #recordRefused(
    run: Run, iteration: number, refused: readonly RefusedCall[], names: ModelFnNames, fns: ReadonlyMap<string, QualifiedName>, llmCall: Run['llmCall'], message: MessageId | undefined,
  ): Promise<void> {
    if (refused.length === 0) return;
    const caller = await this.#agentActor(run);
    const tracked: Array<{ run: RunId; fn: QualifiedName }> = [];
    const seen = new Map<string, number>();
    for (const call of refused) {
      // core asks again in the same job, where a model may reuse a call's id: each refusal is its own run, and never
      // the run of the call that finally fits
      const attempt = seen.get(call.toolCallId) ?? 0;
      seen.set(call.toolCallId, attempt + 1);
      const { fn, args } = refusedFn(call, names, fns);
      if (fn === undefined || (await this.#deps.catalog.fn(fn)) === undefined) continue;
      // a fn that wasn't one of the step's tools is no slip in its args: core stopped the stream at the tool's name
      // (so the call has no args) and told the model the tool wasn't found; the chat says plainly it wasn't available
      const invalid: InvalidInput = notOffered(call, fns)
        ? { source: 'unavailable', problems: [{ path: '', message: notOfferedWords(fn) }] }
        : { source: 'schema', problems: [{ path: '', message: call.error.replace(/^Error parsing tool arguments: /, '') }] };
      try {
        const started = await this.#deps.runs.start({
          fn, args, invalid, turn: run.turn, parent: run.id, key: `${toolCallKey(iteration, call.toolCallId)}${REFUSED_KEY}${attempt}`, actor: run.actor, caller,
          priority: run.priority, background: false, handlers: [], toolCallId: call.toolCallId, ...(run.session === undefined ? {} : { session: run.session }), ...(llmCall === undefined ? {} : { llmCall }),
        });
        tracked.push({ run: started.run, fn });
        this.#deps.log.info('agent.invalid-input', { run: run.id, iteration, fn, source: invalid.source });
      } catch (error) {
        this.#deps.log.warn('agent.invalid-input.unrecorded', { run: run.id, fn, error: messageOf(error) });
      }
    }
    if (message !== undefined && tracked.length > 0) await this.#deps.turns.track(message, tracked);
  }

  /** The native tool calls of an iteration that suspended, in the order the model made them, with the message holding them. */
  #toolCalls(collected: readonly LlmMessage[], calls: PendingCalls): { calls: ModelCalls; index: number } {
    const index = lastToolCallsIndex(collected);
    const ids = collected[index]?.toolCalls?.map((c) => c.id) ?? [];
    return { index, calls: calls.inOrder(ids).map((call) => ({ toolCallId: call.toolCallId, block: false, out: { type: 'tool', id: call.toolCallId, name: call.name, args: call.args } })) };
  }

  /** The `<run>` blocks of a text-protocol answer (none for native tools or an answer without blocks), each with a made-up call id. */
  #blockCalls(collected: readonly LlmMessage[], answer: AgentOutput | undefined, iteration: number): { calls: ModelCalls; index: number } | undefined {
    if (typeof answer !== 'string') return undefined;
    const found = parseRunBlocks(answer).calls;
    if (found.length === 0) return undefined;
    const index = collected.findLastIndex((m) => m.role === 'assistant');
    return {
      index,
      calls: found.map((block, i) => {
        const id = `block_${iteration}_${i + 1}`;
        return { toolCallId: id, block: true, out: { type: 'block', id, ...block } };
      }),
    };
  }

  /**
   * Start an iteration's calls as child runs: each planned run of a fn (never a wrapper: a static `run` starts the fn
   * it names), keyed by its iteration and call id, so a job that runs the iteration again gets the same runs back while
   * a model that reuses ids across iterations (some do) still gets new runs. A call refused before it ran (invalid
   * input) is answered with its reply; a run that can't start is answered with why. A call whose claims conflict with
   * an earlier call's (`claims.ts`) is held instead: it starts once those have settled (`#release`).
   */
  async #startCalls(
    run: Run, iteration: number, calls: ReadonlyArray<ModelCalls[number] & { plan: CallPlan }>, llmCall: Run['llmCall'], step: { user: UserInfo; sequential: boolean },
    repaired: ReadonlyMap<string, readonly ArgRepair[]> = new Map(),
  ): Promise<PendingCall[]> {
    const caller = await this.#agentActor(run);
    const waits = await stepWaits(this.#deps, { ...step, caller: run.id, session: run.session }, calls.map(({ toolCallId, plan }) => ({
      toolCallId, fn: plan.type === 'run' ? plan.fn : undefined, args: plan.args ?? {},
    })));
    const pending: PendingCall[] = [];
    for (const [index, { toolCallId, block, plan, out }] of calls.entries()) {
      const marker = block ? { block: true } : {};
      if (plan.type === 'invalid') {
        // refused input for a fn the model named is still a run (settled invalid-input at once), so the chat shows it
        // as retried and the fn's metrics count it; the model reads the plan's reply, with the fn's card
        const recorded = plan.fn === undefined ? undefined : await this.#deps.runs.start({
          fn: plan.fn, args: plan.args ?? {}, invalid: plan.invalid, turn: run.turn, parent: run.id, key: toolCallKey(iteration, toolCallId), actor: run.actor, caller,
          priority: run.priority, background: false, handlers: [], toolCallId, ...(run.session === undefined ? {} : { session: run.session }), ...(llmCall === undefined ? {} : { llmCall }),
        }).then((started) => started.run, (error: unknown) => {
          this.#deps.log.warn('agent.invalid-input.unrecorded', { run: run.id, fn: plan.fn ?? null, error: messageOf(error) });
          return undefined;
        });
        pending.push({ toolCallId, fn: plan.fn ?? (out.type === 'tool' ? out.name : out.fn ?? 'run'), invalid: plan.reply, ...(recorded === undefined ? {} : { run: recorded }), ...marker });
        this.#deps.log.info('agent.invalid-input', { run: run.id, iteration, fn: plan.fn ?? null, source: plan.invalid.source });
        continue;
      }
      const repairs = repaired.get(toolCallId) ?? [];
      const held: HeldCall = {
        after: waits[index] ?? [], args: plan.args, ...(plan.on === undefined ? {} : { on: plan.on }), ...(llmCall === undefined ? {} : { llmCall }), ...(repairs.length === 0 ? {} : { repairs: [...repairs] }),
      };
      if (held.after.length > 0) {
        pending.push({ toolCallId, fn: plan.fn, held, ...marker });
        this.#deps.log.info('agent.call-held', { run: run.id, iteration, fn: plan.fn, after: held.after });
        continue;
      }
      pending.push(await this.#startCall(run, caller, iteration, { toolCallId, fn: plan.fn, held, ...marker }));
    }
    return pending;
  }

  /** Start one call as a child run, keyed by its iteration and call id (so starting it again gets the same run back). */
  async #startCall(run: Run, caller: ActorId, iteration: number, call: PendingCall & { held: HeldCall }): Promise<PendingCall> {
    const { held, skipped: _skipped, ...rest } = call;
    try {
      const started = await this.#deps.runs.start({
        fn: QualifiedName.parse(call.fn), args: held.args, turn: run.turn, parent: run.id, key: toolCallKey(iteration, call.toolCallId), actor: run.actor, caller, priority: run.priority,
        background: false, handlers: [], toolCallId: call.toolCallId, ...(held.on === undefined ? {} : { on: held.on }), ...(run.session === undefined ? {} : { session: run.session }),
        ...(held.llmCall === undefined ? {} : { llmCall: held.llmCall }), ...(held.repairs === undefined ? {} : { repairs: held.repairs }),
      });
      return { ...rest, run: started.run };
    } catch (error) {
      return { ...rest, error: causeOf(error, RunRefused)?.error.message ?? messageOf(error) };
    }
  }

  /**
   * Start the held calls of an iteration whose waits are over: every call each waits for has settled (one that never
   * became a run counts as settled; one in the background is still running). Each start is saved on the agent's state
   * at once, so a restart neither loses a held call nor starts it twice (a call started again gets its run back by its
   * key). The agent run and its state as they are now, or undefined when the run no longer waits for this iteration.
   */
  async #release(id: RunId, iteration: number): Promise<{ run: Run; state: AgentState } | undefined> {
    for (;;) {
      const run = await this.#deps.runs.get(id);
      if (run?.status !== 'waiting') return undefined;
      const state = stateOf(run);
      if (state.iteration !== iteration) return undefined;
      const ready = await this.#ready(state);
      if (ready.length === 0) return { run, state };
      const caller = await this.#agentActor(run);
      // the state already names the iteration it runs next; its pending calls were made by the one before
      const made = iteration - 1;
      for (const call of ready) {
        const started = await this.#startCall(run, caller, made, call);
        this.#deps.log.info('agent.call-released', { run: id, iteration, fn: call.fn, child: started.run ?? null });
        if (!(await this.#saveStarted(id, iteration, started))) {
          // the agent stopped waiting while the call started: a cancelled or finished agent leaves no call running (a
          // paused one finds it again by its key when it resumes)
          const now = await this.#deps.runs.get(id);
          if (started.run !== undefined && now?.status !== 'paused') await this.#deps.runs.cancel(started.run, run.actor);
          return undefined;
        }
        if (started.run !== undefined && state.message !== undefined) await this.#deps.turns.track(state.message, [{ run: started.run, fn: QualifiedName.parse(started.fn) }]);
      }
    }
  }

  /** The held calls whose waits are over, in the model's order. */
  async #ready(state: AgentState): Promise<Array<PendingCall & { held: HeldCall }>> {
    const byId = new Map(state.pending.map((call) => [call.toolCallId, call]));
    const settled = async (toolCallId: string): Promise<boolean> => {
      const call = byId.get(toolCallId);
      if (call === undefined || call.skipped === true) return true;
      if (call.run === undefined) return call.held === undefined;
      const child = await this.#deps.runs.get(call.run);
      return child === undefined || isSettled(child.status);
    };
    const ready: Array<PendingCall & { held: HeldCall }> = [];
    for (const call of state.pending) {
      if (!isHeld(call)) continue;
      const waits = await Promise.all(call.held.after.map(settled));
      if (waits.every(Boolean)) ready.push(call);
    }
    return ready;
  }

  /** Save a held call as started (its run, or why it couldn't start), if the agent still waits for its iteration. */
  async #saveStarted(id: RunId, iteration: number, started: PendingCall): Promise<boolean> {
    return this.#deps.store.tx(async (tx) => {
      const run = await tx.table('runs').get(id);
      if (run?.status !== 'waiting') return false;
      const state = stateOf(run);
      if (state.iteration !== iteration) return false;
      const pending = state.pending.map((call) => (call.toolCallId === started.toolCallId ? started : call));
      await tx.table('runs').update(id, { resume: Json.parse({ ...state, pending }) });
      return true;
    });
  }

  /** Mark an iteration's held calls as never to start: the agent stopped waiting for them. */
  async #skipHeld(id: RunId): Promise<void> {
    await this.#deps.store.tx(async (tx) => {
      const run = await tx.table('runs').get(id);
      if (run === undefined) return;
      const state = stateOf(run);
      if (!state.pending.some(isHeld)) return;
      const pending = state.pending.map((call): PendingCall => (isHeld(call) ? { ...call, skipped: true } : call));
      await tx.table('runs').update(id, { resume: Json.parse({ ...state, pending }) });
    });
  }

  /**
   * Settles once any of these runs settles (in the background a run is still running), or at once when none is
   * running now. `stop` drops the listener.
   */
  #anySettled(ids: readonly RunId[]): { settled: Promise<void>; stop: () => void } {
    let stop = (): void => undefined;
    const settled = new Promise<void>((resolve) => {
      const heard = new Set<RunId>();
      let open: ReadonlySet<RunId> | undefined;
      // listening first, so a run that settles while the rows are read is still heard
      stop = this.#deps.runs.onSettled((run) => {
        heard.add(run.id);
        if (open?.has(run.id) === true) resolve();
      });
      void Promise.all(ids.map((id) => this.#deps.runs.get(id))).then((rows) => {
        open = new Set(rows.flatMap((row) => (row === undefined || isSettled(row.status) ? [] : [row.id])));
        if (open.size === 0 || [...open].some((id) => heard.has(id))) resolve();
      }, () => { resolve(); });
    });
    return { settled, stop: () => { stop(); } };
  }

  /**
   * The replies for an iteration's calls, in call order: a tool message for a native call, a `<result>` user message
   * for a block. Refused input is answered with what was wrong and doesn't count as a failure; a run's exposed fns
   * follow its result. `allFailed` says whether every call failed; `stopped` is set when a fn's output hook stopped a
   * call (the agent run ends with that reason).
   */
  async #replies(pending: readonly PendingCall[], prompt: ExposedTo | undefined): Promise<{ messages: LlmMessage[]; allFailed: boolean; stopped?: FnError }> {
    let stopped: FnError | undefined;
    let failed = 0;
    // out to the model: every fn a reply names is spelled as the model calls it in this session's mode
    const names = prompt === undefined ? undefined : await this.#deps.planner.names(prompt);
    // each reply is written first, then every name the replies hold is looked up in one batch and spelled
    // a call that showed the model a resource: the reference follows the replies, made for the model at each call
    const shown: LlmMessage[] = [];
    const unspoken = await Promise.all(pending.map(async (call): Promise<{ readonly call: PendingCall; readonly text: string }> => {
      const reply = (status: string, content: string) => ({ call, text: call.block === true ? resultText(call.fn, status, content) : content });
      if (call.invalid !== undefined) return reply('invalid-input', call.invalid);
      // a held call the agent stopped waiting for never ran; that isn't the call failing
      if (call.run === undefined && call.held !== undefined) return reply('skipped', heldReply({ ...call, held: call.held }, pending));
      if (call.run === undefined) {
        failed += 1;
        return reply('failed', `Error: ${call.error ?? 'the call could not start'}`);
      }
      const child = await this.#deps.runs.get(call.run);
      const outcome = child?.outcome;
      if (outcome?.status === 'invalid-input') return reply('invalid-input', invalidReply(outcome.invalid));
      // a subagent that stopped waiting on an approval reads that it is still asked, and that it should report
      if (child?.status === 'awaiting-approval' && prompt?.session?.subagent !== undefined) return reply('waiting', awaitingReply(child, this.#deps.clock()));
      const settled: RunSettled = child === undefined ? { status: 'failed', error: fnError('fatal', 'the run is gone') }
        : isSettled(child.status) ? settledOf(outcome, child.id) : { status: 'background', run: child.id };
      // a result read as JSON has its fn-name fields (`g.fnName()` in its fn's result type) as the model calls those fns
      const returns = names === undefined || child === undefined || settled.status !== 'done' ? undefined : (await this.#deps.catalog.fn(child.fn))?.decl.returns;
      const encode = names === undefined ? undefined : (value: Json): Json => names.value(value, returns);
      if (settled.status === 'failed') failed += 1;
      if (settled.status === 'failed' && settled.error.code === OUTPUT_REFUSED) stopped ??= settled.error;
      if (settled.status === 'done' && child?.fn === SEND_FN) shown.push(...shownOf(child.args));
      const exposed = outcome?.status === 'done' && outcome.expose !== undefined && prompt !== undefined ? await this.#deps.planner.exposed(outcome.expose, prompt) : '';
      const reading = child === undefined ? { rows: this.#deps.settings.execution.FNLOOM_HEADLESS_RESULT_ROWS, watched: false } : await this.#reading(child);
      const examples = settled.status === 'done' && prompt !== undefined && encode !== undefined ? await this.#examplesPage(settled.result, prompt, encode) : undefined;
      const text = examples ?? settledReply(settled, reading, encode, child?.fn);
      // a call its approver edited: the model learns the args that actually ran
      const edited = child?.edited === undefined ? text : `${editedReply(child.edited.before, child.args)}\n\n${text}`;
      const content = exposed === '' ? edited : `${edited}\n\n${exposed}`;
      // with citations on, the model reads each result's id first: what its cites name
      return reply(settled.status, prompt?.session?.citations === true ? withCiteId(call.run, content) : content);
    }));
    await names?.learn(unspoken.map((reply) => reply.text));
    // its fns spelled, then the examples kept from the speller (a page of examples' args) written as they are
    const spoken = (text: string): string => (names === undefined ? plainDeferred(text) : spelled(names, text));
    const messages = unspoken.map(({ call, text }): LlmMessage => (call.block === true
      ? { role: 'user', content: spoken(text) }
      : { role: 'tool', toolCallId: call.toolCallId, content: spoken(text) }));
    messages.push(...shown);
    return { messages, allFailed: pending.length > 0 && failed === pending.length, ...(stopped === undefined ? {} : { stopped }) };
  }

  /**
   * A page of a fn's examples (`hub/fns_examples`) as the model reads it: its fields as any result's (`encode`), each
   * example's args written as the model would send them for that fn here (`PromptPlanner.writeArgs`), kept from the
   * fn-name speller. Undefined for a result that isn't such a page.
   */
  async #examplesPage(result: Json, prompt: ExposedTo, encode: (value: Json) => Json): Promise<string | undefined> {
    const page = FnExamplesPage.safeParse(result);
    if (!page.success) return undefined;
    const written = await this.#deps.planner.writeArgs(prompt, page.data.items.map((item) => ({ fn: page.data.fn, args: item.args })));
    const rest = JsonObject.parse(encode(Json.parse({ ...page.data, items: page.data.items.map(({ args: _args, ...item }) => item) })));
    const items = Array.isArray(rest['items']) ? rest['items'] : [];
    // each example's args go in as their text (a deferred value, put in place once the JSON is written)
    const asValue = (text: string | undefined): unknown => (text === undefined ? null : text.startsWith('⟦') ? text : JSON.parse(text));
    const shown = { ...rest, items: items.map((item, index) => ({ args: asValue(written[index]), ...(typeof item === 'object' && item !== null && !Array.isArray(item) ? item : {}) })) };
    return inlineDeferred(JSON.stringify(shown));
  }

  /**
   * A conversation as the model takes it (`AgentLoopDeps.media`); as kept when there is no media service or it fails.
   * Either way no image part that isn't a real picture goes out (`pictureParts`): one would fail every turn after it.
   */
  async #media(messages: readonly LlmMessage[], model: string, who: Asking): Promise<LlmMessage[]> {
    if (this.#deps.media === undefined) return pictureParts([...messages]);
    try {
      return await this.#deps.media.expand(messages, model, who);
    } catch (error) {
      this.#deps.log.warn('agent.media-failed', { model, error: messageOf(error) });
      return pictureParts([...messages]);
    }
  }

  /**
   * How the model reads a tool run's table result: watched (`RunInfo.watched`, a chat turn on an open session) the
   * person sees the table and the model gets a few rows; unwatched no one sees it and the model gets more to answer from.
   */
  async #reading(run: Run): Promise<TableReading> {
    const { execution } = this.#deps.settings;
    const watched = (await this.#deps.runs.info(run)).watched === true;
    return { rows: watched ? execution.FNLOOM_TOOL_RESULT_ROWS : execution.FNLOOM_HEADLESS_RESULT_ROWS, watched };
  }

  /** The assistant message a session's agent answers into, opened on its first iteration. */
  async #message(run: Run, state: AgentState, replyTo: MessageId | undefined): Promise<MessageId> {
    if (state.message !== undefined) return state.message;
    const opened = await this.#deps.turns.begin({ turn: run.turn, author: await this.#agentActor(run), ...(replyTo === undefined ? {} : { replyTo }) });
    return opened.id;
  }

  /**
   * The actor of an agent fn (the author of its messages and the caller of its tools), made on first use. Never the
   * person who ran it: an agent's tool calls are the agent's, so policies ask for them as they would in a session.
   */
  async #agentActor(run: Run): Promise<ActorId> {
    const known = this.#agents.get(run.fn);
    if (known !== undefined) return known;
    const fn = await this.#deps.catalog.fn(run.fn);
    if (fn === undefined) throw new Error(`${run.fn} no longer exists`);
    const actor = await ensureAgentActor(this.#deps, fn);
    this.#agents.set(run.fn, actor.id);
    return actor.id;
  }

  /** The conversation to keep on the state (only for agents that aren't a session's). */
  #saved(conversation: Conversation): Pick<AgentState, 'messages'> {
    return conversation instanceof RunConversation ? { messages: conversation.saved } : {};
  }

  /**
   * A run that stops (fails, is cancelled, or runs out of time) while its native tool calls wait for replies: each call
   * still without a `tool` reply in the session's transcript gets one (how its run stands, or that it has no result), so
   * the chat never holds a call with no reply (providers refuse every later request over one). Idempotent: calls
   * already answered are left alone. `<run>` block calls need no reply and stay pending (Continue answers them); a
   * conversation that isn't a session's is kept on the run and answered on Continue. Never throws (logged instead).
   */
  async #closeOpen(run: Run, state: AgentState, reason: 'failed' | 'cancelled' | 'stopped'): Promise<AgentState> {
    const native = state.pending.filter((call) => call.block !== true);
    if (native.length === 0) return state;
    try {
      const session = await this.#session(run);
      if (session === undefined) return state;
      const conversation = this.#conversation(session, state);
      const after = (await conversation.messages()).slice(state.anchor + 1);
      const answered = new Set(after.flatMap((message) => (message.role === 'tool' && message.toolCallId !== undefined ? [message.toolCallId] : [])));
      const open = native.filter((call) => !answered.has(call.toolCallId));
      if (open.length > 0) {
        const fallback = (toolCallId: string): LlmMessage => ({ role: 'tool', toolCallId, content: `Error: this call has no result — the turn stopped (${reason}) before it came back.` });
        // a call whose run is still going says it has no result: the run is being stopped with this one, and nothing
        // posts its result later (only a run the agent let go on in the background has that)
        const going = new Set<string>();
        for (const call of open) {
          const child = call.run === undefined ? undefined : await this.#deps.runs.get(call.run);
          if (child !== undefined && !isSettled(child.status) && !child.background) going.add(call.toolCallId);
        }
        let replies: LlmMessage[];
        try {
          const made = (await this.#replies(open, await this.#exposedTo(run, session))).messages;
          replies = made.map((message) => (message.role === 'tool' && message.toolCallId !== undefined && going.has(message.toolCallId) ? { ...message, content: fallback(message.toolCallId).content } : message));
        } catch (error) {
          this.#deps.log.warn('agent.close-replies-failed', { run: run.id, reason, error: messageOf(error) });
          replies = [];
        }
        // every open call answered, whatever the replies hold
        const replied = new Set(replies.flatMap((message) => (message.role === 'tool' && message.toolCallId !== undefined ? [message.toolCallId] : [])));
        await conversation.answer(state.anchor, [...replies, ...open.flatMap((call) => (replied.has(call.toolCallId) ? [] : [fallback(call.toolCallId)]))]);
      }
      const next: AgentState = { ...state, pending: state.pending.filter((call) => call.block === true) };
      await this.#deps.store.table('runs').update(run.id, { resume: Json.parse(next) });
      this.#deps.log.info('agent.closed-open', { run: run.id, reason, closed: open.length });
      return next;
    } catch (error) {
      this.#deps.log.warn('agent.close-failed', { run: run.id, reason, error: messageOf(error) });
      return state;
    }
  }

  /** Who a session agent's replies are written for (fn names spelled as its model calls them); undefined when that can't be worked out. */
  async #exposedTo(run: Run, session: Session): Promise<ExposedTo | undefined> {
    try {
      const fn = await this.#deps.catalog.fn(run.fn);
      const turn = await this.#deps.store.table('turns').get(run.turn);
      if (fn === undefined || turn === undefined) return undefined;
      const payload = parseValue(LlmPayloadType, fn.decl.payload);
      const metadata = await this.#deps.models.resolve(session.model ?? ModelChoice.optional().parse(payload.model), turn.user.id);
      return { session, agent: fn, model: metadata.model ?? AUTO_MODEL, access: await this.#deps.access.scope(turn.user.id) };
    } catch {
      return undefined;
    }
  }

  async #fail(run: Run, given: AgentState, failed: FnError): Promise<void> {
    const state = await this.#closeOpen(run, given, 'failed');
    await this.#deps.store.table('runs').update(run.id, { resume: Json.parse(state) });
    if (state.message !== undefined) await this.#deps.turns.finish(state.message, [{ type: 'text', text: failureText(failed) }], 'failed');
    const outcome: OutcomeWire = { status: 'failed', error: failed };
    await this.#deps.runs.settle(run.id, outcome);
  }
}

/**
 * What a session's agent reads when a run it stopped waiting for settles: the fn, how it ended and what it gave,
 * tagged so the agent can tell it from what a person wrote, and asked to tell the person what came of it.
 */
export function backgroundResult(run: Pick<Run, 'fn'>, settled: Exclude<RunSettled, { status: 'background' }>, reading: TableReading): string {
  return `<background-result fn="${run.fn}" status="${settled.status}">\n${settledReply(settled, reading, undefined, run.fn)}\n</background-result>\n`
    + 'A call you made earlier finished after you stopped waiting for it. Tell the person what came of it, briefly, in your own words.';
}

/**
 * What a session's agent reads when a run proposed for the person's approval settles: approved and its result,
 * declined with who declined and why, or how else it ended, tagged so the agent can tell it from what a person wrote,
 * and asked to tell the person what came of it.
 */
export function proposedResult(run: Pick<Run, 'fn'>, settled: Exclude<RunSettled, { status: 'background' }>, reading: TableReading): string {
  const declined = settled.status === 'cancelled' && settled.error?.code === DECLINED_CODE;
  const outcome = declined ? 'declined' : settled.status === 'done' ? 'approved' : settled.status;
  const ask = declined
    ? 'The person declined a change you proposed earlier. Acknowledge it briefly and, if the reason suggests another way, offer it.'
    : 'A change you proposed earlier was answered. Tell the person what came of it, briefly, in your own words.';
  return `<approval-result fn="${run.fn}" outcome="${outcome}">\n${settledReply(settled, reading)}\n</approval-result>\n${ask}`;
}

/** What an agent's message says when its run fails. */
function failureText(error: FnError): string {
  return `I couldn't finish: ${error.message}`;
}

/** A subagent's last steps: it is told to wrap up when this many are left. */
const WRAP_UP_STEPS = 2;

/** A subagent is told to wrap up once it has spent this share of its spend limit. */
const WRAP_UP_SPEND = 0.85;

/** How long before its time runs out a subagent is told to wrap up: a minute, or a fifth of its time when that is shorter. */
export function wrapUpMargin(time: number): number {
  return Math.min(60_000, Math.floor(time / 5));
}

/** A limit a subagent is close to, and what it has left of it (milliseconds, steps or dollars). */
interface NearLimit {
  readonly kind: 'subagent-time' | 'subagent-steps' | 'subagent-cost';
  readonly left: number;
}

/** What a subagent reads when it is close to a limit: stop and answer. */
export function wrapUpNote(near: NearLimit): string {
  const what = near.kind === 'subagent-time' ? `about ${durationWords(Math.max(1_000, near.left))} of your time is left`
    : near.kind === 'subagent-steps' ? `you have ${limitValueText(near.left, 'steps')} left`
      : `you have about ${limitValueText(near.left, 'usd')} of your spending left`;
  return `<limit_warning>${what}. Stop calling fns now and write your answer with what you have found so far: what you found, what is still open, and anything that blocked you. Your caller can carry you on with more room if needed.</limit_warning>`;
}

/** The brief a subagent reads with each message it is handed: how it reports, and its limits. */
export function subagentBrief(scope: Pick<SubagentScope, 'limits'>): string {
  const { limits } = scope;
  const room = [`${durationWords(limits.timeout)} of time`, `${limitValueText(limits.maxSpend, 'usd')} to spend`, limits.maxSteps === undefined ? 'no step limit' : limitValueText(limits.maxSteps, 'steps')];
  return [
    '<subagent_brief>',
    'You are a subagent: another agent handed you the job below and reads only your final answer (the person can open this chat too). Work until the job is done, then answer with exactly what was asked.',
    `Your limits: ${room.join(', ')}. When the hub tells you one is nearly used up, stop calling fns and answer with what you have.`,
    'If something blocks you (a folder or fn you can\'t reach, a refusal, an approval the person hasn\'t given or denied), don\'t keep working around it: answer right away with what you found so far and exactly what blocked you, so your caller can sort it out and carry you on.',
    '</subagent_brief>',
  ].join('\n');
}

/** The reply to a call that still waits for the person's approval when its agent stops waiting on it. */
export function awaitingReply(child: Pick<Run, 'fn' | 'createdAt'>, now: number): string {
  return `${child.fn} is still waiting for the person's approval (${durationWords(Math.max(1_000, now - child.createdAt))} so far). It may still run if they approve it, but its result won't come back to you. Don't wait for it: answer now with what you have, and say that you need it approved to go on.`;
}

/**
 * The limit a provider's error says stopped a model call, read from its words: the model's context window, its answer
 * length, its rate limit, or the provider's spend cap (credits or quota used up). Undefined for any other error.
 */
export function providerLimitOf(message: string): 'context-window' | 'output-tokens' | 'rate-limit' | 'provider-spend' | undefined {
  if (/context (length|window)|maximum context|prompt is too long|too many (input )?tokens|input is too long/i.test(message)) return 'context-window';
  if (/\bmax_tokens\b|max(imum)?[ _]?(output|completion)[ _]?tokens|output limit|finish[_ ]reason[^a-z]*length/i.test(message)) return 'output-tokens';
  if (/insufficient (credits|funds|quota|balance)|credit balance|quota exceeded|spend(ing)? limit|billing|payment required|\b402\b/i.test(message)) return 'provider-spend';
  if (/rate[ -]?limit|too many requests|\b429\b/i.test(message)) return 'rate-limit';
  return undefined;
}

/** A number field of a model's info, or 0 when it has none. */
function numberOf(info: object | undefined, field: string): number {
  if (info === undefined || !(field in info)) return 0;
  const value: unknown = Object.entries(info).find(([key]) => key === field)?.[1];
  return typeof value === 'number' ? value : 0;
}

/** The limits an agent run that stopped at one can carry on from (Continue), with more room where it needs it. */
const CONTINUABLE_LIMITS: ReadonlySet<LimitKind> = new Set<LimitKind>([
  'turn-time', 'turn-steps', 'turn-cost', 'subagent-time', 'subagent-steps', 'subagent-cost', 'subagent-tokens', 'subagent-calls', 'tool-failures',
  // a provider's limit: carry on once it has passed (a rate limit), the chat was compacted, or the answer can be shorter
  'context-window', 'output-tokens', 'rate-limit',
]);

/** Whether an agent run stopped in a way Continue carries on: at its step, time or spend limit, or cancelled. */
export function continuable(run: Pick<Run, 'status' | 'outcome'>): boolean {
  if (run.status === 'cancelled') return true;
  if (run.status !== 'failed' || run.outcome?.status !== 'failed') return false;
  const { error } = run.outcome;
  return error.code === MAX_ITERATIONS || (error.limit !== undefined && CONTINUABLE_LIMITS.has(error.limit.kind));
}

/** An agent run as its errors name it: a subagent by its title (never the agent fn it runs), else its fn. */
export function agentName(run: Pick<Run, 'fn'>, session: Pick<Session, 'subagent' | 'title'> | undefined): string {
  // a chat's own agent is the turn itself; a saved llm fn (no chat) is named by its fn
  if (session === undefined) return run.fn;
  if (session.subagent === undefined) return 'This turn';
  return session.title === '' ? 'The subagent' : `The subagent "${session.title}"`;
}

/** Where an agent run's limit is changed: its subagent, or its turn and chat. */
function limitWhere(run: Pick<Run, 'id' | 'turn' | 'session'>, session: Pick<Session, 'subagent'> | undefined): LimitHit['where'] {
  return {
    place: session?.subagent === undefined ? 'turn' : 'subagent', turn: run.turn, run: run.id, ...(run.session === undefined ? {} : { session: run.session }),
  };
}

/** An agent run's loop state. */
export function stateOf(run: Run): AgentState {
  const parsed = AgentState.safeParse(run.resume);
  return parsed.success ? parsed.data : START;
}

/** The args of a refused fn's stand-in tool (`#calledTools`): any object, so its call is recorded and answered with what blocks it. */
const ANY_ARGS = a.object({});

/** One step's dynamic tool calling (`#calledTools`): aeye's resolver, the calls it refused with a reason, and the prompt its calls are read with. */
interface CalledTools {
  readonly resolve: (name: string) => Promise<ToolResolution<HubCallContext, HubCallMetadata> | undefined>;
  /** The answer to a call of a fn the hub refused and told the model about, when the call was one. */
  readonly refused: (call: ModelCallOut) => CallPlan | undefined;
  /** The step's prompt with the fns it resolved among its tools, to read their calls. */
  readonly prompt: () => PlannedPrompt;
}

/** The calls of one iteration before they are interpreted: their id, whether they came as a `<run>` block, and what the model wrote. */
type ModelCalls = Array<{ readonly toolCallId: string; readonly block: boolean; readonly out: ModelCallOut }>;

/** What the model reads for input the hub refused: each problem, by where it was. */
export function invalidReply(invalid: InvalidInput): string {
  const messages = invalid.problems.map((p) => p.message).join('\n');
  switch (invalid.source) {
    // the fn's input hook: not the model's mistake, so it isn't asked to fix anything
    case 'unavailable': return `Not available now: ${messages}`;
    // the fn's output hook refused the result; its message already asks for another try
    case 'result': return messages;
    case 'json': case 'schema': case 'validation': return `The input was not accepted; fix it and try again:\n${problemLines(invalid.problems)}`;
  }
}

/** The index of the last assistant message with tool calls. */
function lastToolCallsIndex(messages: readonly LlmMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'assistant' && (messages[i]?.toolCalls?.length ?? 0) > 0) return i;
  }
  return -1;
}

/** The answers of agents whose returns aren't objects, asked for as `{ result }`, made once per signature. */
const wrappedReturns = new WeakMap<FnSignature, Bundle<AgentOutput, HarnessGrammarArgs>>();

/**
 * How an agent's answer is asked for and read back: text as text, objects as they are, anything else wrapped. Its
 * schema is the fn's returns bound with the prompt's names, so a fn-name field in the answer comes back qualified.
 */
function outputOf(signature: FnSignature, names: FnNameSpelling): { schema?: Bindable<AgentOutput>; result: (output: AgentOutput) => Json } {
  if (signature.returns.name === 'text') return { result: (output) => (typeof output === 'string' ? output : JSON.stringify(output)) };
  const returns = signature.returnsFor<AgentOutput>(names);
  if (isObjectBound(signature.returnsFor())) return { schema: bindable(returns), result: (output) => Json.parse(output) };
  let wrapped = wrappedReturns.get(signature);
  if (wrapped === undefined) wrappedReturns.set(signature, (wrapped = HarnessGrammar.result<AgentOutput>(a.object({ result: returns.root }))));
  return { schema: bindable(wrapped.bind(signature.returns.registry, names)), result: (output) => Json.parse(JsonObject.parse(output)['result'] ?? null) };
}

/** A call core refused before it ran: which call, the tool the model called, what it was told, and its args as written. */
interface RefusedCall {
  readonly toolCallId: string;
  readonly tool: string;
  readonly error: string;
  readonly rawArgs?: string;
}

/** A tool's name, from the tool an event names (absent for a tool the request didn't have) or the name the model called. */
function toolNameOf(tool: { readonly name: string } | undefined, called: string): string {
  return tool?.name ?? called;
}

/** A string's JSON, or undefined when it holds none. */
function jsonOf(text: string | undefined): Json | undefined {
  if (text === undefined) return undefined;
  try {
    return Json.parse(JSON.parse(text));
  } catch {
    return undefined;
  }
}

/** Core's answer to a call naming a tool the request didn't have (`Tool not found: <name>`). */
const TOOL_NOT_FOUND = /^Tool not found: /;

/** Whether a refused call named a fn's tool the step didn't offer (not static `run`, whose fn is checked as it runs). */
function notOffered(call: RefusedCall, fns: ReadonlyMap<string, QualifiedName>): boolean {
  return call.tool !== 'run' && !fns.has(call.tool) && TOOL_NOT_FOUND.test(call.error);
}

/** What a call to a fn the step didn't offer is recorded as: plainly, that it wasn't one of the model's tools. */
export function notOfferedWords(fn: QualifiedName): string {
  return `${fn} wasn't in the model's tools this step, so it didn't run`;
}

/**
 * The fn a refused call was for, and its args as the model wrote them: a fn's own tool (by the prompt's tools, or its
 * name read back), or the fn a static `run` names. A call through core's dispatcher (`run_tool`) carries `{ tool, args }`.
 */
function refusedFn(call: RefusedCall, names: ModelFnNames, fns: ReadonlyMap<string, QualifiedName>): { fn?: QualifiedName; args: Json } {
  const written = jsonOf(call.rawArgs);
  const object = JsonObject.safeParse(written).data;
  const args = object !== undefined && object['tool'] === call.tool && 'args' in object ? object['args'] ?? {} : written ?? {};
  if (call.tool !== 'run') {
    const fn = fns.get(call.tool) ?? names.fn(call.tool);
    return { ...(fn === undefined ? {} : { fn }), args };
  }
  const run = JsonObject.safeParse(args).data;
  const named = typeof run?.['fn'] === 'string' ? names.fn(run['fn']) : undefined;
  return { ...(named === undefined ? {} : { fn: named }), args: run?.['args'] ?? {} };
}

/**
 * The repairs core made in a call it decoded (`toolArgRepairAttempt`: top-level fields sent as a string of their JSON),
 * as paths in the fn's args: a fn tool's field is that arg; static `run`'s `args` is the whole of the fn's args.
 */
function repairsOfFields(tool: string, fields: readonly string[]): ArgRepair[] {
  if (tool !== 'run') return fields.map((path) => ({ path, repair: 'json-string' }));
  return fields.includes('args') ? [{ path: '', repair: 'json-string' }] : [];
}

/**
 * The streamer the agent's prompt calls, with every finished tool call's names learned before it is yielded: core
 * decodes a call as soon as it has it, and a cut model name (`ModelFnNames`) reads back only once learned.
 */
function learning(streamer: Streamer<HubCallContext, HubCallMetadata>, names: ModelFnNames): Streamer<HubCallContext, HubCallMetadata> {
  return async function* learned(request, context, metadata, signal) {
    const inner = streamer(request, context, metadata, signal);
    let finished = false;
    try {
      for (let next = await inner.next(); ; next = await inner.next()) {
        if (next.done === true) {
          finished = true;
          return next.value;
        }
        const call = next.value.toolCall;
        if (call !== undefined) await names.learn([jsonOf(call.arguments)]);
        yield next.value;
      }
    } finally {
      // the prompt stopped reading early (an abort, a suspend): the provider's stream is closed too; its value is unused
      // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- a closed stream's return value is never read
      if (!finished) await inner.return(undefined as never);
    }
  };
}

/** Whether a call is held: it waits for earlier calls and has neither started nor been skipped. */
function isHeld(call: PendingCall): call is PendingCall & { held: HeldCall } {
  return call.held !== undefined && call.run === undefined && call.skipped !== true;
}

/** The runs of the calls these held calls wait for. */
function blockersOf(state: AgentState, held: ReadonlyArray<PendingCall & { held: HeldCall }>): RunId[] {
  const waitedFor = new Set(held.flatMap((call) => call.held.after));
  return state.pending.flatMap((call) => (call.run !== undefined && waitedFor.has(call.toolCallId) ? [call.run] : []));
}

/** What the model reads for a held call that never started: it waited for an earlier call working on the same things. */
export function heldReply(call: PendingCall & { held: HeldCall }, pending: readonly PendingCall[]): string {
  const earlier = [...new Set(call.held.after.flatMap((id) => pending.find((other) => other.toolCallId === id)?.fn ?? []))];
  return `Not run: it works on the same things as an earlier call (${earlier.join(', ')}), so it waited for that to finish, and it had not when `
    + 'this reply was written. Call it again once that call is done, if it is still needed.';
}

/** What follows a refused call's key (`toolCallKey`) on its run, with the refusal's number in the job. */
export const REFUSED_KEY = ':refused:';

/** The key of a tool call's run within its agent run. */
export function toolCallKey(iteration: number, toolCallId: string): string {
  return `${iteration}:${toolCallId}`;
}


function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms).unref());
}

/** The `<shown>` reference for a done `hub/resource_send` run, read from its args (none when they don't name a resource). */
function shownOf(args: Json): LlmMessage[] {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return [];
  const { uri, section } = args;
  return typeof uri === 'string' ? [shownMessage(uri, typeof section === 'string' ? section : undefined)] : [];
}

/** What `told` parts say to the model, in order, before the person's words. */
export function toldText(told: readonly ToldPart[]): string {
  return told.map((part) => part.text).join('\n\n');
}

/** A chat's reasoning controls as the agent prompt's config (`reason`); nothing when it sets none. */
function reasonConfig(reasoning: Session['reasoning']): { reason?: { effort?: 'none' | 'low' | 'medium' | 'high'; context?: 'all_turns' | 'current_turn' } } {
  const reason = reasonRequest(reasoning);
  return reason === undefined ? {} : { reason: { ...reason } };
}
