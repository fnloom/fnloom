/**
 * fs's end of hub events (`shared/events.ts` declares them): emitting outside a run as the system, the changes under the
 * roots that fs did not make (`file.changed_outside`, folded per root), the systems it hosts, and the admin's metric
 * thresholds.
 *
 * - **Outside changes.** While `file.changed_outside` is on (checked every fold), each root is watched. Every fold
 *   (5 seconds) the files seen since are told once per root, each once with its latest change, at most 100 listed and
 *   the rest counted, so a checkout of thousands of files is one event. Files fs wrote itself in the last few seconds,
 *   changes while a command of fs's runs in that root (its own `command.finished` and capture tell those), folders fs
 *   leaves out (`FS_IGNORE`) and files the sensitivity rules hide are left out. While the event is off nothing watches.
 * - **Thresholds** (`metrics.thresholds` in the config) are judged on every sample with a margin, so a value hovering
 *   at the line tells once each way (`crossed`, then `cleared` once it is back past the margin).
 * - **Hosted systems** tell their state changes and crashes through the runner (`HostedTold`).
 */
import { stat } from 'node:fs/promises';
import { join, normalize, relative, sep } from 'node:path';
import type { QualifiedName } from '@fnloom/core';
import type { EventRef, SystemCtx } from '@fnloom/sdk';
import { fs } from '../shared/index.ts';
import type { HostedStateValue } from '../shared/hosting.ts';
import type { MetricThresholdValue } from '../shared/metrics.ts';
import type { WatchFolder } from './index.ts';

/** How often the outside changes are gathered and told, per root (ms). */
export const FOLD_EVERY = 5_000;
/** The most files one `file.changed_outside` lists. */
export const FOLD_LIST_MAX = 100;
/** How long a file fs wrote itself is not told as changed outside (ms). */
const OWN_FOR = 10_000;
/** The most characters of output an event carries. */
const OUTPUT_TAIL_MAX = 2_000;

/** What the runner tells of a hosted system. */
export type HostedTold =
  | { readonly kind: 'state'; readonly system: string; readonly instance: string; readonly from: HostedStateValue; readonly to: HostedStateValue }
  | { readonly kind: 'crashed'; readonly system: string; readonly instance: string; readonly code: number | null; readonly output: string; readonly restartsLastHour: number; readonly gaveUp: boolean };

/** A root as the outside-change watch needs it. */
export interface WatchedRoot {
  readonly name: string;
  readonly folder: string;
}

/** What fs's events are built from. */
export interface FsEventsDeps {
  readonly watch: WatchFolder;
  readonly now: () => number;
  /** Folder names fs leaves out (`FS_IGNORE`). */
  readonly ignore: readonly string[];
  /** How often outside changes are gathered (default `FOLD_EVERY`). */
  readonly fold?: number;
  /** Whether a path is there now (default: `stat`). */
  readonly exists?: (path: string) => Promise<boolean>;
}

/** One root's watch and what it saw since the last fold. */
interface RootWatch {
  readonly root: WatchedRoot;
  readonly stop: () => void;
  readonly seen: Map<string, 'rename' | 'change'>;
}

/** A threshold's state for one metric: past it or not. */
type Past = Map<string, boolean>;

/** A path as the watch keeps it: normalized, with forward slashes (as the root guard writes paths). */
export function pathKey(path: string): string {
  return normalize(path).split(sep).join('/');
}

/** The cut end of some output. */
export function outputTail(text: string): string {
  return text.length <= OUTPUT_TAIL_MAX ? text : `…${text.slice(text.length - OUTPUT_TAIL_MAX + 1)}`;
}

/** Whether a metric name matches a threshold's (a trailing `*` matches every name starting with what comes before). */
export function metricMatches(pattern: string, name: string): boolean {
  return pattern.endsWith('*') ? name.startsWith(pattern.slice(0, -1)) : pattern === name;
}

