/**
 * The seams inside the execution module and what it needs from the rest of the hub. Each concrete piece (executors,
 * the LLM engine, the agent's conversation) is an interface here with classes beside it, so tests swap any of them.
 */
import type { DecisionResponse } from '@aeye/ai';
import type { Streamer } from '@aeye/core';
import type { Logger } from '@ayepi/log';
import type {
  ActorId, FnError, FnRecord, IdRandom, InvalidInput, Json, LlmMessage, OutcomeWire, Run, RunId, RunInfo, RunRequest, RunSettled, UndoOutcome, Usd, UserInfo,
  ModelInfo, HubModelInfo, RunControlAction, Approver, ApprovalPreview, ProposalAsk,
} from '@fnloom/core';
import type { HubSettings } from '../boot/env.ts';
import type { EventBus } from '../bus.ts';
import type { Catalog } from '../catalog/index.ts';
import type { ApproverDirectory, SessionService, TurnService } from '../chat/index.ts';
import type { ConfigService, InstanceRouter, LinkService } from '../link/index.ts';
import type { HubStore } from '../store/index.ts';
import type { AccessService } from '../access/index.ts';
import type { ConnectionService } from '../connections/index.ts';
import type { ExecutionEnv } from './env.ts';
import type { FnMetricsService, ModelCallLog } from '../metrics/index.ts';
import type { ModelRoles } from '../models/index.ts';
import type { DecideCall, EmbedCall, Heard, HeardPart, ImageCall, ImageCost, ListenCall, MadeImage, SpeechCall, Spoken, TranscribeCall } from './media.ts';
import type { HubCallContext, HubCallMetadata } from './scope.ts';
import type { VaultService } from '../vault/index.ts';

/** The settings execution reads: the shared queue slice, the default model, and its own. */
export interface ExecutionSettings {
  readonly queue: HubSettings['queueEnv'];
  readonly model: Pick<HubSettings['modelEnv'], 'FNLOOM_DEFAULT_MODEL' | 'FNLOOM_TRANSCRIBE_MODEL'>;
  readonly execution: ExecutionEnv;
}

/** What every execution class can use. */
export interface ExecutionBase {
  readonly settings: ExecutionSettings;
  readonly log: Logger;
  readonly clock: () => number;
  /** The random part of new ids (tests pass a counter). */
  readonly random?: IdRandom | undefined;
  readonly store: HubStore;
  readonly bus: EventBus;
  /**
   * Which hub runs what, when several run on the same data (`updates/ownership.ts`): runs are stamped with this hub's
   * boot, and restart recovery only takes runs that are this hub's or whose hub is gone. Absent (tests): one hub.
   */
  readonly host?: RunHosts | undefined;
}

/** Taking work: a hub asked to hold leases no new runs or model calls (other hubs on the same queue take them). */
export interface Intake {
  hold(): void;
  resume(): void;
  held(): boolean;
  /**
   * Take work as the active hub: resume, and run restart recovery if it hasn't run (a standby hub started beside
   * another; the launcher activates it once the other has drained or stopped).
   */
  activate(): Promise<void>;
}

/**
 * Moving work between hubs on the same data during an update (`updates/drain.ts`): the old hub hands each agent run it
 * waits on to the new hub at its step boundary; the new hub waits on what it is handed, and takes over the runs of a
 * hub that went away as soon as it is gone.
 */
export interface ExecutionHandover {
  /** Agent runs this hub waits on for their fn calls now. */
  awaitingHere(): readonly RunId[];
  /** Hand one to the hub with boot `to`; false when this hub isn't waiting on it. */
  handOver(run: RunId, to: string): Promise<boolean>;
  /** Wait on a run handed to this hub. */
  adopt(run: RunId): Promise<boolean>;
  /** Take over the runs of hubs that are gone, and wait on this hub's own that nothing here waits on. */
  takeOver(): Promise<void>;
}

