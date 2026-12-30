/**
 * Telemetry: the hub's metrics, with stable names and labels, so a collector (Prometheus or Mimir scraping, an
 * OpenTelemetry exporter) and the dashboards and alerts built on them keep working across versions.
 *
 * - `HUB_METRICS` is the contract: every metric's name, type, help and labels. Names and labels only grow; one is
 *   never renamed or removed without a major version. Label values are bounded (a system, a fn, a provider, a model,
 *   a status, a route class), never ids.
 * - `MetricsRegistry` keeps counters, gauges and histograms in memory, runs collectors (gauges read when scraped, like
 *   queue depth) and renders the Prometheus text format (`render()`).
 * - `MetricsExporter` is what an extension adds (`HubExtension.telemetry.exporters`): it is started with the hub's
 *   telemetry and stopped with the hub. It may serve `render()` on a route (`HubExtension.routes`) or push elsewhere.
 *
 * The public build keeps the metrics and exposes none of them: the hub's port is often on a network, an unauthenticated
 * `/metrics` would show what it does to anyone who can reach it, and the app's own Metrics page already reads the
 * stored records. An extension that turns `telemetry.export` on serves or pushes them.
 *
 * Traces: `Telemetry.spans` (`spans.ts`) gives a span per turn, run and model call, with OpenTelemetry's trace and span
 * ids, while an exporter subscribes; the public build makes none.
 *
 * Logs are structured `@ayepi/log` records (a stable dotted message key and fields); `FNLOOM_LOG_JSON` writes them as
 * JSON lines to stdout for a collector, and an extension adds a transport (`HubExtension.telemetry.logTransports`),
 * for example one that ships them to Loki.
 */
import type { Transport } from '@ayepi/log';
import type { HubSettings } from '../boot/env.ts';
import { SpanFeed } from './spans.ts';

export { SpanFeed, type HubSpan, type SpanKind, type SpanValue } from './spans.ts';

/** A metric's type, as Prometheus names it. */
export type MetricType = 'counter' | 'gauge' | 'histogram';

/** A metric's definition: the stable part of the contract. */
export interface MetricDef<L extends string = string> {
  readonly name: string;
  readonly type: MetricType;
  readonly help: string;
  readonly labels: readonly L[];
  /** A histogram's bucket upper bounds, ascending. */
  readonly buckets?: readonly number[];
}

/** The duration buckets, in seconds. */
const SECONDS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300] as const;

