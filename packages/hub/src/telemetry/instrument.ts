/**
 * Feeding the hub's metrics (`HUB_METRICS`) from what happens: runs and model calls from the bus; queue depth, dead
 * letters, event-loop delay, durable consumers' lag, browsers connected and the database's size read when the metrics
 * are read; systems connected from their status events; HTTP from the front's `observe`; scheduled jobs and events from
 * the scheduler and the events service (`observeJob`, `observeEvent`).
 */
import { isSettled, type EventConsumerRecord, type EventDropReason, type RunId } from '@fnloom/core';
import type { EventBus } from '../bus.ts';
import type { HubQueue } from '../store/index.ts';
import { routeClass, type Telemetry } from './index.ts';

/** The event loop's delay over a window, in milliseconds (`LoopWatch.view().minute`). */
export interface LoopDelay {
  readonly p50: number;
  readonly p99: number;
  readonly max: number;
}

/** What the instrumentation reads. */
export interface InstrumentDeps {
  readonly bus: Pick<EventBus, 'subscribe'>;
  /** The job queue the hub's runs and model calls wait in. */
  readonly queue: () => Pick<HubQueue, 'size' | 'dead' | 'deadCount'>;
  readonly clock: () => number;
  readonly version: string;
  /**
   * The hub's own fns (`hub/<name>`, from its contract). Any other `hub/` fn is one a person saved (an llm fn), so its
   * runs share the one label `fn="llm:saved"`: labels stay bounded.
   */
  readonly hubFns: ReadonlySet<string>;
  /** The event loop's delay over the last minute (the workers module's `LoopWatch`); absent: not measured. */
  readonly loop?: () => LoopDelay | undefined;
  /** The durable event consumers' rows (`eventConsumers`); absent: none read. */
  readonly consumers?: () => Promise<readonly Pick<EventConsumerRecord, 'kind' | 'status' | 'lag'>[]>;
  /** The database's size in bytes (`HubStore.size`); absent or undefined: not known. */
  readonly dbBytes?: () => Promise<number | undefined>;
}

/** The `fn` label every saved llm fn's runs share. */
export const SAVED_FN_LABEL = 'llm:saved';

/** A run's `fn` label: the fn, unless a person authored it (a saved llm fn on the hub). */
export function fnLabel(fn: string, hubFns: ReadonlySet<string>): string {
  return fn.startsWith('hub/') && !hubFns.has(fn) ? SAVED_FN_LABEL : fn;
}

/** The most dead letters counted when the queue can't count them itself. */
const DEAD_COUNTED = 1000;

/**
 * How long a run's start is remembered without it settling here: a run handed to another hub (a rolling update, a
 * cluster) settles on that hub's bus, and a run lost in a crash never settles, so their entries go after this.
 */
export const STARTED_KEPT = 24 * 3_600_000;

/** The most run starts remembered at once; the oldest go first past it. */
export const STARTED_MAX = 50_000;

