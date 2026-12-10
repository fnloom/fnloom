/**
 * The metrics module (hub-platform lane): the record of every model call of every modality, and fn metrics.
 *
 * - `ModelCallLog`: every call the hub makes to a model, for chat (the LLM gateway, with its `LlmInteraction`) and
 *   every other modality (`ModelGateway`: embeddings, images, transcription, speech), is one `ModelCall`: modality,
 *   provider, model, units, cost, queue wait, time to first byte, total time, bytes, attributed to its run (or, for
 *   the hub's own work, its purpose). Its ledger line points at it.
 * - `FnMetricsService`: when a run settles, its outcome (`done`, `invalid-input`, `failed`, `cancelled`), queue,
 *   approval and run times, cost, tokens, retries and model calls go into its fn's day (`FnMetricsDay`); rollups over
 *   days give percentiles from the histograms. `FnRecord.stats` is kept from the same numbers.
 */
import type { ContextAttribution, FnMetrics, ModelCallFailure, FnMetricsDay, FnMetricsQuery, Modality, ModelCall, ModelCallId, ModelCallQuery, ModelUnits, Page, Priority, QualifiedName, Run, RunId, SessionId, SystemName, TurnId, Usd } from '@fnloom/core';

/** Who and what a model call is for. */
export interface CallSiteInfo {
  readonly modality: Modality;
  readonly provider: string;
  readonly model: string;
  readonly run?: RunId;
  readonly turn?: TurnId;
  readonly session?: SessionId;
  readonly system?: SystemName;
  readonly fn?: QualifiedName;
  readonly purpose?: string;
  readonly priority?: Priority;
  /** The agent step it was made for (`ModelCall.iteration`). */
  readonly iteration?: number;
  /** What context work it was for (`core/context-costs.ts`). */
  readonly attribution?: ContextAttribution | undefined;
}

/** A model call in progress: finish it once, with what it used. */
export interface OpenModelCall {
  readonly id: ModelCallId;
  /** The provider started answering (its first byte or chunk), now or at `at`. Only the first call counts. */
  firstByte(at?: number): void;
  done(input: { units: ModelUnits; cost: Usd; sent: number; received: number; interaction?: ModelCall['interaction'] }): Promise<ModelCall>;
  /**
   * It failed or was stopped; a chat call still points at the interaction it saved. What it used and cost before it
   * ended (a stream cut off part way is billed for what it sent) and why, when known.
   */
  failed(error: string, aborted: boolean, interaction?: ModelCall['interaction'], spent?: FailedSpend): Promise<ModelCall>;
  /** It moved to another instance of a model pool (`models/pools.ts`): the record names that provider when it ends. */
  moved?(provider: string): void;
}

/** What a failed or stopped call used and cost before it ended, and why it ended. */
export interface FailedSpend {
  readonly units?: ModelUnits | undefined;
  readonly cost?: Usd | undefined;
  readonly failure?: ModelCallFailure | undefined;
}

/** The record of every model call. */
export interface ModelCallLog {
  /** Open a record when a call starts (after its queue wait, which is measured from `queuedAt`). */
  begin(site: CallSiteInfo, queuedAt: number): Promise<OpenModelCall>;
  get(id: ModelCallId): Promise<ModelCall | undefined>;
  /** Say why a closed call failed, once the provider's error arrives after its stream ended (aeye tells it last). */
  amend?(id: ModelCallId, why: { error: string; failure: ModelCallFailure }): Promise<void>;
  list(query: ModelCallQuery): Promise<Page<ModelCall>>;
}

/** Fn metrics. */
export interface FnMetricsService {
  /** Fold a settled run into its fn's day (idempotent by run id). */
  settled(run: Run): Promise<void>;
  metrics(query: FnMetricsQuery): Promise<FnMetrics[]>;
  days(fn: QualifiedName, days: number): Promise<FnMetricsDay[]>;
}

/** The metrics module's services (`HubServices.metrics`). */
export interface MetricsServices {
  readonly calls: ModelCallLog;
  readonly fns: FnMetricsService;
}
