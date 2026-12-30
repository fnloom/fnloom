/**
 * Spans from the hub's records (`traceHub`): a turn's trace with its runs nested as they called each other and its model
 * calls under their runs, ids every hub derives alike, nothing made while no one listens, and never a run's args.
 */
import { ActorId, ModelCallId, QualifiedName, RunId, SessionId, SystemName, TurnId, type ModelCall, type Run, type Turn } from '@fnloom/core';
import { afterEach, describe, expect, it } from 'vitest';
import { MemoryEventBus } from '../bus/memory.ts';
import { ReadCountingStore, settle, testStore } from '../testing.ts';
import { SpanFeed, spanIdOf, traceHub, traceIdOf, type HubSpan } from './spans.ts';

const ADA = ActorId.parse('act_ada');
const TURN = TurnId.parse('trn_1');
const SESSION = SessionId.parse('ses_1');
const ROOT = RunId.parse('run_root');
const CHILD = RunId.parse('run_child');
const CALL = ModelCallId.parse('mdl_1');

const run = (id: RunId, more: Partial<Run> = {}): Run => ({
  id, fn: QualifiedName.parse('hub/chat'), fnVersion: 'v1', kind: QualifiedName.parse('hub/llm'), system: SystemName.parse('hub'), root: ROOT, turn: TURN, session: SESSION, key: id, actor: ADA, caller: ADA,
  args: { secret: 'the words of the prompt' }, status: 'done', allowed: { cancel: true, pause: false, background: true }, cost: 0.01, totalCost: 0.05, priority: 'interactive', background: false,
  attempt: 1, errors: [], stateChanges: [], createdAt: 1_000, startedAt: 1_010, endedAt: 3_000, ...more,
});

const turn: Turn = {
  id: TURN, session: SESSION, actor: ADA, root: ROOT, status: 'done', cost: 0.05, errors: { max: 3 }, createdAt: 990, endedAt: 3_005,
  user: { id: ADA, name: 'Ada', email: 'ada@example.com', role: 'admin', groups: [], timeZone: 'UTC', locale: 'en-US' },
  time: { now: 990, timeZone: 'UTC', local: '' },
  limits: { priority: 'interactive', priorityFrom: { default: 'hub' }, turn: { cost: 0, time: 600_000 }, budgets: [] },
};

const call: ModelCall = {
  id: CALL, provider: 'openai', model: 'gpt-x', modality: 'chat', units: { modality: 'chat', input: 100, output: 20, cached: 50 }, cost: 0.004, status: 'done',
  sent: 0, received: 0, queued: 5, firstByte: 200, total: 900, startedAt: 1_100, endedAt: 2_000, run: CHILD, turn: TURN, session: SESSION,
};

const stops: Array<() => void> = [];
afterEach(() => { for (const stop of stops.splice(0)) stop(); });

/** A store with a turn of two runs and a model call, traced into a feed. */
async function rig() {
  const store = new ReadCountingStore(await testStore());
  await store.table('turns').insert(turn);
  await store.table('runs').insert(run(ROOT));
  await store.table('runs').insert(run(CHILD, { parent: ROOT, fn: QualifiedName.parse('fs/read'), kind: 'native', system: SystemName.parse('fs'), status: 'failed', outcome: { status: 'failed', error: { message: 'no such file\nmore', class: 'caller' } }, startedAt: 1_050, endedAt: 2_500 }));
  await store.table('modelCalls').insert(call);
  const bus = new MemoryEventBus((_event, error) => { throw error; });
  const feed = new SpanFeed();
  const failures: unknown[] = [];
  stops.push(traceHub(feed, { bus, store: () => store, clock: () => 10_000, failed: (error) => { failures.push(error); } }));
  const settled = (id: RunId, fn: string, status: 'done' | 'failed'): void => {
    bus.publish('run.update', { run: id, fn: QualifiedName.parse(fn), update: { type: 'status', status } });
  };
  return { store, bus, feed, failures, settled };
}

