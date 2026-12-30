/**
 * Spans: what the hub did, as OpenTelemetry traces. One trace per turn; under it a span per run (nested as the runs
 * call each other: a chat's agent run, the fns it called, the runs those called) and a span per model call under the
 * run that made it. The hub's own model calls with no run behind them (indexing, conversions) are traces of their own.
 *
 * - **Only while someone listens.** `SpanFeed` makes nothing until an exporter subscribes (`HubExtension.telemetry.
 *   exporters`, started with `Telemetry`), so the public build, which exports nothing, never reads a row for spans.
 * - **Ids from the records.** A trace id is the first 16 bytes of the SHA-256 of its turn's id, a span id the first 8
 *   bytes of its run's or model call's, so every hub sharing the data names the same trace and span alike, and a span
 *   can be sent when it ends, before or after its parent's (OpenTelemetry backends join them by id).
 * - **What they carry.** Names, times, how it ended, cost, tokens, the model and the ids of the run, turn, chat and
 *   person: never a run's args, results, a prompt or an answer.
 * - **From the records.** A span is made when its run settles (`run.update`, a settled status) or its model call ends
 *   (`model.call`), from the run's, turn's or model call's row, so its times are the ones the hub kept. A turn's span is
 *   made when its root run settles.
 */
import { createHash } from 'node:crypto';
import { isSettled, type ModelCall, type Run, type Turn } from '@fnloom/core';
import type { EventBus } from '../bus.ts';
import type { HubStore } from '../store/index.ts';

/** What a span is of. */
export type SpanKind = 'turn' | 'run' | 'model-call';

/** A span attribute's value: OpenTelemetry's scalar values. */
export type SpanValue = string | number | boolean;

/** One finished span. Times are ms since the epoch. */
export interface HubSpan {
  /** 32 lower-case hex digits. */
  readonly traceId: string;
  /** 16 lower-case hex digits. */
  readonly spanId: string;
  /** The span it ran under; absent for a trace's root. */
  readonly parentSpanId?: string | undefined;
  readonly kind: SpanKind;
  /** `turn`, `run <fn>`, `chat <model>` (a model call: its modality and model). */
  readonly name: string;
  readonly start: number;
  readonly end: number;
  /** `error` when it failed (the message says why, in a line). */
  readonly status: 'ok' | 'error';
  readonly message?: string | undefined;
  readonly attributes: Readonly<Record<string, SpanValue>>;
}

/** Hears finished spans. */
export type SpanListener = (span: HubSpan) => void;

/** Where spans go: to every listener, and only made while there is one. */
export class SpanFeed {
  readonly #listeners = new Set<SpanListener>();

  /** Hear every span from now; returns the stop. */
  subscribe(listener: SpanListener): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  /** Whether anyone listens (spans are made only then). */
  get active(): boolean {
    return this.#listeners.size > 0;
  }

  /** Give a span to every listener; one that throws is skipped. */
  emit(span: HubSpan): void {
    for (const listener of this.#listeners) {
      try { listener(span); } catch { /* a listener's failure never stops the others or the hub */ }
    }
  }
}

/** The first `bytes` bytes of the SHA-256 of `text`, in hex. */
function idOf(text: string, bytes: number): string {
  return createHash('sha256').update(text).digest('hex').slice(0, bytes * 2);
}

/** The trace id of a turn. */
export function traceIdOf(turn: string): string {
  return idOf(`fnloom:trace:${turn}`, 16);
}

/** The span id of a turn, run or model call. */
export function spanIdOf(kind: SpanKind, id: string): string {
  return idOf(`fnloom:${kind}:${id}`, 8);
}

/** OpenTelemetry's `gen_ai.operation.name` for a modality. */
const OPERATION: Readonly<Record<ModelCall['modality'], string>> = {
  chat: 'chat', embed: 'embeddings', image: 'image_generation', transcribe: 'transcription', speech: 'speech', decide: 'decide',
};

/** A run's span. */
export function runSpan(run: Run, now: number): HubSpan {
  const failed = run.status === 'failed' || run.status === 'invalid-input';
  const error = run.outcome?.status === 'failed' ? run.outcome.error.message : run.outcome?.status === 'invalid-input' ? run.outcome.invalid.problems[0]?.message : undefined;
  const start = run.startedAt ?? run.createdAt;
  return {
    traceId: traceIdOf(run.turn),
    spanId: spanIdOf('run', run.id),
    parentSpanId: run.parent === undefined ? spanIdOf('turn', run.turn) : spanIdOf('run', run.parent),
    kind: 'run',
    name: `run ${run.fn}`,
    start,
    end: Math.max(start, run.endedAt ?? now),
    status: failed ? 'error' : 'ok',
    ...(failed ? { message: (error ?? run.status).split('\n')[0]?.slice(0, 300) } : {}),
    attributes: {
      'fnloom.run.id': run.id, 'fnloom.fn': run.fn, 'fnloom.fn.kind': run.kind, 'fnloom.system': run.system, 'fnloom.status': run.status,
      'fnloom.turn.id': run.turn, ...(run.session === undefined ? {} : { 'fnloom.session.id': run.session }),
      'enduser.id': run.actor, 'fnloom.caller': run.caller, 'fnloom.attempt': run.attempt, 'fnloom.background': run.background,
      'fnloom.cost_usd': run.cost, 'fnloom.total_cost_usd': run.totalCost, ...(run.tokens === undefined ? {} : { 'fnloom.tokens': run.tokens }),
      'fnloom.queued_ms': Math.max(0, start - run.createdAt), ...(run.waited === undefined ? {} : { 'fnloom.waited_ms': run.waited }),
      ...(run.instance === undefined ? {} : { 'fnloom.instance': run.instance }), ...(run.test === true ? { 'fnloom.test': true } : {}),
    },
  };
}

