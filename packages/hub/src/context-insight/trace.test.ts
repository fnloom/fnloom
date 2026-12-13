/**
 * The context tracer on a real store (`trace.ts`): a test searches (judged or not, kept to a group), crawls from the
 * kept hits through the real decider, and explains each decision, streaming every step and saving the whole trace; a
 * test that fails is saved as failed; a real search's and crawl's traces are saved from their pages and steps; saved
 * traces are listed by turn, run, chat, kind and group, paged with an exact cursor, and pruned past their keeping.
 */
import { ActorId, ContextTraceArgs, ContextTraceId, FnSearchHit, ModelCallId, QualifiedName, RunId, SessionId, TurnId, type ContextChoice, type ContextTrace, type FnSearchPage, type FnSearchQuery, type ModelCall, type ModelRoleView } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { openScope } from '../access/index.ts';
import { TestCatalog } from '../execution/testing.ts';
import { HubDecider } from '../models/decide.ts';
import { memoryLog, RecordingBus, testStore } from '../testing.ts';
import { ContextTracer, nodeId, subtreeOf, summaryOf, TRACE_PURPOSE, TraceBuilder } from './trace.ts';

const ADA = ActorId.parse('act_ada');
const BOB = ActorId.parse('act_bob');
const NOW = 1_000_000;
const DAY = 86_400_000;
const q = (name: string): QualifiedName => QualifiedName.parse(name);

/** A catalog of `fs/` context, each 100 tokens, with the choices given. */
function graph(items: Record<string, { choices?: Record<string, string> }>): TestCatalog {
  const catalog = new TestCatalog();
  for (const [local, item] of Object.entries(items)) {
    const name = q(`fs/${local}`);
    catalog.contexts.set(name, 'x'.repeat(400));
    catalog.contextDecls.set(name, { imports: [], choices: Object.entries(item.choices ?? {}).map(([to, when]): ContextChoice => ({ to: q(`fs/${to}`), when })) });
  }
  return catalog;
}

/** The real decider over a gateway answering each `Load fs/x` question with the probability given (0 otherwise). */
function decider(yes: Record<string, number>, resolved: ModelRoleView['resolved'] | null) {
  let n = 0;
  const role: ModelRoleView = { role: 'decide', from: 'setting', choice: { role: 'decide', model: { model: 'judge' }, threshold: 0.5 }, ...(resolved === null ? {} : { resolved }) };
  return new HubDecider({
    roles: { get: () => Promise.resolve(role), resolveModel: () => Promise.resolve({ problem: 'not here' }) },
    llm: {
      models: () => Promise.resolve([]),
      decide: (input) => {
        n += 1;
        const answers = Object.fromEntries(Object.entries(input.questions).map(([key, question]) => {
          const target = /^Load (\S+)/.exec(question.instructions)?.[1] ?? '';
          return [key, { type: 'predicate' as const, probability: yes[target] ?? 0 }];
        }));
        return Promise.resolve({ value: { answers, model: 'judge' }, call: ModelCallId.parse(`mdl_crawl${String(n)}`), cost: 0.02, model: 'judge' });
      },
    },
  });
}

const hit = (name: string, description = `About ${name}.`): FnSearchHit => FnSearchHit.parse({ item: 'context', name: q(name), system: 'fs', description, available: true });

/** A stand-in holding only the members the code under test uses. */
function standIn<T>(value: unknown): T {
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- a fake with only the members the tracer reads and calls
  return value as T;
}

/** Text holding these words, where a matcher sits inside an expected object. */
const containing = (text: string): unknown => expect.stringContaining(text);

const modelCall = (id: string, cost: number): ModelCall => ({
  id: ModelCallId.parse(id), provider: 'p', model: 'judge', modality: 'chat', units: { modality: 'chat', input: 10, output: 5 }, cost, status: 'done', sent: 0, received: 0,
  queued: 3, total: 40, startedAt: 1, fn: q('hub/ctx_trace'), purpose: TRACE_PURPOSE,
});

interface Options {
  readonly yes?: Record<string, number>;
  readonly noDecideModel?: boolean;
  readonly explain?: boolean;
  readonly reasons?: ReadonlyArray<{ key: string; reason: string }>;
}

