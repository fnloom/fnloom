/**
 * Machine metrics, the parts of fs's contract that say what a machine is doing: the `metrics` config (recording is off
 * until an admin ticks it), the round robin's tiers, the shapes of a sample, of a process and of a read, and the args
 * and results of the fns that read them (`fs/metrics_list`, `fs/metrics_read`, `fs/machine_now`, `fs/processes`).
 *
 * A metric is a named series of numbers over time (`cpu`, `cpu.3`, `memory`, `net.Wi-Fi.rx`, `gpu.0.use`). Each one
 * keeps an average and a maximum per slot in four tiers, finer to coarser, so two years fit in a fixed space.
 */
import { type Infer, g } from '@fnloom/sdk';

/**
 * The round robin's tiers, finer to coarser: a slot's length in seconds, how many slots it keeps, and its table in fs's
 * store. 5 s for an hour, a minute for 2 days, 10 minutes for 31 days, an hour for 2 years.
 */
export const METRIC_TIERS = [
  { step: 5, slots: 720, table: 'metric_5s' },
  { step: 60, slots: 2880, table: 'metric_1m' },
  { step: 600, slots: 4464, table: 'metric_10m' },
  { step: 3600, slots: 17520, table: 'metric_1h' },
] as const;

/** One tier of the round robin. */
export type MetricTier = (typeof METRIC_TIERS)[number];

/** The Machines page's segment (`/s/fs/machines`). */
export const MACHINES_PAGE = 'machines';

/** How often samples are written to the store when the config doesn't say: once a minute. */
export const METRICS_SYNC_DEFAULT = 60_000;
/** The shortest `syncEvery` taken; a shorter one is read as this. */
export const METRICS_SYNC_MIN = 5_000;
/** The most points a read gives when `points` is left out, and the most it may ask for. */
export const METRIC_POINTS_DEFAULT = 800;
export const METRIC_POINTS_MAX = 2_000;
/** The most metrics one read takes (after `*` is expanded). */
export const METRIC_READ_MAX = 200;
/** How many top processes are kept, by CPU and by memory. */
export const TOP_PROCESSES = 15;

/** What `metrics` in fs's config says: whether this machine records, and how often it writes what it sampled. */
/**
 * A threshold an admin sets on a metric: the hub hears `fs/machine.threshold` when a value goes past it, and again when
 * it comes back past it by the margin.
 */
export const MetricThreshold = g.obj({
  metric: g.field(g.text({ minLength: 1 }), { docs: 'The metric (`memory`, `cpu`, `drive.C:.free`, `gpu.0.temp`; fs/metrics_list names them); a trailing `*` takes every metric starting with what comes before it (`drive.*`).' }),
  above: g.field(g.optional(g.num()), { docs: 'Tell when the value goes over this (memory 90 percent, GPU 85 celsius).' }),
  below: g.field(g.optional(g.num()), { docs: 'Tell when the value goes under this (a drive\'s free bytes). Give `above` or `below`.' }),
  margin: g.field(g.optional(g.num({ min: 0 })), { docs: 'How far back past the threshold the value must come before it counts as cleared (default 5% of the threshold), so a value hovering at the line tells once.' }),
});
export type MetricThresholdValue = Infer<typeof MetricThreshold>;

export const MetricsConfig = g.obj({
  record: g.field(g.optional(g.bool()), { docs: 'Record this machine\'s CPU, memory, drives, network, disk, GPU and busiest processes (off when left out).' }),
  syncEvery: g.field(g.optional(g.duration()), { docs: 'How often the samples are written to the store, in milliseconds (default 60000, a minute; at least 5000).' }),
  thresholds: g.field(g.optional(g.list(MetricThreshold)), { docs: 'Thresholds on metrics an admin wants to hear about (fs/machine.threshold events), judged while the machine records.' }),
});
export type MetricsConfigValue = Infer<typeof MetricsConfig>;

/** The units a metric is in. */
export const MetricUnit = g.enum(['percent', 'bytes', 'bytes/s', 'celsius', 'watts', 'count']);
export type MetricUnitValue = Infer<typeof MetricUnit>;

/** One metric a machine records: its name, what it is in words, its unit, and the time span its points cover. */
export const MetricInfo = g.obj({
  name: g.text(),
  label: g.text(),
  unit: MetricUnit,
  from: g.field(g.nullable(g.timestamp()), { docs: 'Its oldest point still kept; null before its first write.' }),
  to: g.field(g.nullable(g.timestamp()), { docs: 'Its newest point.' }),
});

/** The machine itself: its name, system, processor, memory and how long it has been up. */
export const MachineInfo = g.obj({
  hostname: g.text(),
  platform: g.text(),
  cpuModel: g.text(),
  cores: g.num({ min: 0, whole: true }),
  memory: g.field(g.num({ min: 0 }), { docs: 'Memory in bytes.' }),
  uptime: g.field(g.num({ min: 0 }), { docs: 'Seconds since the machine started.' }),
});
export type MachineInfoValue = Infer<typeof MachineInfo>;

/** One drive: its name (`C:`, `/`, `/Volumes/Data`), size and free space in bytes. */
export const DriveSample = g.obj({ name: g.text(), total: g.num({ min: 0 }), free: g.num({ min: 0 }) });
/** One network adapter's traffic, in bytes per second. */
export const NetSample = g.obj({ adapter: g.text(), rx: g.num({ min: 0 }), tx: g.num({ min: 0 }) });
/** Where a GPU's numbers come from. */
export const GpuSource = g.enum(['nvidia', 'windows', 'apple']);
/** One GPU: its use (%), memory in bytes, and temperature and power when its source tells them. */
export const GpuSample = g.obj({
  index: g.num({ min: 0, whole: true }),
  name: g.text(),
  source: GpuSource,
  use: g.num({ min: 0 }),
  memUsed: g.num({ min: 0 }),
  memTotal: g.nullable(g.num({ min: 0 })),
  temp: g.nullable(g.num()),
  power: g.nullable(g.num()),
});
/** One process: its id, name, CPU as % of one core (a process can pass 100) and memory in bytes. */
export const ProcessSample = g.obj({ pid: g.num({ whole: true }), name: g.text(), cpu: g.num({ min: 0 }), memory: g.num({ min: 0 }) });

