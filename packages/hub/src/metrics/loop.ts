/**
 * How responsive the hub is: the delay of its event loop (`monitorEventLoopDelay`) as percentiles per minute and per
 * hour, and every stretch longer than `FNLOOM_LOOP_HELD` in which the loop ran nothing else, logged as
 * `hub.loop.held` with what was running then. Code that may hold the loop names what it does with `during(label,
 * work)`; a hold lists the labels whose work overlapped it, so a stall reads "convert xlsx", not "it felt slow".
 *
 * Holds are found by a timer that should fire every `TICK` ms: when it fires late by more than the threshold, nothing
 * else could run for that long. The timer is unref'd, so it never keeps a process alive.
 *
 * A hold no named work overlapped says what was named last before it (`after`). With `FNLOOM_LOOP_PROFILE=on` a
 * sampling profiler (`loop-profile.ts`) also names the functions that held it, in `hub.loop.profile`.
 */
import { monitorEventLoopDelay, performance, type IntervalHistogram } from 'node:perf_hooks';
import type { Logger } from '@ayepi/log';
import type { LoopHold, LoopView, LoopWindow } from '@fnloom/core';
import { LoopProfiler } from './loop-profile.ts';

/** How often the hold timer is meant to fire, in milliseconds. */
const TICK = 20;
/** How many recent holds are kept. */
const HOLDS_KEPT = 20;
/** How many minutes of numbers are kept (the hour). */
const MINUTES_KEPT = 60;
/** How many spans of named work are kept to explain holds. */
const SPANS_KEPT = 64;
/** How many labels a hold lists. */
const LABELS_SHOWN = 6;
const MINUTE = 60_000;

/** A stretch of named work: when it started and ended, on `performance.now()`'s clock. */
interface Span {
  readonly label: string;
  readonly start: number;
  end: number | undefined;
}

/** The spans of named work, the recent ones and those still running, shared by the whole process. */
const spans: Span[] = [];

/**
 * Run `work` under a name, so a hold it causes says what it was. Works for synchronous work and for a promise (the
 * name lasts until it settles); never changes what `work` returns or throws.
 */
export function during<T>(label: string, work: () => T): T {
  const span: Span = { label, start: performance.now(), end: undefined };
  keep(span);
  const end = (): void => { span.end = performance.now(); };
  try {
    const result = work();
    if (result instanceof Promise) {
      result.then(end, end);
    } else {
      end();
    }
    return result;
  } catch (error) {
    end();
    throw error;
  }
}

/**
 * Name work that ends later, when the returned function is called (a request, ended when its answer is sent): like
 * `during` for work that isn't one call or one promise.
 */
export function begin(label: string): () => void {
  const span: Span = { label, start: performance.now(), end: undefined };
  keep(span);
  return () => { span.end ??= performance.now(); };
}

/** Keep a span, dropping the oldest ended one past `SPANS_KEPT`. */
function keep(span: Span): void {
  spans.push(span);
  if (spans.length > SPANS_KEPT) {
    const ended = spans.findIndex((one) => one.end !== undefined);
    spans.splice(ended < 0 ? 0 : ended, 1);
  }
}

/**
 * The labels of named work that overlapped a stretch of time (on `performance.now()`'s clock), each once, the latest
 * started first (a stream open for minutes overlaps every hold, so it comes last), at most `LABELS_SHOWN`.
 */
export function labelsDuring(from: number, to: number): string[] {
  const overlapped = spans.filter((span) => span.start <= to && (span.end ?? Infinity) >= from).sort((a, b) => b.start - a.start);
  return [...new Set(overlapped.map((span) => span.label))].slice(0, LABELS_SHOWN);
}

/** The labels of the last few pieces of named work that started before `at`, latest first. */
export function labelsBefore(at: number, count = 3): string[] {
  return [...new Set(spans.filter((span) => span.start <= at).sort((a, b) => b.start - a.start).map((span) => span.label))].slice(0, count);
}

/**
 * A `logWith` for request telemetry that also names the call's work after its path (`link /upload`), so a hold
 * during it says which call it was.
 */
export function namedCalls(kind: string, logWith: <T>(add: object, inner: () => T) => T): <T>(add: object, inner: () => T) => T {
  return (add, inner) => {
    const path = 'path' in add && typeof add.path === 'string' ? add.path : '?';
    return during(`${kind} ${path}`, () => logWith(add, inner));
  };
}

/** Nanoseconds to milliseconds, to a tenth. */
function ms(nanos: number): number {
  return Number.isFinite(nanos) ? Math.round(nanos / 100_000) / 10 : 0;
}

/** What the watch needs. */
export interface LoopWatchOptions {
  readonly log: Pick<Logger, 'warn'>;
  readonly clock: () => number;
  /** Holds longer than this are logged and kept (`FNLOOM_LOOP_HELD`). */
  readonly threshold: number;
  /** Profile each hold and log the functions that held the loop (`FNLOOM_LOOP_PROFILE`); off unless set. */
  readonly profile?: boolean;
}

