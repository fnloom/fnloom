/**
 * Machine metrics for fs: the collector (`collector.ts`) feeding the round robin (`rrd.ts`), turned on and off by the
 * `metrics` config, written to fs's store once per `syncEvery` (a minute by default), and read by the metrics fns.
 *
 * `MachineMetrics` is one per fs process. `configure` follows the config (recording starts when `metrics.record` is
 * ticked and stops when it is not), `attach` hands it fs's store once that is open, and `stop` writes what is left.
 * Reads work before the store is there (from memory) and after recording stops (from the store).
 */
import type { Log } from '@fnloom/sdk';
import type { StoreSource } from '@fnloom/sdk/server';
import {
  METRICS_SYNC_DEFAULT, METRICS_SYNC_MIN, METRIC_READ_MAX, lastSpan, type MachineNowValue, type MetricUnitValue, type MetricsConfigValue, type MetricsListValue,
  type MetricsReadValue, type TopProcessesValue,
} from '../../shared/metrics.ts';
import { MachineCollector, NODE_TIMERS, RECENT_FOR, type Timer, type Timers } from './collector.ts';
import type { MachineOs } from './os.ts';
import { RoundRobin, type MetricMeta } from './rrd.ts';

/** What a metric is, by its name: words for it and its unit. */
export function metricMeta(name: string): MetricMeta {
  const named = (label: string, unit: MetricUnitValue): MetricMeta => ({ label, unit });
  if (name === 'cpu') { return named('CPU, all cores', 'percent'); }
  if (name === 'memory') { return named('Memory in use', 'bytes'); }
  if (name === 'processes') { return named('Processes running', 'count'); }
  if (name === 'disk.read') { return named('Disk reads, all disks', 'bytes/s'); }
  if (name === 'disk.write') { return named('Disk writes, all disks', 'bytes/s'); }
  const core = /^cpu\.(\d+)$/.exec(name);
  if (core !== null) { return named(`CPU core ${core[1] ?? ''}`, 'percent'); }
  const drive = /^drive\.(.+)\.free$/.exec(name);
  if (drive !== null) { return named(`Free space on ${drive[1] ?? ''}`, 'bytes'); }
  const net = /^net\.(.+)\.(rx|tx)$/.exec(name);
  if (net !== null) { return named(`${net[1] ?? ''}, ${net[2] === 'rx' ? 'received' : 'sent'}`, 'bytes/s'); }
  const gpu = /^gpu\.(\d+)\.(use|memory|temp|power)$/.exec(name);
  if (gpu !== null) {
    const which = gpu[2];
    const label = `GPU ${gpu[1] ?? ''}, ${which === 'use' ? 'use' : which === 'memory' ? 'memory in use' : which === 'temp' ? 'temperature' : 'power'}`;
    return named(label, which === 'use' ? 'percent' : which === 'memory' ? 'bytes' : which === 'temp' ? 'celsius' : 'watts');
  }
  return named(name, 'count');
}

/** The timeframe a read asks for, in ms: `last` back from now, else `from` (default an hour ago) to `to` (default now). */
export function timeframe(args: { last?: string | undefined; from?: Date | undefined; to?: Date | undefined }, now: number): { from: number; to: number } {
  if (args.last !== undefined) { return { from: now - lastSpan(args.last), to: now }; }
  const to = Math.min(now, args.to?.getTime() ?? now);
  const from = args.from?.getTime() ?? to - 3_600_000;
  return { from: Math.min(from, to), to };
}

/** Why a metrics fn can't answer: recording is off. */
export class NotRecording extends Error {
  readonly code = 'not-recording';
  constructor(hostname: string) {
    super(`${hostname} doesn't record metrics: an admin turns it on in this fs's config (metrics.record).`);
  }
}

/** What `MachineMetrics` is built from. */
export interface MachineMetricsOptions {
  readonly os: MachineOs;
  readonly now: () => number;
  readonly timers?: Timers;
}

/** Machine metrics for one fs process. */
export class MachineMetrics {
  readonly #now: () => number;
  readonly #timers: Timers;
  readonly #rr = new RoundRobin();
  readonly collector: MachineCollector;
  #store: StoreSource | undefined;
  #log: Pick<Log, 'warn'> | undefined;
  #recording = false;
  #syncEvery = METRICS_SYNC_DEFAULT;
  #syncTimer: Timer | undefined;
  readonly #listeners = new Set<(values: ReadonlyMap<string, number>) => void>();