async function rig(options: Options = {}) {
  const store = await testStore();
  const bus = new RecordingBus();
  let n = 0;
  const catalog = graph({ guide: { choices: { deep: 'the task goes deep', shallow: 'the task stays shallow' } }, deep: {}, shallow: {}, other: {} });
  for (const record of await Promise.all(['fs/guide', 'fs/other'].map((name) => catalog.context(q(name))))) if (record !== undefined) await store.table('context').put(record);
  await store.table('modelCalls').insert(modelCall('mdl_judge', 0.06));
  const searches: Array<{ query: FnSearchQuery; decide: boolean }> = [];
  const chats: unknown[] = [];
  const groups = [{ id: 'shared' }, { id: 'grp_hr', parent: 'shared' }, { id: 'grp_hr_pay', parent: 'grp_hr' }, { id: 'documents' }];
  const tracer = new ContextTracer({
    store, clock: () => NOW, log: memoryLog().log, random: () => String(++n), bus, days: 14,
    catalog: () => catalog,
    decider: () => decider(options.yes ?? { 'fs/deep': 0.9 }, options.noDecideModel === true ? null : { model: 'judge', provider: 'ollama' }),
    search: () => standIn({
      search: (query: FnSearchQuery, asker: { decide?: boolean }) => {
        searches.push({ query, decide: asker.decide === true });
        const all: FnSearchPage = { items: [hit('fs/guide'), hit('fs/other'), hit('fs/gone')] };
        return Promise.resolve(asker.decide === true
          ? { items: [hit('fs/guide')], filtered: [{ item: 'context', by: 'decision', dropped: [{ name: q('fs/other'), note: 'off topic' }, { name: q('fs/gone') }], calls: [ModelCallId.parse('mdl_judge'), ModelCallId.parse('mdl_missing')] }] }
          : all);
      },
    }),
    access: (actor) => Promise.resolve(openScope(actor)),
    owners: () => standIn({ tree: () => Promise.resolve({ groups }) }),
    llm: () => ({
      chat: (request: unknown) => {
        chats.push(request);
        return Promise.resolve({ call: ModelCallId.parse('mdl_explain'), model: 'writer', cost: 0.01, value: JSON.stringify({ reasons: options.reasons ?? [] }) });
      },
    }),
    explainModel: () => Promise.resolve(options.explain === false ? undefined : standIn({ model: 'writer', provider: 'openrouter' })),
  });
  return { store, bus, tracer, searches, chats };
}

