/**
 * What held the loop, function by function (`FNLOOM_LOOP_PROFILE=on`): V8's sampling profiler runs in the hub, and
 * after a hold its samples are read for that stretch alone and logged as `hub.loop.profile`: the functions that spent
 * the most time themselves (`self`), and the fnloom code they ran under (`code`, the nearest few frames that aren't in
 * `node_modules` or Node, innermost first), so a hold reads "all better-sqlite3 under store/vectors.ts:158", not
 * "unknown".
 *
 * Off by default: sampling costs a few percent of the hub's CPU, and reading a profile holds the loop briefly itself
 * (its own holds are left out). The profile is read only when a hold is waiting to be explained, and started over at
 * least every `RESTART` ms so its samples never grow without bound.
 */
import { Session } from 'node:inspector/promises';
import { performance } from 'node:perf_hooks';

/** How often V8 samples the stack, in microseconds. */
const SAMPLE_US = 1_000;
/** How long after a hold its profile is read, so a few holds close together are read at once. */
const SETTLE = 1_000;
/** The longest a profile runs before it is read (or dropped) and started over. */
const RESTART = 60_000;
/** How many functions each list names. */
const TOP = 4;
/**
 * How many fnloom frames up the stack a `code` entry names: enough to get past the store's own frames (`has < decode <
 * find`) to the code that asked for the read.
 */
const CHAIN = 6;

/** A V8 CPU profile, as `Profiler.stop` returns it (the fields read here). */
interface CpuProfile {
  readonly nodes: readonly { readonly id: number; readonly callFrame: { readonly functionName: string; readonly url: string; readonly lineNumber: number }; readonly children?: readonly number[] | undefined }[];
  readonly startTime: number;
  readonly samples?: readonly number[] | undefined;
  readonly timeDeltas?: readonly number[] | undefined;
}

/** A stretch to explain, on `performance.now()`'s clock. */
export interface ProfiledHold {
  readonly from: number;
  readonly to: number;
  readonly ms: number;
  readonly during: readonly string[];
}

/** One hold's profile: the top functions by their own time, and the fnloom code under which time was spent. */
export interface HoldProfile {
  readonly samples: number;
  /**
   * How long of the hold the thread was seen running (the time the counted samples stand for), in milliseconds. Far
   * less than the hold: the thread mostly wasn't running then (the machine's other processes had the CPU).
   */
  readonly ran: number;
  readonly self: readonly string[];
  readonly code: readonly string[];
}

/** A frame as a short name: `fn file:line`, the file from `packages/` or `systems/` on, or its package. */
export function frameName(frame: { readonly functionName: string; readonly url: string; readonly lineNumber: number }): string {
  const name = frame.functionName === '' ? '(anonymous)' : frame.functionName;
  if (frame.url === '') return name;
  const url = frame.url.replace(/\\/g, '/');
  const modules = url.lastIndexOf('/node_modules/');
  const ours = /\/(packages|systems)\/(.*)$/.exec(url);
  const file = modules >= 0 ? url.slice(modules + '/node_modules/'.length).split('/').slice(0, url.includes('/node_modules/@', modules) ? 2 : 1).join('/')
    : ours !== null ? `${ours[1] ?? ''}/${ours[2] ?? ''}` : url.replace(/^node:/, 'node:');
  return `${name} ${file}:${String(frame.lineNumber + 1)}`;
}

/** Whether a frame is fnloom's own code (not a dependency, not Node). */
function ours(url: string): boolean {
  const slashed = url.replace(/\\/g, '/');
  return !slashed.includes('/node_modules/') && /\/(packages|systems)\//.test(slashed);
}

/** Count into a map. */
function bump(counts: Map<string, number>, key: string): void {
  counts.set(key, (counts.get(key) ?? 0) + 1);
}

/** The most counted keys, each with its share of `total`. */
function top(counts: ReadonlyMap<string, number>, total: number): string[] {
  return [...counts].sort((a, b) => b[1] - a[1]).slice(0, TOP).map(([key, count]) => `${key} ${String(Math.round((count / total) * 100))}%`);
}

/**
 * Read a profile's samples between `from` and `to` (milliseconds on `performance.now()`'s clock; `offset` turns the
 * profile's microsecond clock into it): the top functions by self time, and the fnloom code they ran under.
 */
