/** Runs, turns, LLM interactions, session state, deliveries and handler calls: the record of everything that happened. */
import { z } from 'zod';
import { GinTypeDef } from '../gin.ts';
import { LlmChunk, LlmRequest, LlmUsage } from '../llm.ts';
import {
  ActorId, ApprovalId, ConnectionId, DeliveryId, FnKindName, HandlerCallId, InstanceName, Json, LlmInteractionId, MessageId, ModelCallId, Priority, QualifiedName, RunId, SessionId, SystemName, Timestamp, TurnId, Usd,
} from '../primitives.ts';
import { AllowedOperations, ArgRepair, ClientInfo, FnError, OutcomeWire, ProgressWire, RunStatus, TimeInfo, UserInfo } from '../run.ts';
import { RunText } from '../status.ts';
import { GraphSelection, SelectionReport } from '../modes.ts';
import { ResolvedLimits } from './spend.ts';
import { AnnouncedSystems } from './announced.ts';
import { CitationsTold, InstructionsTold } from './citations.ts';
import { KeptVariant, TurnCompare } from './compare.ts';
import { SessionCompacted } from './compaction.ts';
import { ModelCallFailure } from '../model-failure.ts';
import { RunToolCost } from '../tool-costs.ts';
import { EventCause } from '../events.ts';

/** A session state change a run made, with the value before, so undoing the turn can put it back. */
export const StateChange = z.object({ field: z.string(), type: z.string(), before: Json.optional(), after: Json.optional() });
export type StateChange = z.infer<typeof StateChange>;

/** One call of a fn: args, outcome, timing, cost, and its place in the tree. */
export const Run = z.object({
  id: RunId,
  fn: QualifiedName,
  fnVersion: z.string(),
  kind: FnKindName,
  /** The system that ran it. */
  system: SystemName,
  /**
   * The instance of the system it runs on, chosen once when it is made (`laptop` in a fleet of fs instances). Absent
   * for the hub's own runs and for rows made before fleets.
   */
  instance: InstanceName.optional(),
  parent: RunId.optional(),
  root: RunId,
  turn: TurnId,
  session: SessionId.optional(),
  key: z.string(),
  actor: ActorId,
  caller: ActorId,
  /**
   * The outside client it was called through, by the label of its credential: a hub MCP's session token (a Claude
   * session's) or one of its session secrets (`laptop`). Absent for the MCP's main secret and for every other run.
   */
  via: z.string().optional(),
  /** A per-person fn's connection, chosen when the run started (its 'ask first' decided the approval): the run acts as it. */
  connection: ConnectionId.optional(),
  /** The LLM call whose tool call made this run. */
  llmCall: LlmInteractionId.optional(),
  toolCallId: z.string().optional(),
  args: Json,
  /**
   * The person who approved it changed its args first (`Approval.edited`): who, when, on which approval, and the args
   * as the caller sent them (`args` holds what ran). The caller (the model) is told what changed with the result.
   */
  edited: z.object({ by: ActorId, at: Timestamp, approval: ApprovalId, before: Json }).optional(),
  /** What the hub read other than as sent so the args fit (a list sent as a string holding its JSON); absent when nothing. */
  repairs: z.array(ArgRepair).optional(),
  /**
   * The vault entries whose secret values the guard masked in this run's outcome (an API that echoed its key, a
   * program that returned what it read): a warning on the run, and the value only ever kept as its placeholder.
   */
  vaultMasked: z.array(z.string()).optional(),
  /** An admin's test call of an installed system or an item waiting for review; the calls it makes are tests too. */
  test: z.boolean().optional(),
  status: RunStatus,
  /**
   * The boot id of the hub process running it (or that last did), when several hubs run on the same data (an update
   * starting the new version beside the old, replicas): restart recovery only takes runs whose hub is gone. Absent on
   * runs from before hosts.
   */
  host: z.string().optional(),
  /**
   * It was made while its system wasn't connected (the hub restarting, the system coming back): it waits queued, and its
   * approval is asked only once the system connects (`FNLOOM_RUN_SYSTEM_WAIT`). False once it went ahead.
   */
  awaitingSystem: z.boolean().optional(),
  /** What it says it is doing, resolved from its fn's status templates when it last changed phase. */
  text: RunText.optional(),
  outcome: OutcomeWire.optional(),
  progress: ProgressWire.optional(),
  allowed: AllowedOperations,
  /** Spent by this run itself. */
  cost: Usd,
  /** Spent by it and everything under it. */
  totalCost: Usd,
  /**
   * A fn run's own share of the model calls around it (`tool-costs.ts`): its args, and its result while the model
   * carried it. Only the model calls carry a cost of their own; this says what the fn cost through them.
   */
  toolCost: RunToolCost.optional(),
  priority: Priority,
  background: z.boolean(),
  attempt: z.number().int().min(1),
  errors: z.array(z.object({ attempt: z.number().int(), error: FnError, cost: Usd, at: Timestamp })),
  undo: Json.optional(),
  resume: Json.optional(),
  stateChanges: z.array(StateChange),
  /** Model tokens it and its model calls used (for metrics). */
  tokens: z.number().int().min(0).optional(),
  createdAt: Timestamp,
  /** When a person approved it, so the approval wait is told apart from the queue wait. */
  approvedAt: Timestamp.optional(),
  /**
   * How long it waited for a person, in ms: for its approval, and for the questions it asked while it ran (fs's "run
   * this command?"). Shown apart from the time it worked.
   */
  waited: z.number().int().min(0).optional(),
  startedAt: Timestamp.optional(),
  endedAt: Timestamp.optional(),
  /**
   * Its saved result was changed after it finished (`RunService.updateResult`): how many times, when last, and by whom.
   * Only the system that owns the run's fn changes it (the hub for its own fns), with a value its result type accepts.
   */
  resultRevision: z.number().int().min(1).optional(),
  resultUpdatedAt: Timestamp.optional(),
  resultUpdatedBy: ActorId.optional(),
  /**
   * A person stopped or paused it by hand (the run's own controls, the chat's Stop): who, when, and which. Cleared
   * when it is resumed. Absent when it ended any other way (it finished, its caller or a limit stopped it).
   */
  stopped: z.object({ by: ActorId, at: Timestamp, action: z.enum(['cancel', 'pause']) }).optional(),
});
export type Run = z.infer<typeof Run>;