/** Every hub metric: the stable contract dashboards and alerts are written against. */
export const HUB_METRICS = {
  info: { name: 'fnloom_info', type: 'gauge', help: 'Always 1, labelled with the hub\'s version.', labels: ['version'] },
  runs: { name: 'fnloom_runs_total', type: 'counter', help: 'Runs that settled, by fn (every fn a person saved shares fn="llm:saved") and how they ended.', labels: ['system', 'fn', 'status'] },
  runSeconds: { name: 'fnloom_run_duration_seconds', type: 'histogram', help: 'How long runs took from starting to settling.', labels: ['system', 'status'], buckets: SECONDS },
  modelCalls: { name: 'fnloom_model_calls_total', type: 'counter', help: 'Model calls that ended, by provider, model, modality and how they ended.', labels: ['provider', 'model', 'modality', 'status'] },
  modelCost: { name: 'fnloom_model_cost_usd_total', type: 'counter', help: 'What model calls cost, in US dollars.', labels: ['provider', 'model'] },
  modelTokens: { name: 'fnloom_model_tokens_total', type: 'counter', help: 'Tokens model calls used.', labels: ['provider', 'model'] },
  queueDepth: { name: 'fnloom_queue_depth', type: 'gauge', help: 'Jobs waiting or leased in a work queue.', labels: ['queue'] },
  queueDead: { name: 'fnloom_queue_dead_letters', type: 'gauge', help: 'Jobs in a work queue that ran out of retries (at most 1000 counted).', labels: ['queue'] },
  httpRequests: { name: 'fnloom_http_requests_total', type: 'counter', help: 'HTTP requests the hub answered, by route class, method and status class.', labels: ['route', 'method', 'status'] },
  httpSeconds: { name: 'fnloom_http_request_duration_seconds', type: 'histogram', help: 'How long the hub took to answer HTTP requests.', labels: ['route', 'method'], buckets: SECONDS },
  systemsConnected: { name: 'fnloom_systems_connected', type: 'gauge', help: 'Systems connected over the system link.', labels: [] },
  loopDelay: { name: 'fnloom_event_loop_delay_seconds', type: 'gauge', help: 'How late the hub\'s event loop ran work over the last minute: the median (quantile="0.5"), the 99th percentile ("0.99") and the most ("1").', labels: ['quantile'] },
  events: { name: 'fnloom_events_total', type: 'counter', help: 'Events published, by the system that published them and whether they were stored or dropped.', labels: ['system', 'status'] },
  eventsDropped: { name: 'fnloom_events_dropped_total', type: 'counter', help: 'Events dropped, by the system that published them and why (rate, size, invalid, ...).', labels: ['system', 'reason'] },
  consumerLag: { name: 'fnloom_event_consumer_lag', type: 'gauge', help: 'Stored events the furthest-behind durable consumer of each kind has yet to read.', labels: ['kind'] },
  consumersBehind: { name: 'fnloom_event_consumers_behind', type: 'gauge', help: 'Durable event consumers of each kind that are behind or stopped.', labels: ['kind'] },
  jobRuns: { name: 'fnloom_job_runs_total', type: 'counter', help: 'Scheduled job runs on this hub, by job and how they ended (done, failed, handoff, stopped).', labels: ['job', 'status'] },
  jobSeconds: { name: 'fnloom_job_duration_seconds', type: 'histogram', help: 'How long scheduled job runs took on this hub.', labels: ['job'], buckets: SECONDS },
  browsersConnected: { name: 'fnloom_browsers_connected', type: 'gauge', help: 'Browser windows connected to this hub\'s live events.', labels: [] },
  dbBytes: { name: 'fnloom_db_bytes', type: 'gauge', help: 'The size of the hub\'s database in bytes, as its driver reports it.', labels: [] },
} as const satisfies Readonly<Record<string, MetricDef>>;

/** A metric's labels with their values. */
export type LabelValues<L extends string> = { readonly [K in L]: string };

/** One sample, as an exporter reads it. */
export interface MetricSample {
  readonly name: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly value: number;
}

/** A metric's samples with its definition. */
export interface MetricFamily {
  readonly def: MetricDef;
  readonly samples: readonly MetricSample[];
}

/** A counter: only goes up. */
export interface Counter<L extends string> {
  inc(labels: LabelValues<L>, by?: number): void;
}

/** A gauge: set to a value. */
export interface Gauge<L extends string> {
  set(labels: LabelValues<L>, value: number): void;
}

/** A histogram: observations counted into buckets. */
export interface Histogram<L extends string> {
  observe(labels: LabelValues<L>, value: number): void;
}

/** The key of a label set, in the definition's label order. */
function keyOf(def: MetricDef, labels: Readonly<Record<string, string>>): string {
  return JSON.stringify(def.labels.map((label) => labels[label] ?? ''));
}

/** A label value as Prometheus text escapes it. */
function escape(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
}

/** A number as Prometheus text writes it. */
function number(value: number): string {
  if (value === Number.POSITIVE_INFINITY) return '+Inf';
  if (value === Number.NEGATIVE_INFINITY) return '-Inf';
  return Number.isNaN(value) ? 'NaN' : String(value);
}

/** One metric's state. */
interface Series {
  readonly labels: Readonly<Record<string, string>>;
  value: number;
  /** A histogram's cumulative bucket counts and sum. */
  buckets?: number[];
  sum?: number;
}

/** The hub's metrics in memory. */
export class MetricsRegistry {
  readonly #defs = new Map<string, MetricDef>();
  readonly #series = new Map<string, Map<string, Series>>();
  readonly #collectors: Array<() => void | Promise<void>> = [];