  constructor(options: MachineMetricsOptions) {
    this.#now = options.now;
    this.#timers = options.timers ?? NODE_TIMERS;
    this.collector = new MachineCollector({
      os: options.os, now: options.now, timers: this.#timers,
      onSample: (sample, values) => {
        this.#rr.record(sample.at.getTime(), values, metricMeta);
        for (const listener of this.#listeners) { listener(values); }
      },
    });
  }

  /** Hear every sample's values by metric name (the admin's thresholds are judged on them); returns how to stop. */
  listen(listener: (values: ReadonlyMap<string, number>) => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  /** Whether this machine records now. */
  get recording(): boolean {
    return this.#recording;
  }

  /** Follow the config: start or stop recording, and how often to write. */
  configure(config: MetricsConfigValue | undefined, log?: Pick<Log, 'warn'>): void {
    if (log !== undefined) { this.#log = log; }
    this.#syncEvery = Math.max(METRICS_SYNC_MIN, config?.syncEvery ?? METRICS_SYNC_DEFAULT);
    const record = config?.record === true;
    if (record && !this.#recording) { this.collector.start(); }
    if (!record && this.#recording) {
      this.collector.stop();
      void this.syncNow();
    }
    this.#recording = record;
    this.#scheduleSync();
  }

  /** Use fs's store from now on (it is open). What was recorded before is written at the next sync. */
  attach(store: StoreSource, log?: Pick<Log, 'warn'>): void {
    this.#store = store;
    if (log !== undefined) { this.#log = log; }
  }

  /** Stop recording and write what is left. */
  async stop(): Promise<void> {
    this.#syncTimer?.cancel();
    this.collector.stop();
    this.#recording = false;
    await this.syncNow();
  }

  /** Write what was recorded to the store now (nothing without one); a failure is logged and kept for the next sync. */
  async syncNow(): Promise<void> {
    const store = this.#store;
    if (store === undefined || !this.#rr.dirty) { return; }
    try {
      await this.#rr.sync(store);
    } catch (error) {
      this.#log?.warn('fs.metrics.sync-failed', { error: error instanceof Error ? error.message : String(error) });
    }
  }

  #scheduleSync(): void {
    this.#syncTimer?.cancel();
    this.#syncTimer = undefined;
    if (!this.#recording) { return; }
    this.#syncTimer = this.#timers.set(() => { void this.syncNow().finally(() => { this.#scheduleSync(); }); }, this.#syncEvery);
  }

  /** `fs/metrics_list`: whether it records, the machine, and every metric with its unit and span. */
  async list(): Promise<MetricsListValue> {
    const metrics = await this.#rr.list(this.#store);
    // a tier keeps at most two years: older points are gone even when the series began earlier
    const oldest = this.#now() - 2 * 365 * 86_400_000;
    return {
      recording: this.#recording,
      machine: this.collector.info(),
      syncEvery: this.#syncEvery,
      metrics: metrics.map((m) => ({
        name: m.name, label: m.label, unit: m.unit,
        from: m.first === null ? null : new Date(Math.max(m.first, oldest)),
        to: m.last === null ? null : new Date(m.last),
      })),
    };
  }

  /** `fs/metrics_read`: the metrics matching the names over the timeframe. */
  async read(args: { metrics: readonly string[]; last?: string | undefined; from?: Date | undefined; to?: Date | undefined; points?: number | undefined }): Promise<MetricsReadValue> {
    const now = this.#now();
    const { from, to } = timeframe(args, now);
    const { names, missing } = await this.#rr.names(this.#store, args.metrics);
    const read = await this.#rr.read(this.#store, names.slice(0, METRIC_READ_MAX), { from, to, now, points: args.points });
    const series = new Map([...read.series].map(([name, points]) => [name, { unit: points.unit, start: new Date(points.start), avg: points.avg, max: points.max }]));
    return { step: read.step, from: new Date(from), to: new Date(to), series, ...(missing.length === 0 ? {} : { missing }) };
  }

  /** `fs/machine_now`: the latest sample and, with `since`, those after it; `watch` samples every second for a while. */
  now(args: { since?: Date | undefined; watch?: boolean | undefined }): MachineNowValue {
    if (args.watch === true && this.#recording) { this.collector.watch(); }
    const since = Math.max(args.since?.getTime() ?? Infinity, this.#now() - RECENT_FOR);
    return {
      recording: this.#recording,
      machine: this.collector.info(),
      sample: this.#recording ? this.collector.latest() ?? null : null,
      recent: this.#recording && args.since !== undefined ? this.collector.recent(since) : [],
    };
  }

  /** `fs/processes`: the busiest processes; refused while recording is off. */
  processes(): TopProcessesValue | undefined {
    if (!this.#recording) { throw new NotRecording(this.collector.info().hostname); }
    return this.collector.processes();
  }
}