/** Start recording; returns the stop. */
export function instrumentHub(telemetry: Telemetry, deps: InstrumentDeps): () => void {
  const { metrics, registry } = telemetry;
  metrics.info.set({ version: deps.version }, 1);
  /** Each running run's start; a Map keeps insertion order, so the oldest come first. */
  const started = new Map<RunId, number>();
  const connected = new Set<string>();
  /**
   * Forget starts older than `STARTED_KEPT`, and past `STARTED_MAX` the oldest. Called on each new start and each
   * scrape; it stops at the first young entry, so a call costs about one entry per start it forgets.
   */
  const prune = (): void => {
    const before = deps.clock() - STARTED_KEPT;
    for (const [run, at] of started) {
      if (at >= before && started.size <= STARTED_MAX) break;
      started.delete(run);
    }
  };
  /** Consumer kinds seen, so a kind whose consumers all went reads 0 rather than its last value. */
  const kinds = new Set<string>();
  registry.collect(async () => {
    const queue = deps.queue();
    metrics.queueDepth.set({ queue: 'work' }, await queue.size());
    metrics.queueDead.set({ queue: 'work' }, queue.deadCount === undefined ? (await queue.dead(DEAD_COUNTED)).length : await queue.deadCount());
    metrics.systemsConnected.set({}, connected.size);
    prune();
  });
  if (deps.loop !== undefined) {
    const loop = deps.loop;
    registry.collect(() => {
      const delay = loop();
      if (delay === undefined) return;
      metrics.loopDelay.set({ quantile: '0.5' }, delay.p50 / 1000);
      metrics.loopDelay.set({ quantile: '0.99' }, delay.p99 / 1000);
      metrics.loopDelay.set({ quantile: '1' }, delay.max / 1000);
    });
  }
  if (deps.consumers !== undefined) {
    const read = deps.consumers;
    registry.collect(async () => {
      const lag = new Map<string, number>();
      const behind = new Map<string, number>();
      for (const kind of kinds) { lag.set(kind, 0); behind.set(kind, 0); }
      for (const row of await read()) {
        kinds.add(row.kind);
        lag.set(row.kind, Math.max(lag.get(row.kind) ?? 0, row.lag ?? 0));
        behind.set(row.kind, (behind.get(row.kind) ?? 0) + (row.status === 'running' ? 0 : 1));
      }
      for (const [kind, value] of lag) metrics.consumerLag.set({ kind }, value);
      for (const [kind, value] of behind) metrics.consumersBehind.set({ kind }, value);
    });
  }
  if (deps.dbBytes !== undefined) {
    const size = deps.dbBytes;
    registry.collect(async () => {
      const bytes = await size();
      if (bytes !== undefined) metrics.dbBytes.set({}, bytes);
    });
  }
  const stops = [
    deps.bus.subscribe('run.update', ({ run, fn, update }) => {
      if (update.type !== 'status') return;
      if (update.status === 'running' && !started.has(run)) {
        started.set(run, deps.clock());
        // pruned on every start, not only when scraped, so the bound holds on a hub nothing scrapes (the public build)
        prune();
      }
      if (!isSettled(update.status)) return;
      const system = fn.split('/')[0] ?? fn;
      metrics.runs.inc({ system, fn: fnLabel(fn, deps.hubFns), status: update.status });
      const at = started.get(run);
      started.delete(run);
      if (at !== undefined) metrics.runSeconds.observe({ system, status: update.status }, (deps.clock() - at) / 1000);
    }),
    deps.bus.subscribe('model.call', (call) => {
      metrics.modelCalls.inc({ provider: call.provider, model: call.model, modality: call.modality, status: call.status });
      if (call.cost > 0) metrics.modelCost.inc({ provider: call.provider, model: call.model }, call.cost);
      if (call.tokens > 0) metrics.modelTokens.inc({ provider: call.provider, model: call.model }, call.tokens);
    }),
    deps.bus.subscribe('system.status', ({ system, status }) => {
      if (status === 'connected') connected.add(system); else connected.delete(system);
    }),
  ];
  return () => { for (const stop of stops) stop(); };
}

/** The HTTP front's `observe`, recording each request. */
export function observeHttp(telemetry: Telemetry): (request: { readonly method: string; readonly path: string; readonly status: number; readonly ms: number }) => void {
  return ({ method, path, status, ms }) => {
    const route = routeClass(path);
    const verb = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'].includes(method) ? method : 'OTHER';
    telemetry.metrics.httpRequests.inc({ route, method: verb, status: `${Math.floor(status / 100)}xx` });
    telemetry.metrics.httpSeconds.observe({ route, method: verb }, ms / 1000);
  };
}

/** The scheduler's `ran`, recording each job run: how it ended and how long it took. */
export function observeJob(telemetry: Telemetry): (report: { readonly job: string; readonly status: string; readonly ms: number }) => void {
  return ({ job, status, ms }) => {
    telemetry.metrics.jobRuns.inc({ job, status });
    telemetry.metrics.jobSeconds.observe({ job }, ms / 1000);
  };
}

/** The events service's `counted`, recording each event published: stored, or dropped and why. */
export function observeEvent(telemetry: Telemetry): (name: string, dropped: EventDropReason | undefined) => void {
  return (name, dropped) => {
    const system = name.split('/')[0] ?? name;
    telemetry.metrics.events.inc({ system, status: dropped === undefined ? 'stored' : 'dropped' });
    if (dropped !== undefined) telemetry.metrics.eventsDropped.inc({ system, reason: dropped });
  };
}