/** Run ownership as execution uses it. */
export interface RunHosts {
  /** This hub process's boot id, stamped on the runs it makes and runs. */
  readonly boot: string;
  /** Whether this hub may recover a run: its own, one from before hosts, or one whose hub is gone; one hub wins each. */
  claim(run: { readonly id: string; readonly host?: string | undefined }): Promise<boolean>;
  /** Whether the run's hub is this one or gone (without taking it). */
  mine(run: { readonly id: string; readonly host?: string | undefined }): Promise<boolean>;
  /** Take a queued run to run it, so two hubs that both dequeued it never both run it; false: another hub just did. */
  take(run: string): Promise<boolean>;
  /** Let go of `take` once the run's new status is stored. */
  taken(run: string): Promise<void>;
}

/** What execution needs from the other modules, by the interface that provides it. */
export interface ExecutionDeps extends ExecutionBase {
  readonly catalog: Catalog;
  readonly link: Pick<LinkService, 'connection'>;
  /** Which instance of a fleet a system's run goes to, picked once as it is made. */
  readonly instances: Pick<InstanceRouter, 'route'>;
  readonly config: Pick<ConfigService, 'current'>;
  /** Whether a person is active in a session (the global tool timeout only unblocks the agent then). */
  readonly presence: Pick<SessionService, 'active'>;
  /** Where an agent's answer streams, and where a turn is settled. */
  readonly turns: Pick<TurnService, 'begin' | 'stream' | 'finish' | 'settle' | 'track' | 'followUp' | 'suggested'> & Partial<Pick<TurnService, 'prep'>>;
  readonly approvers: ApproverDirectory;
  /** Every model call's record (the metrics module). */
  readonly calls: ModelCallLog;
  /** Fn metrics, fed each settled run. */
  readonly metrics: Pick<FnMetricsService, 'settled'>;
  /** The model roles, for the `chat` role's model when an agent names none. */
  readonly roles: Pick<ModelRoles, 'resolve'>;
  /** What the person a run is for may see and use (a fn they can't is refused as missing). */
  readonly access: Pick<AccessService, 'scope'>;
  /** The credentials a per-person fn's run acts with. */
  readonly connections: Pick<ConnectionService, 'forRun' | 'unconnected'>;
  /**
   * The vault: its guard masks every secret value in a run's args, progress, outcome and model calls; a call naming a
   * placeholder its person may not use, or a fn whose needs have no value for them, is refused. Absent in tests that
   * don't need it.
   */
  readonly vault?: Pick<VaultService, 'guard' | 'unavailable' | 'callProblem'> | undefined;
}

/** One run to execute: the stored run, its fn and the request its executor gets. */
export interface ExecutionJob {
  readonly run: Run;
  readonly fn: FnRecord;
  readonly request: RunRequest;
}

/** A finished run to undo, with the who-and-when it ran with and the undo payload it registered. */
export interface UndoJob {
  readonly run: Run;
  readonly fn: FnRecord;
  readonly info: RunInfo;
  readonly payload: Json;
}

/** Answer of a cancel or pause request. */
export interface ControlAnswer {
  accepted: boolean;
  reason?: string;
}

/**
 * Runs runs of one kind of target: a connected system, the hub's own native fns, or agents. `detached` means the
 * executor settles the run itself later (through `RunSettler`), as the agent loop does across many queued jobs.
 */
export interface RunExecutor {
  execute(job: ExecutionJob, signal: AbortSignal): Promise<OutcomeWire | 'detached'>;
  control(run: Run, action: RunControlAction): Promise<ControlAnswer>;
  /**
   * The hub stopped a run whose deadline passed: end the work it is doing (tell its system, stop its iteration and
   * tool calls). The run service settles the run as failed with `error` itself, so this never settles it.
   */
  stop(run: Run, error: FnError): Promise<void>;
  undo(job: UndoJob): Promise<UndoOutcome>;
  /**
   * What is wrong with a run's args beyond their gin type, before the policies decide it (the hub's fns that hold a
   * value of a type another arg names): the run then settles `invalid-input` and nobody is asked.
   */
  check?(run: Pick<Run, 'id' | 'fn' | 'args'>, actor: ActorId): Promise<InvalidInput | undefined>;
  /**
   * Why the executor won't take a run at all for this person (a hub fn an extension adds whose capability is off, or an
   * admin's fn asked for by someone else), before the policies decide it: the run then fails with this error and
   * nobody is asked. Undefined to go on.
   */
  refusal?(run: Pick<Run, 'fn' | 'args'>, user: UserInfo): Promise<FnError | undefined>;
  /**
   * Who a run of a fn whose asking depends on its args should ask when no policy says otherwise (`hub/llm_save`: a
   * private save asks no one, sharing asks the person, sharing with everyone an admin): `allow`, an approver, or
   * undefined to leave it to the policies' fallback.
   */
  asks?(run: Pick<Run, 'fn' | 'args'>): Approver | 'allow' | undefined;
  /**
   * What a run of a fn that always asks with a preview (`FnDecl.approval.preview`) would do, for its card, worked out by
   * the executor itself (a hub fn's, `HubFns.registerPreview`), with any choice the card offers (`ask`); a refusal
   * settles the run with it. Undefined when the executor has none for the fn (a system's fn asks its system).
   */
  approvalPreview?(run: Run, user: UserInfo): Promise<HubPreview | undefined>;
}