/** fs's events. */
export class FsEvents {
  readonly #deps: FsEventsDeps;
  #ctx: SystemCtx | undefined;
  #roots: readonly WatchedRoot[] = [];
  #hide: (paths: readonly string[]) => Promise<ReadonlySet<string>> = () => Promise.resolve(new Set());
  readonly #watches = new Map<string, RootWatch>();
  readonly #own = new Map<string, number>();
  readonly #commands = new Map<string, number>();
  #timer: ReturnType<typeof setInterval> | undefined;
  #thresholds: readonly MetricThresholdValue[] = [];
  readonly #past = new Map<number, Past>();

  constructor(deps: FsEventsDeps) {
    this.#deps = deps;
  }

  /** The running system's context, to emit with outside a run. */
  attach(ctx: SystemCtx): void {
    this.#ctx = ctx;
    this.#timer ??= setInterval(() => { void this.fold(); }, this.#deps.fold ?? FOLD_EVERY);
    this.#timer.unref();
  }

  /** Whether an event is on now (false before the system started). */
  on(event: EventRef): boolean {
    return this.#ctx?.events.on(event) === true;
  }

  /** Tell the hub an event as the system; it never fails (a refused one is logged), so callers need not wait. */
  emit<P>(event: EventRef<QualifiedName, P>, payload: NoInfer<P>): Promise<void> {
    const ctx = this.#ctx;
    if (ctx === undefined) { return Promise.resolve(); }
    return ctx.emit(event, payload).then(() => undefined, (error: unknown) => { ctx.log.warn('fs.emit.failed', { event: event.name, error: error instanceof Error ? error.message : String(error) }); });
  }

  // ─── outside changes ───────────────────────────────────────────────────────