/**
 * What the signed-in person may do to one run now (`runControls`): stop it (cancel), pause it or resume it. Only the
 * run's own person or an admin may (`may`); each verb also needs the run to allow it (its fn's operations, narrowed
 * while it runs) and to be in a state it applies to. `children` counts what stopping it also stops: its calls still
 * going, everything under it, `subagents` of them subagents (each a `hub/subagent` call with its own chat).
 */
export const RunControls = z.object({
  run: RunId,
  status: RunStatus,
  may: z.boolean(),
  cancel: z.boolean(),
  pause: z.boolean(),
  resume: z.boolean(),
  children: z.object({ runs: z.number().int().min(0), subagents: z.number().int().min(0) }),
  /** Why the person can't act on it, when they can't (not theirs, already finished). */
  reason: z.string().optional(),
  /** Who stopped or paused it, when a person did (`Run.stopped`). */
  stopped: Run.shape.stopped,
});
export type RunControls = z.infer<typeof RunControls>;

/** What a stop, pause or resume from a run's own controls did: accepted or why not, how many calls under it stopped too, and the controls now. */
export const RunControlAnswer = z.object({
  accepted: z.boolean(),
  reason: z.string().optional(),
  /** The calls under it a stop also stopped (0 for a pause or resume). */
  stoppedChildren: z.number().int().min(0),
  controls: RunControls,
});
export type RunControlAnswer = z.infer<typeof RunControlAnswer>;

/** The parts of a run the chat shows in lists and trees. */
export const RunSummary = Run.pick({ id: true, fn: true, status: true, cost: true, totalCost: true, toolCost: true, startedAt: true, endedAt: true, waited: true });
export type RunSummary = z.infer<typeof RunSummary>;