describe('a context test', () => {
  it('searches, judges, crawls from the kept hits and explains each decision, streaming every step and saving the trace', async () => {
    const reasons = [{ key: 'hit:fs/guide', reason: '  It is the guide.  ' }, { key: '1:fs/guide>fs/deep', reason: 'It goes deep.' }, { key: 'nope', reason: 'Not a decision.' }, { key: '1:fs/guide>fs/shallow', reason: ' ' }];
    const { store, bus, tracer, searches, chats } = await rig({ reasons });
    const trace = await tracer.test(ContextTraceArgs.parse({ text: '  how deep  ', judge: true, crawl: { maxDepth: 3, maxDecisions: 50, maxTokens: 4000 }, explain: true, label: 'Deep' }), { actor: ADA, admin: false }, new AbortController().signal);
    expect(trace).toMatchObject({ kind: 'test', status: 'done', by: ADA, text: '  how deep  ', label: 'Deep', explained: true, explainCost: 0.01, until: NOW + 14 * DAY });
    // the search, once as is and once judged
    expect(searches.map((one) => one.decide)).toEqual([false, true]);
    expect(trace.search?.judged).toBe(true);
    expect(trace.search?.cost).toBeCloseTo(0.06);
    expect(trace.search?.hits.map((one) => [one.hit.name, one.kept, one.note])).toEqual([['fs/guide', true, undefined], ['fs/other', false, 'off topic'], ['fs/gone', false, undefined]]);
    // a hit with a record has its group; the judging call's cost is split over the hits
    expect(trace.search?.hits[0]?.group).toBeDefined();
    expect(trace.search?.hits[2]?.group).toBeUndefined();
    expect((trace.search?.hits ?? []).reduce((sum, one) => sum + (one.cost ?? 0), 0)).toBeCloseTo(0.06);
    expect(trace.search?.hits[0]?.reason).toBe('It is the guide.');
    // the crawl from the kept hit: the guide loaded, deep taken by its question, shallow declined
    expect(trace.crawl).toMatchObject({ starts: ['fs/guide'], stop: { reason: 'complete' }, threshold: 0.5, model: 'judge', decisions: 2 });
    expect(trace.crawl?.cost).toBeCloseTo(0.02);
    const nodes = Object.fromEntries(trace.nodes.map((node) => [node.id, node]));
    expect(nodes['0:>fs/guide']).toMatchObject({ name: 'fs/guide', loaded: true, via: 'start', tokens: 100 });
    expect(nodes['1:fs/guide>fs/deep']).toMatchObject({ loaded: true, via: 'choice', probability: 0.9, threshold: 0.5, choice: 'the task goes deep', call: 'mdl_crawl1', reason: 'It goes deep.' });
    expect(nodes['1:fs/guide>fs/deep']?.question).toContain('fs/deep');
    expect(nodes['1:fs/guide>fs/deep']?.cost).toBeCloseTo(0.01, 1);
    expect(nodes['1:fs/guide>fs/shallow']).toMatchObject({ loaded: false, skipped: 'declined', probability: 0, via: 'choice', from: 'fs/guide' });
    expect(nodes['1:fs/guide>fs/shallow']?.reason).toBeUndefined();
    expect(trace.tokens).toBe(200);
    // the calls: the judging one with its record's times, the crawl's, and the explaining one
    expect(trace.calls.map((call) => [call.call, call.part])).toEqual([['mdl_judge', 'judge'], ['mdl_crawl1', 'crawl'], ['mdl_explain', 'explain']]);
    expect(trace.calls[0]).toMatchObject({ model: 'judge', queued: 3, ms: 40, questions: 3 });
    expect(trace.cost).toBeCloseTo(0.09);
    // the explaining call: one line per decision, as the person, attributed as trace work
    expect(chats).toHaveLength(1);
    expect(JSON.stringify(chats[0])).toContain('Search hit fs/other');
    // streamed: hits, calls, nodes, reasons, and the whole trace at the end
    const kinds = bus.of('ctx.trace.step').map((one) => one.step.kind);
    expect(kinds.filter((kind) => kind === 'hit')).toHaveLength(3);
    expect(kinds).toContain('node');
    expect(kinds.filter((kind) => kind === 'reason')).toHaveLength(2);
    expect(kinds.at(-1)).toBe('done');
    expect(bus.of('ctx.trace.step').every((one) => one.by === ADA && one.trace === trace.id)).toBe(true);
    expect(await store.table('contextTraces').get(trace.id)).toMatchObject({ status: 'done', explained: true });
  });

  it('keeps a search to a group and those under it, or the group alone, and crawls from the start it is given', async () => {
    const { tracer, searches } = await rig();
    await tracer.test(ContextTraceArgs.parse({ text: 'pay', group: 'grp_hr' }), { actor: ADA, admin: true }, new AbortController().signal);
    expect(searches[0]?.query.filters).toEqual([{ field: 'group', op: 'in', values: ['grp_hr', 'grp_hr_pay'] }]);
    const alone = await tracer.test(ContextTraceArgs.parse({ text: 'pay', group: 'grp_hr', justThisGroup: true }), { actor: ADA, admin: true }, new AbortController().signal);
    expect(searches[1]?.query.filters).toEqual([{ field: 'group', op: 'in', values: ['grp_hr'] }]);
    expect(alone).toMatchObject({ group: 'grp_hr', justThisGroup: true, status: 'done' });
    // not judged: every hit kept, no cost per hit
    expect(alone.search?.judged).toBe(false);
    expect(alone.search?.hits.every((one) => one.kept && one.cost === undefined)).toBe(true);
    // a crawl from a start of its own, with no text: no search, the default guidance
    const crawled = await tracer.test(ContextTraceArgs.parse({ start: ['fs/guide'], crawl: {} }), { actor: BOB, admin: false }, new AbortController().signal);
    expect(searches).toHaveLength(2);
    expect(crawled.search).toBeUndefined();
    expect(crawled.nodes.map((node) => node.name)).toEqual(['fs/guide', 'fs/shallow', 'fs/deep']);
    // explain with nothing decided asks nothing
    const nothing = await tracer.test(ContextTraceArgs.parse({ start: ['fs/other'], crawl: {}, explain: true }), { actor: BOB, admin: false }, new AbortController().signal);
    expect(nothing).toMatchObject({ status: 'done' });
    expect(nothing.explained).toBeUndefined();
  });

  it('lets only an admin test as another person, and saves a failing test as failed with why', async () => {
    const { tracer, store } = await rig({ noDecideModel: true });
    await expect(tracer.test(ContextTraceArgs.parse({ text: 'x', asPerson: BOB }), { actor: ADA, admin: false }, new AbortController().signal)).rejects.toThrow('only an admin');
    const failed = await tracer.test(ContextTraceArgs.parse({ start: ['fs/guide'], crawl: {}, asPerson: BOB }), { actor: ADA, admin: true }, new AbortController().signal);
    expect(failed).toMatchObject({ status: 'failed', asPerson: BOB, error: containing('No decision model') });
    expect(await store.table('contextTraces').get(failed.id)).toMatchObject({ status: 'failed' });
    const noWriter = await rig({ explain: false });
    const unexplained = await noWriter.tracer.test(ContextTraceArgs.parse({ text: 'deep', judge: true, explain: true }), { actor: ADA, admin: false }, new AbortController().signal);
    expect(unexplained).toMatchObject({ status: 'failed', error: containing('Explain needs a model') });
  });
});