/** A turn's span: from when it was made until it ended (its root run's end while it has none). */
export function turnSpan(turn: Turn, root: Run, now: number): HubSpan {
  const end = turn.endedAt ?? root.endedAt ?? now;
  return {
    traceId: traceIdOf(turn.id),
    spanId: spanIdOf('turn', turn.id),
    kind: 'turn',
    name: 'turn',
    start: turn.createdAt,
    end: Math.max(turn.createdAt, end),
    status: root.status === 'failed' ? 'error' : 'ok',
    attributes: {
      'fnloom.turn.id': turn.id, 'fnloom.status': turn.status, 'fnloom.root.fn': root.fn,
      ...(turn.session === undefined ? {} : { 'fnloom.session.id': turn.session }), 'enduser.id': root.actor,
      ...(turn.parentTurn === undefined ? {} : { 'fnloom.parent_turn.id': turn.parentTurn }),
      'fnloom.total_cost_usd': root.totalCost,
    },
  };
}

/** A model call's span: under its run, or a trace of its own (the hub's own work). */
export function modelCallSpan(call: ModelCall, now: number): HubSpan {
  const start = call.startedAt;
  const end = Math.max(start, call.endedAt ?? (call.total === undefined ? now : start + call.total));
  const tokens = call.units.modality === 'chat'
    ? { 'gen_ai.usage.input_tokens': call.units.input + (call.units.cached ?? 0) + (call.units.cacheWrite ?? 0), 'gen_ai.usage.output_tokens': call.units.output, ...(call.units.cached === undefined ? {} : { 'fnloom.tokens.cached': call.units.cached }) }
    : {};
  const failed = call.status === 'failed';
  return {
    traceId: traceIdOf(call.turn ?? `call:${call.id}`),
    spanId: spanIdOf('model-call', call.id),
    ...(call.run === undefined ? {} : { parentSpanId: spanIdOf('run', call.run) }),
    kind: 'model-call',
    name: `${OPERATION[call.modality]} ${call.model}`,
    start,
    end,
    status: failed ? 'error' : 'ok',
    ...(failed ? { message: (call.error ?? 'failed').split('\n')[0]?.slice(0, 300) } : {}),
    attributes: {
      'fnloom.model_call.id': call.id, 'gen_ai.operation.name': OPERATION[call.modality], 'gen_ai.system': call.provider, 'gen_ai.request.model': call.model,
      'fnloom.status': call.status, 'fnloom.cost_usd': call.cost, 'fnloom.queued_ms': call.queued, ...(call.firstByte === undefined ? {} : { 'fnloom.first_byte_ms': call.firstByte }),
      ...tokens, ...(call.run === undefined ? {} : { 'fnloom.run.id': call.run }), ...(call.session === undefined ? {} : { 'fnloom.session.id': call.session }),
      ...(call.system === undefined ? {} : { 'fnloom.system': call.system }), ...(call.fn === undefined ? {} : { 'fnloom.fn': call.fn }),
      ...(call.purpose === undefined ? {} : { 'fnloom.purpose': call.purpose }), ...(call.iteration === undefined ? {} : { 'fnloom.iteration': call.iteration }),
    },
  };
}

/** What the spans are made from. */
export interface TraceDeps {
  readonly bus: Pick<EventBus, 'subscribe'>;
  readonly store: () => Pick<HubStore, 'table'>;
  readonly clock: () => number;
  /** Told when a span couldn't be made (a row that wasn't there, a read that failed). */
  readonly failed?: (error: unknown) => void;
}

/** Make spans into `feed` from what the hub does, while it has listeners; returns the stop. */
export function traceHub(feed: SpanFeed, deps: TraceDeps): () => void {
  const failed = (error: unknown): void => { deps.failed?.(error); };
  const stops = [
    deps.bus.subscribe('run.update', ({ run: id, update }) => {
      if (!feed.active || update.type !== 'status' || !isSettled(update.status)) return;
      void (async () => {
        const store = deps.store();
        const run = await store.table('runs').get(id);
        if (run === undefined) return;
        feed.emit(runSpan(run, deps.clock()));
        if (run.parent !== undefined) return;
        const turn = await store.table('turns').get(run.turn);
        if (turn?.root === run.id) feed.emit(turnSpan(turn, run, deps.clock()));
      })().catch(failed);
    }),
    deps.bus.subscribe('model.call', ({ call: id }) => {
      if (!feed.active || id === undefined) return;
      void (async () => {
        const call = await deps.store().table('modelCalls').get(id);
        if (call !== undefined) feed.emit(modelCallSpan(call, deps.clock()));
      })().catch(failed);
    }),
  ];
  return () => { for (const stop of stops) stop(); };
}