export function profileHold(profile: CpuProfile, offset: number, from: number, to: number): HoldProfile {
  const byId = new Map(profile.nodes.map((node) => [node.id, node]));
  const parent = new Map<number, number>();
  for (const node of profile.nodes) for (const child of node.children ?? []) parent.set(child, node.id);
  const self = new Map<string, number>();
  const code = new Map<string, number>();
  const samples = profile.samples ?? [];
  const deltas = profile.timeDeltas ?? [];
  let at = profile.startTime;
  let counted = 0;
  let ran = 0;
  for (let i = 0; i < samples.length; i++) {
    at += deltas[i] ?? 0;
    const when = at / 1_000 - offset;
    if (when < from || when > to) continue;
    const delta = deltas[i] ?? 0;
    const id = samples[i] ?? 0;
    const node = byId.get(id);
    if (node === undefined) continue;
    const name = frameName(node.callFrame);
    if (name === '(idle)') continue;
    counted++;
    ran += delta / 1_000;
    bump(self, name);
    // the nearest fnloom frames up the stack, innermost first: `query store/x.ts:9 < search index/y.ts:40`
    const chain: string[] = [];
    let walk: number | undefined = id;
    while (walk !== undefined && chain.length < CHAIN) {
      const frame = byId.get(walk)?.callFrame;
      if (frame !== undefined && ours(frame.url)) chain.push(frameName(frame));
      walk = parent.get(walk);
    }
    if (chain.length > 0) bump(code, chain.join(' < '));
  }
  return { samples: counted, ran: Math.round(ran), self: counted === 0 ? [] : top(self, counted), code: counted === 0 ? [] : top(code, counted) };
}

/** What the profiler needs. */
export interface LoopProfilerOptions {
  /** Called with each hold's profile, once it is read. */
  readonly report: (hold: ProfiledHold, profile: HoldProfile) => void;
  /** Called when the profiler can't run (the inspector is in use, say); it stays off. */
  readonly failed: (error: unknown) => void;
}

/** V8's sampling profiler over the hub's own thread, read for the holds the loop watch finds. */
export class LoopProfiler {
  readonly #o: LoopProfilerOptions;
  #session: Session | undefined;
  /** When the running profile started, on `performance.now()`'s clock. */
  #startedAt = 0;
  #pending: ProfiledHold[] = [];
  #timer: ReturnType<typeof setTimeout> | undefined;
  #reading = false;
  /** Stretches the profiler itself held the loop (reading a profile), which aren't anybody else's holds. */
  #own: { from: number; to: number }[] = [];

  constructor(options: LoopProfilerOptions) {
    this.#o = options;
  }

  async start(): Promise<void> {
    if (this.#session !== undefined) return;
    try {
      const session = new Session();
      session.connect();
      this.#session = session;
      await session.post('Profiler.enable');
      await session.post('Profiler.setSamplingInterval', { interval: SAMPLE_US });
      await this.#begin();
      this.#schedule(RESTART);
    } catch (error) {
      this.stop();
      this.#o.failed(error);
    }
  }

  stop(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#pending = [];
    this.#session?.disconnect();
    this.#session = undefined;
  }

  /** Whether a stretch was the profiler's own doing (reading a profile). */
  own(from: number, to: number): boolean {
    this.#own = this.#own.filter((one) => one.to > performance.now() - RESTART);
    return this.#own.some((one) => one.from <= to && one.to >= from);
  }

  /** Explain this hold once its profile is read. */
  explain(hold: ProfiledHold): void {
    if (this.#session === undefined) return;
    this.#pending.push(hold);
    this.#schedule(SETTLE);
  }

  /** Start a profile, and learn its clock against `performance.now()`. */
  async #begin(): Promise<void> {
    const session = this.#session;
    if (session === undefined) return;
    const before = performance.now();
    await session.post('Profiler.start');
    this.#startedAt = (before + performance.now()) / 2;
  }

  #schedule(ms: number): void {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => { void this.#read(); }, ms);
    this.#timer.unref();
  }

  /** Stop the profile, explain the holds waiting on it, and start another. */
  async #read(): Promise<void> {
    const session = this.#session;
    if (session === undefined || this.#reading) return;
    this.#reading = true;
    const from = performance.now();
    try {
      const { profile } = await session.post('Profiler.stop');
      // the profile's clock against ours: it started when Profiler.start was asked for
      const offset = profile.startTime / 1_000 - this.#startedAt;
      const holds = this.#pending;
      this.#pending = [];
      await this.#begin();
      for (const hold of holds) this.#o.report(hold, profileHold(profile, offset, hold.from, hold.to));
    } catch (error) {
      this.stop();
      this.#o.failed(error);
      return;
    } finally {
      this.#own.push({ from, to: performance.now() });
      this.#reading = false;
    }
    this.#schedule(this.#pending.length > 0 ? SETTLE : RESTART);
  }
}