describe('real searches and crawls', () => {
  it('saves a real search’s kept hits and what the decision dropped, with what judging cost', async () => {
    const { tracer, store } = await rig();
    const where = { run: RunId.parse('run_1'), session: SessionId.parse('ses_1'), turn: TurnId.parse('trn_1'), text: 'pay' };
    const page: FnSearchPage = {
      items: [hit('fs/guide'), { ...hit('fs/read'), item: 'fn' }],
      filtered: [{ item: 'context', by: 'decision', dropped: [{ name: q('hr/old'), note: 'stale' }, { name: q('hr/older') }], calls: [ModelCallId.parse('mdl_judge')] }],
    };
    const trace = await tracer.realSearch(ADA, where, page);
    expect(trace).toMatchObject({ kind: 'search', status: 'done', run: 'run_1', session: 'ses_1', turn: 'trn_1', text: 'pay' });
    expect(trace.search?.hits.map((one) => [one.hit.name, one.hit.system, one.kept, one.note])).toEqual([['fs/guide', 'fs', true, undefined], ['hr/old', 'hr', false, 'stale'], ['hr/older', 'hr', false, undefined]]);
    expect(trace.search).toMatchObject({ judged: true, cost: 0.06 });
    expect(trace.calls).toEqual([expect.objectContaining({ call: 'mdl_judge', part: 'judge', questions: 2 })]);
    expect(await store.table('contextTraces').get(trace.id)).toBeDefined();
    const unjudged = await tracer.realSearch(ADA, { run: RunId.parse('run_2'), text: 'x' }, { items: [] });
    expect(unjudged.search).toMatchObject({ hits: [], judged: false, cost: 0 });
    expect(unjudged.session).toBeUndefined();
  });

  it('builds a real crawl’s trace from its steps, ready to fill', async () => {
    const { tracer } = await rig();
    const built = tracer.realCrawl(ADA, { run: RunId.parse('run_1'), text: 'deep' });
    expect(built.trace).toMatchObject({ kind: 'crawl', status: 'running', run: 'run_1', text: 'deep', by: ADA });
    expect(built.trace.session).toBeUndefined();
  });
});

describe('a trace builder', () => {
  it('records a reason on a node or hit, and finishes done or failed', () => {
    let now = 10;
    const bus = new RecordingBus();
    const built = new TraceBuilder({ id: ContextTraceId.parse('ctr_1'), kind: 'test', by: ADA, clock: () => now, days: 1, bus });
    built.trace.search = { hits: [{ hit: hit('fs/a'), kept: true }], judged: true, ms: 0, cost: 0 };
    built.reason('hit:fs/a', 'Because.');
    built.reason('0:>fs/none', 'Nobody.');
    expect(built.trace.search.hits[0]?.reason).toBe('Because.');
    now = 25;
    const failed = built.finish('it broke');
    expect(failed).toMatchObject({ status: 'failed', error: 'it broke', ms: 15 });
    expect(bus.of('ctx.trace.step').map((one) => one.step.kind)).toEqual(['reason', 'reason', 'done']);
    // without a bus nothing streams
    const quiet = new TraceBuilder({ id: ContextTraceId.parse('ctr_2'), kind: 'test', by: ADA, clock: () => 0, days: 1 });
    quiet.hits([{ hit: hit('fs/a'), kept: true }]);
    expect(quiet.finish()).toMatchObject({ status: 'done', ms: 0 });
  });

  it('sums up a trace for a list, and names nodes by level, origin and item', () => {
    const trace = standIn<ContextTrace>({
      id: ContextTraceId.parse('ctr_1'), kind: 'crawl', status: 'done', by: ADA, group: 'shared', text: 'x', run: RunId.parse('run_1'), cost: 0.1, tokens: 40, ms: 5, at: 1, until: 2,
      calls: [], nodes: [{ id: 'a', loaded: true }, { id: 'b', loaded: false }],
      search: { hits: [{ kept: true }, { kept: false }], judged: true, ms: 0, cost: 0 },
      crawl: { stop: { reason: 'max-tokens' } },
    });
    expect(summaryOf(trace)).toEqual({ id: 'ctr_1', kind: 'crawl', status: 'done', by: ADA, group: 'shared', text: 'x', run: 'run_1', stop: 'max-tokens', cost: 0.1, tokens: 40, ms: 5, at: 1, hits: 2, kept: 1, loaded: 1 });
    expect(summaryOf({ ...trace, search: undefined, crawl: undefined, nodes: [] })).toMatchObject({ hits: 0, kept: 0, loaded: 0 });
    expect(nodeId(2, 'fs/a', 'fs/b')).toBe('2:fs/a>fs/b');
    expect(nodeId(0, undefined, 'fs/b')).toBe('0:>fs/b');
    expect([...subtreeOf('a', [{ id: 'c', parent: 'b' }, { id: 'b', parent: 'a' }, { id: 'd' }])]).toEqual(['a', 'b', 'c']);
  });
});

