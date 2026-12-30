/**
 * The bus, the queue, the scheduler and the reads wired to the hub's metrics (`instrumentHub`, `observeHttp`,
 * `observeJob`): what each event and read becomes in the Prometheus text, with the names and labels of the contract.
 */
import { QualifiedName, RunId, SystemName } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { MemoryEventBus } from '../bus/memory.ts';
import { JobScheduler } from '../jobs/index.ts';
import { memoryLog, settle } from '../testing.ts';
import { createTelemetry } from './index.ts';
import { instrumentHub, observeHttp, observeJob, STARTED_KEPT, STARTED_MAX, type InstrumentDeps } from './instrument.ts';

const FS = QualifiedName.parse('fs/read');
const SAVED = QualifiedName.parse('hub/triage_ticket');

/** A bus, a clock and a queue, instrumented. */
function rig(more: Partial<InstrumentDeps> = {}) {
  const telemetry = createTelemetry();
  const bus = new MemoryEventBus((_event, error) => { throw error; });
  const state = { now: 1_000_000, size: 3, dead: 2, deadCalls: 0 };
  const queue = {
    size: () => Promise.resolve(state.size),
    dead: (limit?: number) => { state.deadCalls += 1; return Promise.resolve(Array.from({ length: Math.min(state.dead, limit ?? 100) }, (_, id) => ({ id: String(id), body: '', error: 'x', at: 0 }))); },
    deadCount: () => Promise.resolve(state.dead),
  };
  const stop = instrumentHub(telemetry, { bus, queue: () => queue, clock: () => state.now, version: '9.9.9', hubFns: new Set(['hub/chat']), ...more });
  return { telemetry, bus, state, queue, stop, render: () => telemetry.registry.render() };
}

const status = (run: string, fn: QualifiedName, value: 'running' | 'done' | 'failed') => ({ run: RunId.parse(run), fn, update: { type: 'status' as const, status: value } });