/** A preview an executor worked out for a run's approval card, or why the run can't go ahead. */
export type HubPreview = { readonly preview: ApprovalPreview; readonly ask?: ProposalAsk } | { readonly refused: OutcomeWire };

/** Settling a run from outside the run worker (the agent loop). */
export interface RunSettler {
  settle(run: RunId, outcome: OutcomeWire): Promise<void>;
}

/** Hearing when runs settle. */
export interface RunEvents {
  /** Called once per run, when it settles. Returns the unsubscribe. */
  onSettled(listener: (run: Run, settled: RunSettled) => void): () => void;
}

/** Adding model spend to the run that made it (and its ancestors' totals), and the tokens its model calls used. */
export interface RunCosts {
  addCost(run: RunId, cost: Usd): Promise<void>;
  addTokens(run: RunId, tokens: number): Promise<void>;
}

/**
 * The model calls the hub makes, every modality on the hub AI (budgets, rate limits and records on it): chat as an
 * aeye streamer, and embeddings, images, transcription and speech as calls. `ctx.call` is the run scope that pays
 * (absent for the hub's own work, named by `ctx.purpose`); `ctx.receipts` hears each call's record and cost.
 */
export interface LlmEngine {
  readonly streamer: Streamer<HubCallContext, HubCallMetadata>;
  embed(input: EmbedCall, ctx: HubCallContext, signal?: AbortSignal): Promise<number[][]>;
  image(input: ImageCall, ctx: HubCallContext, signal?: AbortSignal): Promise<MadeImage[]>;
  /** aeye's priced estimate of an image call, on the model and provider it would pick; nothing is sent (`AeyeLlm.estimateImage`). */
  estimateImage(input: ImageCall, ctx: HubCallContext, signal?: AbortSignal): Promise<ImageCost>;
  transcribe(input: TranscribeCall, ctx: HubCallContext, signal?: AbortSignal): Promise<Heard>;
  /** Speech heard while it is recorded (dictation): the text as it is heard, then the whole text; one model call. */
  listen(input: ListenCall, ctx: HubCallContext, signal?: AbortSignal): AsyncIterable<HeardPart>;
  speech(input: SpeechCall, ctx: HubCallContext, signal?: AbortSignal): Promise<Spoken>;
  decide(input: DecideCall, ctx: HubCallContext, signal?: AbortSignal): Promise<DecisionResponse>;
  models(): EngineModel[];
  /** Whether a provider (its aeye key) is set up on the engine now, so a call pinned to it can run; absent: assumed. */
  serves?(provider: string): boolean;
}

/**
 * The conversation an agent run continues. A session's agent continues the session's transcript (chat appends each
 * user message to it before the agent runs); any other agent keeps its own on the run.
 */
export interface Conversation {
  messages(): Promise<LlmMessage[]>;
  /** Append messages; returns the index of the first one. */
  append(messages: readonly LlmMessage[]): Promise<number>;
  /** Put tool replies right after the assistant message at `anchor` (before any user message that came in since). */
  answer(anchor: number, replies: readonly LlmMessage[]): Promise<void>;
}

/**
 * A model as the hub's engine knows it: `ModelInfo` plus aeye's tier and output cap when the engine has them, so the
 * hub link's `models` can give systems' aeye what its selection needs (`HubModelInfo`).
 */
export type EngineModel = ModelInfo & Partial<Pick<HubModelInfo, 'tier' | 'maxOutputTokens'>>;