describe('saved traces', () => {
  async function saved() {
    const r = await rig();
    const save = (id: string, fields: Partial<ContextTrace>) => r.store.table('contextTraces').put({
      id: ContextTraceId.parse(id), kind: 'search', status: 'done', by: ADA, nodes: [], calls: [], cost: 0, tokens: 0, ms: 0, at: 1, until: NOW + DAY, ...fields,
    });
    await save('ctr_a', { turn: TurnId.parse('trn_1'), run: RunId.parse('run_1'), at: 5, group: 'shared' });
    await save('ctr_b', { run: RunId.parse('run_1'), session: SessionId.parse('ses_1'), at: 4, kind: 'crawl', group: 'grp_hr' });
    await save('ctr_c', { session: SessionId.parse('ses_1'), at: 3, group: 'documents', until: NOW - 1 });
    await save('ctr_d', { at: 2, group: 'grp_hr_pay', until: NOW - 2 });
    return r;
  }
  const all = () => Promise.resolve(true);
  const ids = (page: { items: ReadonlyArray<{ id: string }> }) => page.items.map((one) => one.id);

  it('lists by turn, run, chat, kind and group, newest first, only what the person may read', async () => {
    const { tracer } = await saved();
    const who = { actor: ADA, admin: false };
    expect(ids(await tracer.list({ turn: TurnId.parse('trn_1') }, who, all))).toEqual(['ctr_a']);
    expect(ids(await tracer.list({ run: RunId.parse('run_1') }, who, all))).toEqual(['ctr_a', 'ctr_b']);
    expect(ids(await tracer.list({ session: SessionId.parse('ses_1') }, who, all))).toEqual(['ctr_b', 'ctr_c']);
    expect(ids(await tracer.list({ kind: 'crawl' }, who, all))).toEqual(['ctr_b']);
    expect(ids(await tracer.list({ group: 'grp_hr' }, who, all))).toEqual(['ctr_b', 'ctr_d']);
    expect(ids(await tracer.list({ group: 'grp_hr', justThisGroup: true }, who, all))).toEqual(['ctr_b']);
    expect(ids(await tracer.list({}, who, (trace) => Promise.resolve(trace.kind === 'search')))).toEqual(['ctr_a', 'ctr_c', 'ctr_d']);
  });

  it('pages with an exact cursor, refuses one it never gave, and prunes traces past their keeping', async () => {
    const { tracer, store } = await saved();
    const who = { actor: ADA, admin: false };
    const first = await tracer.list({ limit: 3 }, who, all);
    expect(ids(first)).toEqual(['ctr_a', 'ctr_b', 'ctr_c']);
    const next = await tracer.list({ limit: 3, cursor: first.cursor }, who, all);
    expect(ids(next)).toEqual(['ctr_d']);
    expect(next.cursor).toBeUndefined();
    await expect(tracer.list({ cursor: 'nonsense' }, who, all)).rejects.toMatchObject({ status: 400 });
    await expect(tracer.list({ cursor: '-1:x' }, who, all)).rejects.toMatchObject({ status: 400 });
    expect(await tracer.prune()).toBe(2);
    expect((await store.table('contextTraces').find({ limit: 10 })).items.map((one) => one.id).sort()).toEqual(['ctr_a', 'ctr_b']);
  });
});