/** The hub's event-loop numbers. */
export class LoopWatch {
  readonly #o: LoopWatchOptions;
  #histogram: IntervalHistogram | undefined;
  #windowFrom = 0;
  readonly #minutes: LoopWindow[] = [];
  readonly #held: LoopHold[] = [];
  #ticker: ReturnType<typeof setInterval> | undefined;
  #roller: ReturnType<typeof setInterval> | undefined;
  #last = 0;
  #profiler: LoopProfiler | undefined;

  constructor(options: LoopWatchOptions) {
    this.#o = options;
  }

  /** Start measuring (again after a stop). */
  start(): void {
    if (this.#ticker !== undefined) return;
    this.#histogram = monitorEventLoopDelay({ resolution: 10 });
    this.#histogram.enable();
    this.#windowFrom = this.#o.clock();
    this.#last = performance.now();
    this.#ticker = setInterval(() => { this.#tick(); }, TICK);
    this.#ticker.unref();
    this.#roller = setInterval(() => { this.#roll(); }, MINUTE);
    this.#roller.unref();
    if (this.#o.profile === true) {
      const log = this.#o.log;
      this.#profiler = new LoopProfiler({
        report: (hold, profile) => {
          log.warn('hub.loop.profile', { ms: hold.ms, during: hold.during.join(', ') || 'unknown', samples: profile.samples, ran: profile.ran, self: profile.self.join('; '), code: profile.code.join('; ') });
        },
        failed: (error) => { log.warn('hub.loop.profile.off', { error: error instanceof Error ? error.message : String(error) }); },
      });
      void this.#profiler.start();
    }
  }

  stop(): void {
    clearInterval(this.#ticker);
    clearInterval(this.#roller);
    this.#ticker = undefined;
    this.#roller = undefined;
    this.#histogram?.disable();
    this.#profiler?.stop();
    this.#profiler = undefined;
  }

  /** The numbers as the Workers page shows them. */
  view(): LoopView {
    const current = this.#current();
    const minute = this.#minutes.at(-1) ?? current;
    const all = [...this.#minutes, current];
    const hour: LoopWindow = {
      p50: median(all.map((one) => one.p50)), p99: Math.max(...all.map((one) => one.p99)), max: Math.max(...all.map((one) => one.max)),
      from: all[0]?.from ?? current.from, ms: all.reduce((sum, one) => sum + one.ms, 0),
    };
    return { minute, hour, held: [...this.#held].reverse(), threshold: this.#o.threshold };
  }

  /** The longest hold since `since` (a clock time), in milliseconds; 0 when there was none over the threshold. */
  longestSince(since: number): number {
    return this.#held.filter((hold) => hold.at >= since).reduce((most, hold) => Math.max(most, hold.ms), 0);
  }

  /** The window being measured now. */
  #current(): LoopWindow {
    const histogram = this.#histogram;
    const now = this.#o.clock();
    if (histogram === undefined || histogram.count === 0) return { p50: 0, p99: 0, max: 0, from: this.#windowFrom || now, ms: Math.max(0, now - (this.#windowFrom || now)) };
    return { p50: ms(histogram.percentile(50)), p99: ms(histogram.percentile(99)), max: ms(histogram.max), from: this.#windowFrom, ms: now - this.#windowFrom };
  }

  /** Close the minute: keep its numbers and start a new one. */
  #roll(): void {
    this.#minutes.push(this.#current());
    if (this.#minutes.length > MINUTES_KEPT) this.#minutes.shift();
    this.#histogram?.reset();
    this.#windowFrom = this.#o.clock();
  }

  /** The timer fired: late by more than the threshold means the loop was held that long. */
  #tick(): void {
    const now = performance.now();
    const late = now - this.#last - TICK;
    this.#last = now;
    if (late <= this.#o.threshold) return;
    const from = now - late;
    // reading a profile holds the loop itself: that's the profiler's, not a hold to report
    if (this.#profiler?.own(from, now) === true) return;
    const hold: LoopHold = { at: this.#o.clock() - Math.round(late), ms: Math.round(late), during: labelsDuring(from, now) };
    this.#held.push(hold);
    if (this.#held.length > HOLDS_KEPT) this.#held.shift();
    this.#o.log.warn('hub.loop.held', { ms: hold.ms, during: hold.during.join(', ') || 'unknown', ...(hold.during.length === 0 && labelsBefore(from).length > 0 ? { after: labelsBefore(from).join(', ') } : {}) });
    this.#profiler?.explain({ from, to: now, ms: hold.ms, during: hold.during });
  }
}

/** The median of some numbers (0 for none). */
function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] ?? 0 : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}