/** One field of a system's session state, identified by its name and type together. */
export const StateField = z.object({
  session: SessionId,
  system: SystemName,
  name: z.string(),
  /** Hash of the field's gin type. */
  type: z.string(),
  def: GinTypeDef,
  value: Json,
  /** Bumped on every write. */
  version: z.number().int().min(1),
  updatedBy: z.union([z.object({ run: RunId }), z.object({ delivery: DeliveryId })]),
  updatedAt: Timestamp,
});
export type StateField = z.infer<typeof StateField>;

/**
 * A state field as the chat sees it: its name and type hash (two fields are the same only when both match) and its
 * value, absent when the field is empty or was just cleared.
 */
export const StateFieldValue = StateField.pick({ name: true, type: true }).extend({ value: Json.optional() });
export type StateFieldValue = z.infer<typeof StateFieldValue>;

/** Where a delivery is. */
export const DeliveryStatus = z.enum(['queued', 'delivered', 'done', 'failed', 'expired']);
export type DeliveryStatus = z.infer<typeof DeliveryStatus>;

/** A message from the browser to a system (an action, or a form submission), stored before it is delivered. */
export const DeliveryRecord = z.object({
  id: DeliveryId,
  system: SystemName,
  kind: z.union([z.object({ action: z.string(), input: Json }), z.object({ form: RunId, value: Json })]),
  session: SessionId,
  actor: ActorId,
  /** The run whose renderer sent it. */
  run: RunId.optional(),
  status: DeliveryStatus,
  result: Json.optional(),
  error: FnError.optional(),
  attempts: z.number().int().min(0),
  createdAt: Timestamp,
  deliveredAt: Timestamp.optional(),
  doneAt: Timestamp.optional(),
  expiresAt: Timestamp.optional(),
});
export type DeliveryRecord = z.infer<typeof DeliveryRecord>;

/** What the browser hears about a delivery. */
export const DeliveryView = DeliveryRecord.pick({ id: true, status: true, result: true, error: true });
export type DeliveryView = z.infer<typeof DeliveryView>;

/** A handler call relayed between a run and its caller. */
export const HandlerCall = z.object({
  id: HandlerCallId,
  run: RunId,
  handler: z.string(),
  args: Json,
  /** The handler's declared shapes, so a person can be shown a form. */
  decl: z.object({ description: z.string(), args: GinTypeDef, returns: GinTypeDef }),
  /** Who answers: a person (a form in the chat), or the caller's system. */
  answerer: z.union([z.object({ user: ActorId }), z.object({ system: SystemName, run: RunId })]),
  status: z.enum(['pending', 'answered', 'failed']),
  result: Json.optional(),
  createdAt: Timestamp,
});
export type HandlerCall = z.infer<typeof HandlerCall>;

/** How a turn stands. */
export const TurnStatus = z.enum(['running', 'done', 'failed', 'cancelled', 'paused', 'undone']);
export type TurnStatus = z.infer<typeof TurnStatus>;

/**
 * What a turn found on its session before it changed anything, so undoing it puts the session back: how long the
 * transcript was, and the fns, context and graph selection the agent had loaded.
 */
export const TurnStart = z.object({
  /** The transcript's length before the turn's first message went in. */
  transcript: z.number().int().min(0),
  tools: z.array(QualifiedName),
  context: z.array(QualifiedName),
  selection: GraphSelection.optional(),
  /** What the chat had been suggested (`Session.suggested`), so an undone turn's suggestions can be made again. */
  suggested: z.array(QualifiedName).optional(),
  /** What the model had been told about the systems (`Session.announcedSystems`), so an undone turn's changes are told again. */
  announcedSystems: AnnouncedSystems.optional(),
  /** What the model had been told about citations (`Session.citationsTold`), so an undone turn's change is told again. */
  citationsTold: CitationsTold.optional(),
  /** What the model had been told of the chat's instructions (`Session.instructionsTold`), so an undone turn's are told again. */
  instructionsTold: InstructionsTold.optional(),
  /** The compaction in force when the turn started, so undoing it puts that back (and undoes any made since). */
  compacted: SessionCompacted.optional(),
});
export type TurnStart = z.infer<typeof TurnStart>;