describe('traceHub', () => {
  it('reads nothing and makes no span while no one listens', async () => {
    const r = await rig();
    r.store.reset();
    r.settled(CHILD, 'fs/read', 'failed');
    r.bus.publish('model.call', { call: CALL, modality: 'chat', provider: 'openai', model: 'gpt-x', status: 'done', cost: 0.004, tokens: 120 });
    await settle(10);
    expect([r.store.read('runs'), r.store.read('turns'), r.store.read('modelCalls')]).toEqual([0, 0, 0]);
    // a listener: the same events make spans, reading the rows
    r.feed.subscribe(() => undefined)();
    expect(r.feed.active).toBe(false);
  });

  it('makes a turn\'s trace: runs nested as they called each other, model calls under their run', async () => {
    const r = await rig();
    const spans: HubSpan[] = [];
    stops.push(r.feed.subscribe((span) => { spans.push(span); }));
    r.bus.publish('model.call', { call: CALL, modality: 'chat', provider: 'openai', model: 'gpt-x', status: 'done', cost: 0.004, tokens: 120 });
    r.settled(CHILD, 'fs/read', 'failed');
    r.settled(ROOT, 'hub/chat', 'done');
    // a model call a hook refused has no record: no span
    r.bus.publish('model.call', { modality: 'chat', provider: 'openai', model: 'gpt-x', status: 'refused', cost: 0, tokens: 0 });
    await settle(20);
    expect(r.failures).toEqual([]);
    const trace = traceIdOf(TURN);
    expect(trace).toMatch(/^[0-9a-f]{32}$/);
    const byKind = Object.fromEntries(spans.map((span) => [`${span.kind}:${span.name}`, span]));
    expect(Object.keys(byKind).sort()).toEqual(['model-call:chat gpt-x', 'run:run fs/read', 'run:run hub/chat', 'turn:turn']);
    const turnSpan = byKind['turn:turn'];
    const rootSpan = byKind['run:run hub/chat'];
    const childSpan = byKind['run:run fs/read'];
    const callSpan = byKind['model-call:chat gpt-x'];
    expect(turnSpan).toMatchObject({ traceId: trace, spanId: spanIdOf('turn', TURN), start: 990, end: 3_005, status: 'ok' });
    expect(turnSpan?.parentSpanId).toBeUndefined();
    expect(rootSpan).toMatchObject({ traceId: trace, spanId: spanIdOf('run', ROOT), parentSpanId: spanIdOf('turn', TURN), start: 1_010, end: 3_000 });
    expect(childSpan).toMatchObject({ traceId: trace, parentSpanId: spanIdOf('run', ROOT), status: 'error', message: 'no such file', start: 1_050, end: 2_500 });
    expect(childSpan?.attributes).toMatchObject({ 'fnloom.fn': 'fs/read', 'fnloom.system': 'fs', 'fnloom.status': 'failed', 'enduser.id': ADA, 'fnloom.queued_ms': 50 });
    expect(callSpan).toMatchObject({ traceId: trace, spanId: spanIdOf('model-call', CALL), parentSpanId: spanIdOf('run', CHILD), start: 1_100, end: 2_000, status: 'ok' });
    expect(callSpan?.attributes).toMatchObject({
      'gen_ai.operation.name': 'chat', 'gen_ai.system': 'openai', 'gen_ai.request.model': 'gpt-x', 'gen_ai.usage.input_tokens': 150, 'gen_ai.usage.output_tokens': 20,
      'fnloom.cost_usd': 0.004, 'fnloom.first_byte_ms': 200,
    });
    // never what a run was given or wrote
    expect(JSON.stringify(spans)).not.toContain('the words of the prompt');
  });

  it('names the same trace and span on every hub, and gives the hub\'s own model calls a trace of their own', async () => {
    expect(traceIdOf(TURN)).toBe(traceIdOf(TurnId.parse('trn_1')));
    expect(spanIdOf('run', ROOT)).toMatch(/^[0-9a-f]{16}$/);
    expect(spanIdOf('run', ROOT)).not.toBe(spanIdOf('model-call', ROOT));
    const r = await rig();
    const { run: _run, turn: _turn, session: _session, ...unowned } = call;
    const own: ModelCall = { ...unowned, id: ModelCallId.parse('mdl_own'), purpose: 'index', modality: 'embed', units: { modality: 'embed', texts: 3, characters: 90, dimensions: 8 } };
    await r.store.table('modelCalls').insert(own);
    const spans: HubSpan[] = [];
    stops.push(r.feed.subscribe((span) => { spans.push(span); }));
    r.bus.publish('model.call', { call: own.id, modality: 'embed', provider: 'openai', model: 'gpt-x', status: 'done', cost: 0, tokens: 0 });
    await settle(10);
    expect(spans).toHaveLength(1);
    expect(spans[0]).toMatchObject({ name: 'embeddings gpt-x', traceId: traceIdOf('call:mdl_own'), attributes: { 'fnloom.purpose': 'index' } });
    expect(spans[0]?.parentSpanId).toBeUndefined();
  });
});