  /** The roots to watch and how to judge hidden files (the config's); the watch follows at the next fold. */
  follow(roots: readonly WatchedRoot[], hide: (paths: readonly string[]) => Promise<ReadonlySet<string>>): void {
    this.#roots = roots;
    this.#hide = hide;
    for (const [folder, watch] of this.#watches) {
      if (!roots.some((root) => root.folder === folder)) { watch.stop(); this.#watches.delete(folder); }
    }
  }

  /** fs itself wrote or removed this file: not a change from outside. */
  wrote(path: string): void {
    this.#own.set(pathKey(path), this.#deps.now());
  }

  /** A command of fs's runs in this folder until the returned function is called: what changes meanwhile is its. */
  commandIn(folder: string): () => void {
    const root = this.#rootOf(folder)?.folder;
    if (root === undefined) { return () => undefined; }
    this.#commands.set(root, (this.#commands.get(root) ?? 0) + 1);
    let done = false;
    return () => {
      if (done) { return; }
      done = true;
      const left = (this.#commands.get(root) ?? 1) - 1;
      if (left <= 0) { this.#commands.delete(root); } else { this.#commands.set(root, left); }
    };
  }

  /** The root a path is in. */
  #rootOf(path: string): WatchedRoot | undefined {
    const at = normalize(path);
    return this.#roots.find((root) => { const rel = relative(root.folder, at); return rel === '' || (!rel.startsWith('..') && !rel.startsWith(sep) && !/^[A-Za-z]:/.test(rel)); });
  }

  /**
   * Gather and tell: start or stop watching as the event is on or off, then tell each root's changes since the last
   * fold. Called every fold; tests call it.
   */
  async fold(): Promise<void> {
    const ref = fs.events['file.changed_outside'];
    if (!this.on(ref)) {
      for (const watch of this.#watches.values()) { watch.stop(); }
      this.#watches.clear();
      return;
    }
    for (const root of this.#roots) {
      if (!this.#watches.has(root.folder)) { this.#watches.set(root.folder, this.#watchRoot(root)); }
    }
    const now = this.#deps.now();
    for (const [path, at] of this.#own) { if (now - at > OWN_FOR) { this.#own.delete(path); } }
    for (const watch of this.#watches.values()) {
      if (watch.seen.size === 0) { continue; }
      const seen = [...watch.seen];
      watch.seen.clear();
      // a command fs runs there now tells its own changes
      if (this.#commands.has(watch.root.folder)) { continue; }
      const outside = seen.filter(([path]) => !this.#own.has(path));
      if (outside.length === 0) { continue; }
      const hidden = await this.#hide(outside.map(([path]) => path));
      const shown = outside.filter(([path]) => !hidden.has(path));
      if (shown.length === 0) { continue; }
      const listed = await Promise.all(shown.slice(0, FOLD_LIST_MAX).map(async ([path, event]) => {
        const there = await (this.#deps.exists ?? exists)(path);
        const change: 'added' | 'changed' | 'removed' = !there ? 'removed' : event === 'rename' ? 'added' : 'changed';
        return { path: relative(watch.root.folder, path).split(sep).join('/'), change };
      }));
      await this.emit(ref, { root: watch.root.name, changes: listed, more: Math.max(0, shown.length - FOLD_LIST_MAX) });
    }
  }

  #watchRoot(root: WatchedRoot): RootWatch {
    const seen = new Map<string, 'rename' | 'change'>();
    const stop = this.#deps.watch(root.folder, (event, file) => {
      const rel = file.split(/[\\/]/);
      if (rel.some((part) => this.#deps.ignore.includes(part))) { return; }
      const path = pathKey(join(root.folder, file));
      seen.set(path, seen.get(path) === 'rename' ? 'rename' : event);
    });
    return { root, stop, seen };
  }

  /** Stop watching and gathering (fs is stopping). */
  stop(): void {
    if (this.#timer !== undefined) { clearInterval(this.#timer); this.#timer = undefined; }
    for (const watch of this.#watches.values()) { watch.stop(); }
    this.#watches.clear();
  }

  // ─── hosted systems ────────────────────────────────────────────────────────

  /** What the runner told of a hosted system. */
  hosted(told: HostedTold): void {
    if (told.kind === 'state') {
      if (told.from === told.to) { return; }
      void this.emit(fs.events['hosted.state_changed'], { system: told.system, instance: told.instance, from: told.from, to: told.to });
      return;
    }
    void this.emit(fs.events['hosted.crashed'], {
      system: told.system, instance: told.instance, outputTail: outputTail(told.output), restartsLastHour: told.restartsLastHour, gaveUp: told.gaveUp,
      ...(told.code === null ? {} : { exit: told.code }),
    });
  }

  // ─── thresholds ────────────────────────────────────────────────────────────

  /** The admin's thresholds (the config's `metrics.thresholds`); what was past is forgotten when they change. */
  thresholds(thresholds: readonly MetricThresholdValue[] | undefined): void {
    const next = thresholds ?? [];
    if (JSON.stringify(next) !== JSON.stringify(this.#thresholds)) { this.#past.clear(); }
    this.#thresholds = next;
  }

  /** A sample's values by metric name: tell each threshold crossed or cleared. */
  sample(machine: string, values: ReadonlyMap<string, number>): void {
    this.#thresholds.forEach((threshold, index) => {
      const past = this.#past.get(index) ?? new Map<string, boolean>();
      this.#past.set(index, past);
      const above = threshold.above !== undefined;
      const line = threshold.above ?? threshold.below;
      if (line === undefined) { return; }
      const margin = threshold.margin ?? Math.max(Math.abs(line) * 0.05, 1e-9);
      for (const [metric, value] of values) {
        if (!metricMatches(threshold.metric, metric)) { continue; }
        const was = past.get(metric) ?? false;
        const crossed = above ? value > line : value < line;
        const cleared = above ? value <= line - margin : value >= line + margin;
        if (!was && crossed) {
          past.set(metric, true);
          void this.emit(fs.events['machine.threshold'], { machine, metric, value, threshold: line, direction: above ? 'above' : 'below', state: 'crossed' });
        } else if (was && cleared) {
          past.set(metric, false);
          void this.emit(fs.events['machine.threshold'], { machine, metric, value, threshold: line, direction: above ? 'above' : 'below', state: 'cleared' });
        }
      }
    });
  }
}

/** Whether a path is there. */
async function exists(path: string): Promise<boolean> {
  return stat(path).then(() => true, () => false);
}