/** One user message (or `!` invocation) and everything it caused. Undo, budgets and the tree view work on turns. */
export const Turn = z.object({
  id: TurnId,
  session: SessionId.optional(),
  message: MessageId.optional(),
  actor: ActorId,
  user: UserInfo,
  time: TimeInfo,
  client: ClientInfo.optional(),
  root: RunId.optional(),
  status: TurnStatus,
  limits: ResolvedLimits,
  cost: Usd,
  /** Stop after this many failures, or keep feeding errors to the agent. */
  errors: z.union([z.object({ max: z.number().int().min(1) }), z.literal('feed-back')]),
  /** The session as the turn found it (a session turn; absent on turns from before it was kept). */
  start: TurnStart.optional(),
  /** A/B compare: the variants answering this turn's message, each in a fork of the session, and which was chosen. */
  compare: TurnCompare.optional(),
  /** A subagent's turn (`hub/subagent`): the turn of the run that started it, which its spend adds to as well. */
  parentTurn: TurnId.optional(),
  /**
   * A branch's copy of a turn ("Branch from here", `Session.branchOf`): the turn it copies, whose runs, calls and tree
   * are this one's to show. Its own cost is 0 (the spend stays with the original); undoing it takes it out of the branch's
   * conversation and undoes none of the original's runs.
   */
  copyOf: TurnId.optional(),
  /** The event a hook's run reacts to (`startRun` with a cause): every event its runs cause is stamped from it. */
  cause: EventCause.optional(),
  createdAt: Timestamp,
  /** When a person last continued the turn after it stopped: its time budget counts from here. */
  continuedAt: Timestamp.optional(),
  /**
   * How long its calls (or a subagent's below it) waited for a person, in ms: its time budget pauses while one waits,
   * so this is added to its deadline, and the totals show it apart from the time it worked.
   */
  waited: z.number().int().min(0).optional(),
  /**
   * A held turn (its message's `hold`): the runs it waits on before any agent is woken. Running, with no root, until
   * they have all ended (or the person sends it now), when this is cleared and the agents start; cancelled if called off.
   */
  waitingFor: z.array(RunId).optional(),
  /** A run reported back (`<background-result>`) while the turn was held: if the hold is called off, the agent follows up. */
  owed: z.literal(true).optional(),
  endedAt: Timestamp.optional(),
});
export type Turn = z.infer<typeof Turn>;

/** Where an LLM interaction is. */
export const LlmStatus = z.enum(['queued', 'streaming', 'done', 'failed', 'aborted']);
export type LlmStatus = z.infer<typeof LlmStatus>;

/** The response of an LLM call, as saved. */
export const LlmResponse = z.object({
  content: z.string(),
  reasoning: z.string().optional(),
  toolCalls: z.array(LlmChunk.shape.toolCall.unwrap()).optional(),
  finishReason: LlmChunk.shape.finishReason.unwrap(),
  refusal: z.string().optional(),
});
export type LlmResponse = z.infer<typeof LlmResponse>;

/**
 * One step of what the hub did to make a model call's request (a `TimelineStep`): its name, when it started (ms after
 * the preparing began), how long it took, and the steps it waited on.
 */
export const PrepStep = z.object({
  name: z.string(),
  start: z.number().min(0),
  ms: z.number().min(0),
  after: z.array(z.string()).optional(),
  failed: z.literal(true).optional(),
});
export type PrepStep = z.infer<typeof PrepStep>;