  #define(def: MetricDef): Map<string, Series> {
    const known = this.#defs.get(def.name);
    if (known !== undefined && (known.type !== def.type || known.labels.join() !== def.labels.join())) throw new Error(`metric ${def.name} is already defined differently`);
    this.#defs.set(def.name, def);
    let series = this.#series.get(def.name);
    if (series === undefined) { series = new Map(); this.#series.set(def.name, series); }
    return series;
  }

  #at(series: Map<string, Series>, def: MetricDef, labels: Readonly<Record<string, string>>): Series {
    const key = keyOf(def, labels);
    let one = series.get(key);
    if (one === undefined) {
      one = { labels: Object.fromEntries(def.labels.map((label) => [label, labels[label] ?? ''])), value: 0 };
      if (def.type === 'histogram') { one.buckets = (def.buckets ?? []).map(() => 0); one.sum = 0; }
      series.set(key, one);
    }
    return one;
  }

  counter<L extends string>(def: MetricDef<L>): Counter<L> {
    const series = this.#define(def);
    return { inc: (labels, by = 1) => { if (by >= 0) this.#at(series, def, labels).value += by; } };
  }

  gauge<L extends string>(def: MetricDef<L>): Gauge<L> {
    const series = this.#define(def);
    return { set: (labels, value) => { this.#at(series, def, labels).value = value; } };
  }

  histogram<L extends string>(def: MetricDef<L>): Histogram<L> {
    const series = this.#define(def);
    const bounds = def.buckets ?? [];
    return {
      observe: (labels, value) => {
        const one = this.#at(series, def, labels);
        one.value += 1;
        one.sum = (one.sum ?? 0) + value;
        bounds.forEach((bound, index) => { if (value <= bound && one.buckets !== undefined) one.buckets[index] = (one.buckets[index] ?? 0) + 1; });
      },
    };
  }

  /** Run `collect` before every read (a gauge read when scraped). One that throws is skipped. */
  collect(collect: () => void | Promise<void>): void {
    this.#collectors.push(collect);
  }

  /** Every metric's samples, after the collectors ran. Histograms give `_bucket`, `_sum` and `_count` samples. */
  async families(): Promise<MetricFamily[]> {
    for (const collect of this.#collectors) {
      try { await collect(); } catch { /* a collector that fails leaves its gauges as they were */ }
    }
    return [...this.#defs.values()].map((def) => {
      const samples: MetricSample[] = [];
      for (const one of this.#series.get(def.name)?.values() ?? []) {
        if (def.type !== 'histogram') { samples.push({ name: def.name, labels: one.labels, value: one.value }); continue; }
        (def.buckets ?? []).forEach((bound, index) => { samples.push({ name: `${def.name}_bucket`, labels: { ...one.labels, le: number(bound) }, value: one.buckets?.[index] ?? 0 }); });
        samples.push({ name: `${def.name}_bucket`, labels: { ...one.labels, le: '+Inf' }, value: one.value });
        samples.push({ name: `${def.name}_sum`, labels: one.labels, value: one.sum ?? 0 });
        samples.push({ name: `${def.name}_count`, labels: one.labels, value: one.value });
      }
      return { def, samples };
    });
  }

  /** The Prometheus text exposition format (version 0.0.4). */
  async render(): Promise<string> {
    const lines: string[] = [];
    for (const { def, samples } of await this.families()) {
      lines.push(`# HELP ${def.name} ${def.help.replace(/\\/g, '\\\\').replace(/\n/g, '\\n')}`, `# TYPE ${def.name} ${def.type}`);
      for (const sample of samples) {
        const labels = Object.entries(sample.labels).map(([name, value]) => `${name}="${escape(value)}"`).join(',');
        lines.push(`${sample.name}${labels === '' ? '' : `{${labels}}`} ${number(sample.value)}`);
      }
    }
    return `${lines.join('\n')}\n`;
  }
}

/** The hub's telemetry: the registry and the hub's own metrics in it, and the spans of what it does. */
export interface Telemetry {
  readonly registry: MetricsRegistry;
  readonly metrics: HubMetricHandles;
  /**
   * The spans of turns, runs and model calls (`spans.ts`), made only while an exporter listens: an OpenTelemetry trace
   * per turn, a span per run under it (nested as the runs call each other) and one per model call under its run.
   */
  readonly spans: SpanFeed;
}

/** The hub's own metrics, ready to record. */
export interface HubMetricHandles {
  readonly info: Gauge<'version'>;
  readonly runs: Counter<'system' | 'fn' | 'status'>;
  readonly runSeconds: Histogram<'system' | 'status'>;
  readonly modelCalls: Counter<'provider' | 'model' | 'modality' | 'status'>;
  readonly modelCost: Counter<'provider' | 'model'>;
  readonly modelTokens: Counter<'provider' | 'model'>;
  readonly queueDepth: Gauge<'queue'>;
  readonly queueDead: Gauge<'queue'>;
  readonly httpRequests: Counter<'route' | 'method' | 'status'>;
  readonly httpSeconds: Histogram<'route' | 'method'>;
  readonly systemsConnected: Gauge<never>;
  readonly loopDelay: Gauge<'quantile'>;
  readonly events: Counter<'system' | 'status'>;
  readonly eventsDropped: Counter<'system' | 'reason'>;
  readonly consumerLag: Gauge<'kind'>;
  readonly consumersBehind: Gauge<'kind'>;
  readonly jobRuns: Counter<'job' | 'status'>;
  readonly jobSeconds: Histogram<'job'>;
  readonly browsersConnected: Gauge<never>;
  readonly dbBytes: Gauge<never>;
}

/** Make the hub's telemetry: a registry with every `HUB_METRICS` metric defined. */
export function createTelemetry(registry: MetricsRegistry = new MetricsRegistry()): Telemetry {
  const m = HUB_METRICS;
  return {
    registry,
    metrics: {
      info: registry.gauge(m.info), runs: registry.counter(m.runs), runSeconds: registry.histogram(m.runSeconds),
      modelCalls: registry.counter(m.modelCalls), modelCost: registry.counter(m.modelCost), modelTokens: registry.counter(m.modelTokens),
      queueDepth: registry.gauge(m.queueDepth), queueDead: registry.gauge(m.queueDead),
      httpRequests: registry.counter(m.httpRequests), httpSeconds: registry.histogram(m.httpSeconds), systemsConnected: registry.gauge(m.systemsConnected),
      loopDelay: registry.gauge(m.loopDelay), events: registry.counter(m.events), eventsDropped: registry.counter(m.eventsDropped),
      consumerLag: registry.gauge(m.consumerLag), consumersBehind: registry.gauge(m.consumersBehind),
      jobRuns: registry.counter(m.jobRuns), jobSeconds: registry.histogram(m.jobSeconds),
      browsersConnected: registry.gauge(m.browsersConnected), dbBytes: registry.gauge(m.dbBytes),
    },
    spans: new SpanFeed(),
  };
}

/** What an extension adds to send the metrics somewhere: started with the hub, stopped with it. */
export interface MetricsExporter {
  readonly name: string;
  start(telemetry: Telemetry): void | Promise<void>;
  stop?(): void | Promise<void>;
}

/** A log transport an extension adds (Loki, a file elsewhere), made from the hub's settings before the logger. */
export type LogTransportFactory = (settings: HubSettings) => Transport;

/** The route class of a request path: a bounded label (`api`, `link`, `mcp`, `files`, `docs`, `clients`, `auth`, `health`, `extensions`, `app`). */
export function routeClass(path: string): string {
  if (path.startsWith('/api/')) return 'api';
  if (path === '/link' || path.startsWith('/link/')) return 'link';
  if (path.startsWith('/mcp')) return 'mcp';
  if (path.startsWith('/_files')) return 'files';
  if (path.startsWith('/docs')) return 'docs';
  if (path.startsWith('/clients/')) return 'clients';
  if (path.startsWith('/auth/') || path.startsWith('/connect/')) return 'auth';
  if (path === '/healthz' || path === '/readyz') return 'health';
  if (path.startsWith('/extensions/')) return 'extensions';
  return 'app';
}