describe('instrumentHub', () => {
  it('counts settled runs by system, fn and status, and times them from running to settled', async () => {
    const r = rig();
    r.bus.publish('run.update', status('run_a', FS, 'running'));
    await settle();
    r.state.now += 300;
    r.bus.publish('run.update', status('run_a', FS, 'done'));
    // a saved llm fn shares one label; a run that settles without being seen running has no duration
    r.bus.publish('run.update', status('run_b', SAVED, 'failed'));
    const text = await r.render();
    expect(text).toContain('fnloom_info{version="9.9.9"} 1');
    expect(text).toContain('fnloom_runs_total{system="fs",fn="fs/read",status="done"} 1');
    expect(text).toContain('fnloom_runs_total{system="hub",fn="llm:saved",status="failed"} 1');
    expect(text).toContain('fnloom_run_duration_seconds_bucket{system="fs",status="done",le="0.25"} 0');
    expect(text).toContain('fnloom_run_duration_seconds_bucket{system="fs",status="done",le="0.5"} 1');
    expect(text).toContain('fnloom_run_duration_seconds_sum{system="fs",status="done"} 0.3');
    expect(text).not.toContain('fnloom_run_duration_seconds_count{system="hub"');
    r.stop();
  });

  it('counts model calls, their cost and tokens (skipping zero), and systems connected', async () => {
    const r = rig();
    r.bus.publish('model.call', { modality: 'chat', provider: 'openai', model: 'gpt', status: 'done', cost: 0.25, tokens: 120 });
    r.bus.publish('model.call', { modality: 'chat', provider: 'openai', model: 'gpt', status: 'refused', cost: 0, tokens: 0 });
    r.bus.publish('system.status', { system: SystemName.parse('fs'), status: 'connected' });
    r.bus.publish('system.status', { system: SystemName.parse('web'), status: 'connected' });
    r.bus.publish('system.status', { system: SystemName.parse('web'), status: 'disconnected' });
    const text = await r.render();
    expect(text).toContain('fnloom_model_calls_total{provider="openai",model="gpt",modality="chat",status="done"} 1');
    expect(text).toContain('fnloom_model_calls_total{provider="openai",model="gpt",modality="chat",status="refused"} 1');
    expect(text).toContain('fnloom_model_cost_usd_total{provider="openai",model="gpt"} 0.25');
    expect(text).toContain('fnloom_model_tokens_total{provider="openai",model="gpt"} 120');
    expect(text).toContain('fnloom_systems_connected 1');
    r.stop();
  });

  it('reads queue depth and counts dead letters with the queue\'s own count, falling back to reading them', async () => {
    const r = rig();
    expect(await r.render()).toContain('fnloom_queue_dead_letters{queue="work"} 2');
    expect(r.state.deadCalls).toBe(0);
    expect(await r.render()).toContain('fnloom_queue_depth{queue="work"} 3');
    r.stop();
    // a backend that can't count reads up to 1000 dead letters
    const telemetry = createTelemetry();
    let read = 0;
    instrumentHub(telemetry, {
      bus: new MemoryEventBus(() => undefined), clock: () => 0, version: '1', hubFns: new Set(),
      queue: () => ({ size: () => Promise.resolve(0), dead: (limit?: number) => { read = limit ?? 0; return Promise.resolve([{ id: '1', body: '', error: '', at: 0 }]); } }),
    });
    expect(await telemetry.registry.render()).toContain('fnloom_queue_dead_letters{queue="work"} 1');
    expect(read).toBe(1000);
  });

  it('forgets a run start that never settles here after a day, so the map stays bounded', async () => {
    const r = rig();
    r.bus.publish('run.update', status('run_lost', FS, 'running'));
    await settle();
    r.state.now += STARTED_KEPT + 1;
    await r.render();
    // the run settles after all (another hub handed it back): counted, but with no duration from a start long forgotten
    r.bus.publish('run.update', status('run_lost', FS, 'done'));
    const text = await r.render();
    expect(text).toContain('fnloom_runs_total{system="fs",fn="fs/read",status="done"} 1');
    expect(text).not.toContain('fnloom_run_duration_seconds_count{system="fs",status="done"}');
    r.stop();
  });

  it('forgets old run starts when new runs start, with nothing scraping (the public build)', async () => {
    const r = rig();
    r.bus.publish('run.update', status('run_lost', FS, 'running'));
    await settle();
    r.state.now += STARTED_KEPT + 1;
    // no render: the next start prunes
    r.bus.publish('run.update', status('run_new', FS, 'running'));
    await settle();
    r.bus.publish('run.update', status('run_lost', FS, 'done'));
    await settle();
    const text = await r.render();
    expect(text).toContain('fnloom_runs_total{system="fs",fn="fs/read",status="done"} 1');
    expect(text).not.toContain('fnloom_run_duration_seconds_count{system="fs",status="done"}');
    r.stop();
  });

  it('keeps at most STARTED_MAX run starts, dropping the oldest, with nothing scraping', async () => {
    const r = rig();
    for (let i = 0; i <= STARTED_MAX; i++) r.bus.publish('run.update', status(`run_${i}`, FS, 'running'));
    // the first start went when the cap was passed; the last is still timed
    r.bus.publish('run.update', status('run_0', FS, 'done'));
    r.bus.publish('run.update', status(`run_${STARTED_MAX}`, FS, 'failed'));
    await settle();
    const text = await r.render();
    expect(text).not.toContain('fnloom_run_duration_seconds_count{system="fs",status="done"}');
    expect(text).toContain('fnloom_run_duration_seconds_count{system="fs",status="failed"} 1');
    r.stop();
  });

  it('reads the event loop\'s delay, consumers\' lag and the database\'s size when scraped', async () => {
    const consumers = [{ kind: 'system' as const, status: 'running' as const, lag: 4 }, { kind: 'system' as const, status: 'behind' as const, lag: 900 }, { kind: 'hooks' as const, status: 'running' as const }];
    const r = rig({
      loop: () => ({ p50: 1.5, p99: 40, max: 120 }),
      consumers: () => Promise.resolve(consumers),
      dbBytes: () => Promise.resolve(4096),
    });
    const text = await r.render();
    expect(text).toContain('fnloom_event_loop_delay_seconds{quantile="0.5"} 0.0015');
    expect(text).toContain('fnloom_event_loop_delay_seconds{quantile="0.99"} 0.04');
    expect(text).toContain('fnloom_event_loop_delay_seconds{quantile="1"} 0.12');
    expect(text).toContain('fnloom_event_consumer_lag{kind="system"} 900');
    expect(text).toContain('fnloom_event_consumer_lag{kind="hooks"} 0');
    expect(text).toContain('fnloom_event_consumers_behind{kind="system"} 1');
    expect(text).toContain('fnloom_db_bytes 4096');
    // a kind whose consumers all went reads 0, not its last value
    consumers.splice(0);
    expect(await r.render()).toContain('fnloom_event_consumer_lag{kind="system"} 0');
    r.stop();
  });
});

describe('observeHttp', () => {
  it('records requests by route class, a known method or OTHER, and status class', async () => {
    const telemetry = createTelemetry();
    const observe = observeHttp(telemetry);
    observe({ method: 'GET', path: '/api/me', status: 200, ms: 12 });
    observe({ method: 'PROPFIND', path: '/mcp/notes', status: 405, ms: 3 });
    const text = await telemetry.registry.render();
    expect(text).toContain('fnloom_http_requests_total{route="api",method="GET",status="2xx"} 1');
    expect(text).toContain('fnloom_http_requests_total{route="mcp",method="OTHER",status="4xx"} 1');
    expect(text).toContain('fnloom_http_request_duration_seconds_sum{route="api",method="GET"} 0.012');
  });
});

describe('observeJob', () => {
  it('counts each scheduled job run on this hub by how it ended, and times it', async () => {
    const telemetry = createTelemetry();
    let now = 0;
    const jobs = new JobScheduler(memoryLog().log, { clock: () => now, ran: observeJob(telemetry) });
    jobs.add({ name: 'ok.job', every: 60_000, run: () => { now += 2_000; return Promise.resolve(); } });
    jobs.add({ name: 'bad.job', every: 60_000, run: () => Promise.reject(new Error('nope')) });
    await jobs.runNow('ok.job');
    await jobs.runNow('bad.job');
    const text = await telemetry.registry.render();
    expect(text).toContain('fnloom_job_runs_total{job="ok.job",status="done"} 1');
    expect(text).toContain('fnloom_job_runs_total{job="bad.job",status="failed"} 1');
    expect(text).toContain('fnloom_job_duration_seconds_sum{job="ok.job"} 2');
    await jobs.stop();
  });
});