/** Every LLM call, saved whole. */
export const LlmInteraction = z.object({
  id: LlmInteractionId,
  turn: TurnId,
  run: RunId,
  session: SessionId.optional(),
  /** Set when it came from a system through `ctx.llm`. */
  system: SystemName.optional(),
  iteration: z.number().int().min(0),
  provider: z.string(),
  model: z.string(),
  /** The model a router (`routesItself`: `openrouter/auto`) picked to answer, when the provider said. */
  routedTo: z.string().optional(),
  request: LlmRequest,
  response: LlmResponse.optional(),
  usage: LlmUsage.optional(),
  cost: Usd,
  status: LlmStatus,
  error: z.string().optional(),
  /** Why it failed or was stopped, in the hub's terms (`model-failure.ts`). */
  failure: ModelCallFailure.optional(),
  priority: Priority,
  /** What the contextor put in this prompt, and how its tokens were spent. */
  selection: SelectionReport.optional(),
  /**
   * How its request was made, step by step (an agent step's first call): for a turn's first step, from the person's
   * send (their message stored, the agent woken) to the request going out; for a later step, from the step's start.
   */
  prep: z.array(PrepStep).optional(),
  /** Its `ModelCall` (the record every model call has, of every modality). */
  modelCall: ModelCallId.optional(),
  queuedAt: Timestamp,
  startedAt: Timestamp.optional(),
  firstTokenAt: Timestamp.optional(),
  endedAt: Timestamp.optional(),
  /**
   * When retention removed its request and response (`FNLOOM_MODEL_CALLS_KEEP` days after the call): `request` is left
   * with no messages and `response` absent; its usage, cost, timing, model and context choice stay.
   */
  prunedAt: Timestamp.optional(),
});
export type LlmInteraction = z.infer<typeof LlmInteraction>;

/** One try of a tree's model call: a call that failed or was stopped before the step's last try. */
export const TreeLlmAttempt = LlmInteraction.pick({ id: true, model: true, routedTo: true, cost: true, status: true, error: true, failure: true });
export type TreeLlmAttempt = z.infer<typeof TreeLlmAttempt>;

/**
 * A model call in a turn's tree: one agent step, its last try (`id`, `status`, `error`) with the tries before it
 * (`attempts`, oldest first: a rate limit waited out, a dropped stream, a refused schema). `cost` is every try's
 * together, what was billed.
 */
export const TreeLlmCall = LlmInteraction.pick({ id: true, model: true, routedTo: true, cost: true, status: true, error: true, failure: true, iteration: true }).partial({ iteration: true }).extend({
  attempts: z.array(TreeLlmAttempt).optional(),
});
export type TreeLlmCall = z.infer<typeof TreeLlmCall>;

/** A node of a turn's fn tree. */
export interface TreeNode {
  run: RunSummary;
  llmCalls: TreeLlmCall[];
  children: TreeNode[];
}
export const TreeNode: z.ZodType<TreeNode> = z.lazy(() =>
  z.object({
    run: RunSummary,
    llmCalls: z.array(TreeLlmCall),
    children: z.array(TreeNode),
  }),
);

/** What undoing a turn did. */
export const UndoReport = z.object({
  turn: TurnId,
  undone: z.array(z.object({ run: RunId, fn: QualifiedName, summary: z.string() })),
  failed: z.array(z.object({ run: RunId, fn: QualifiedName, error: FnError })),
  notUndoable: z.array(z.object({ run: RunId, fn: QualifiedName })),
  /** An A/B compared turn: what its variants did that stays done, by variant (only variants that changed something). */
  kept: z.array(KeptVariant).optional(),
  /** How the session was put back to before the turn (a session turn that kept its start). */
  session: z.object({
    /** Messages of the turn taken out of the transcript the agent continues. */
    messages: z.number().int().min(0),
    /** Fns and context the turn loaded, unloaded again. */
    unloaded: z.array(QualifiedName),
    /** Fns and context the turn dropped, loaded again. */
    reloaded: z.array(QualifiedName),
    /** Compactions of the chat made since the turn started, undone with it (the one in force then is back). */
    compactions: z.number().int().min(0).optional(),
  }).optional(),
});
export type UndoReport = z.infer<typeof UndoReport>;

/** One iteration of an agent run, waiting for the LLM worker. */
export const LlmJob = z.object({ run: RunId, turn: TurnId, session: SessionId.optional(), iteration: z.number().int().min(0), priority: Priority });
export type LlmJob = z.infer<typeof LlmJob>;

/** A run waiting for the run worker. */
export const RunJob = z.object({ run: RunId, priority: Priority });
export type RunJob = z.infer<typeof RunJob>;