/** One sample of the whole machine. */
export const MachineSample = g.obj({
  at: g.timestamp(),
  cpu: g.obj({ total: g.num({ min: 0, max: 100 }), cores: g.list(g.num({ min: 0, max: 100 })) }),
  memory: g.obj({ used: g.num({ min: 0 }), total: g.num({ min: 0 }) }),
  drives: g.list(DriveSample),
  network: g.list(NetSample),
  disk: g.nullable(g.obj({ read: g.num({ min: 0 }), write: g.num({ min: 0 }) })),
  gpus: g.list(GpuSample),
  processes: g.field(g.nullable(g.num({ min: 0, whole: true })), { docs: 'How many processes run; null until they were first counted.' }),
});
export type MachineSampleValue = Infer<typeof MachineSample>;
export type GpuSampleValue = Infer<typeof GpuSample>;
export type DriveSampleValue = Infer<typeof DriveSample>;
export type NetSampleValue = Infer<typeof NetSample>;
export type ProcessSampleValue = Infer<typeof ProcessSample>;

/** What `fs/metrics_list` gives. */
export const MetricsList = g.obj({
  recording: g.bool(),
  machine: MachineInfo,
  syncEvery: g.field(g.duration(), { docs: 'How often samples are written to the store, in milliseconds.' }),
  metrics: g.list(MetricInfo),
});
export type MetricsListValue = Infer<typeof MetricsList>;

/** A timeframe ending now: a number and a unit (`90s`, `30m`, `6h`, `7d`, `2w`, `1y`). */
export const LAST_PATTERN = '^[1-9][0-9]{0,5}(s|m|h|d|w|y)$';

/** What `fs/metrics_read` takes. */
export const MetricsReadArgs = g.obj({
  metrics: g.field(g.list(g.text({ minLength: 1 }), { minLength: 1, maxLength: 50 }), { docs: 'Metric names from fs/metrics_list; a trailing `*` takes every metric starting with what comes before it (`cpu.*` is each core).' }),
  last: g.field(g.optional(g.text({ pattern: LAST_PATTERN })), { docs: 'A timeframe ending now: a number and s, m, h, d, w or y (`6h`, `7d`). Give this or `from`; with neither, the last hour.' }),
  from: g.field(g.optional(g.timestamp()), { docs: 'The start of the timeframe, when `last` is not given.' }),
  to: g.field(g.optional(g.timestamp()), { docs: 'The end of the timeframe (default now).' }),
  points: g.field(g.optional(g.num({ min: 10, max: METRIC_POINTS_MAX, whole: true })), { docs: `The most points per metric (default ${String(METRIC_POINTS_DEFAULT)}); neighbouring slots are merged to fit.` }),
});
export type MetricsReadArgsValue = Infer<typeof MetricsReadArgs>;

/** One metric's points: when the first is, then each point's average and maximum; null where nothing was recorded. */
export const MetricPoints = g.obj({
  unit: MetricUnit,
  start: g.timestamp(),
  avg: g.list(g.nullable(g.num())),
  max: g.list(g.nullable(g.num())),
});
export type MetricPointsValue = Infer<typeof MetricPoints>;

/** What `fs/metrics_read` gives: the seconds between points, the timeframe read, and each metric's points. */
export const MetricsRead = g.obj({
  step: g.field(g.num({ min: 1 }), { docs: 'Seconds between points.' }),
  from: g.timestamp(),
  to: g.timestamp(),
  series: g.map(g.text(), MetricPoints),
  missing: g.field(g.optional(g.list(g.text())), { docs: 'Names asked for that this machine has no metric of.' }),
});
export type MetricsReadValue = Infer<typeof MetricsRead>;

/** What `fs/machine_now` takes. */
export const MachineNowArgs = g.obj({
  since: g.field(g.optional(g.timestamp()), { docs: 'Also give the samples taken after this time (kept for the last few minutes), oldest first.' }),
  watch: g.field(g.optional(g.bool()), { docs: 'A page is watching: sample every second for the next 15 seconds.' }),
});

/** What `fs/machine_now` gives: whether it records, the machine, its latest sample and, with `since`, the ones before it. */
export const MachineNow = g.obj({
  recording: g.bool(),
  machine: MachineInfo,
  sample: g.nullable(MachineSample),
  recent: g.list(MachineSample),
});
export type MachineNowValue = Infer<typeof MachineNow>;

/** What `fs/processes` gives: when they were counted, how many there are, and the busiest by CPU and by memory. */
export const TopProcesses = g.obj({
  at: g.timestamp(),
  count: g.num({ min: 0, whole: true }),
  byCpu: g.list(ProcessSample),
  byMemory: g.list(ProcessSample),
});
export type TopProcessesValue = Infer<typeof TopProcesses>;

/** How long a `last` timeframe is, in milliseconds. */
export function lastSpan(last: string): number {
  const match = /^(\d+)(s|m|h|d|w|y)$/.exec(last);
  if (match === null) { throw new Error(`"${last}" is not a timeframe like 6h or 7d`); }
  const unit = { s: 1, m: 60, h: 3_600, d: 86_400, w: 604_800, y: 31_536_000 }[match[2] ?? 's'] ?? 1;
  return Number(match[1]) * unit * 1000;
}
