/**
 * The hub fns' refusals and edges, called straight through `HubFns` over fakes (a fixture catalog, sharing, the fns
 * module) and a test store: examples for the person, a context search saved as a trace, fns named in no spelling the
 * hub knows, a saved fn's save, removal and "runs go ahead" refused for a kind that isn't the caller's, the hub's own
 * fns or a catalog refusal; `hub/system_calls` never called; `hub/ask_user` without its run or with a failed answer;
 * a person named twice in a chat; undoing a save or a removal that the catalog refuses, or that has nothing left.
 */
import { ActorId, FnDecl, IDS, Json, mintId, noFnStats, QualifiedName, SystemName, type FnRecord, type ImportReport, type KindRecord, type OutcomeWire, type RunId, type SearchFiltered, type SessionId } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { openScope } from '../access/index.ts';
import { writeItemVersions } from '../catalog/versions.ts';
import { fnDecl, makeRun } from '../chat/testing.ts';
import { RunRefused } from '../execution/errors.ts';
import { HubFns, type HubUndoCtx } from '../execution/executors.ts';
import type { ExecutionJob } from '../execution/ports.ts';
import type { HubStore } from '../store/index.ts';
import { testStore } from '../testing.ts';
import { askedPerson, NOT_ASKABLE, registerHubFns, undoRemove, undoSave, UNDECLARED_CHANGE, type HubFnDeps } from './hub-fns.ts';

/** Matchers typed as the values they stand for, so they sit in expected objects. */
const containing = (text: string): unknown => expect.stringContaining(text);

const ADA = ActorId.parse('act_ada');
const BEN = ActorId.parse('act_ben');
const SAM1 = ActorId.parse('act_sam1');
const SAM2 = ActorId.parse('act_sam2');
const INPUT = SystemName.parse('input');
const FORM = QualifiedName.parse('input/form');
const PROJECT = QualifiedName.parse('input/project');
const KIND: KindRecord = { name: FORM, system: INPUT, decl: { name: 'form', description: 'A form.', applicability: 'Forms.', payload: { name: 'any' }, approveChanges: false } };

/** A catalog record. */
function record(name: QualifiedName, decl: Partial<FnDecl>, origin: FnRecord['origin'] = 'runtime'): FnRecord {
  const [system = 'hub', local = 'x'] = name.split('/');
  return { name, system: SystemName.parse(system), decl: fnDecl({ name: local, ...decl }), version: 'v1', origin, available: true, paused: false, disabled: false, stats: noFnStats(), updatedAt: 0 };
}

/** The hub fns over fakes; `refuse` makes the catalog refuse declares and removes. */
async function world(options: { records?: FnRecord[]; refuse?: string[]; owner?: ActorId; answer?: { ok: true; value: Json } | { ok: false; error: { class: 'caller'; message: string } } } = {}) {
  const store = await testStore();
  for (const [id, name, email] of [[ADA, 'Ada', 'ada@example.com'], [BEN, 'Ben', 'ben@example.com'], [SAM1, 'Sam', 'sam1@example.com'], [SAM2, 'Sam', 'sam2@example.com']] as const) {
    await store.table('actors').insert({ id, kind: 'user', name, about: '', email, role: id === ADA ? 'admin' : 'member', createdAt: 0, disabled: false });
  }
  const records = new Map((options.records ?? []).map((one) => [one.name, one]));
  const report = (name: string): ImportReport => ({ added: [], updated: [], removed: [], refused: options.refuse === undefined ? [] : [{ name, problems: options.refuse }] });
  const examples: unknown[] = [];
  const traces: unknown[] = [];
  const bumps: Array<{ what: string; names: readonly string[] }> = [];
  const filtered: SearchFiltered[] = [];
  const deps: HubFnDeps = {
    store: () => store,
    catalog: () => ({
      fn: (name) => Promise.resolve(records.get(name)), fns: () => Promise.resolve([...records.values()]), availability: () => Promise.resolve(true),
      context: () => Promise.resolve(undefined), type: () => Promise.resolve(undefined), kind: (name) => Promise.resolve(name === FORM ? KIND : undefined),
      declare: (_system, decl) => Promise.resolve(report(decl.name)), remove: (_system, name) => Promise.resolve(report(name)),
    }),
    search: () => ({ search: () => Promise.resolve([]) }),
    sessions: () => ({ load: () => Promise.reject(new Error('no loads')) }),
    handlers: () => ({ askPerson: () => Promise.resolve(options.answer ?? { ok: true, value: { answer: 'yes' } }) }),
    access: (actor) => Promise.resolve(openScope(actor)),
    sharing: () => ({ sharing: () => Promise.resolve({ owner: options.owner ?? ADA, visibility: 'private', with: [] }), own: () => Promise.reject(new Error('no sharing')) }),
    fns: () => ({
      search: { search: (query) => Promise.resolve({ items: (query.items ?? []).includes('context') ? [{ item: 'context', name: QualifiedName.parse('fs/guide'), system: SystemName.parse('fs'), description: 'A guide.', available: true }] : [], ...(filtered.length === 0 ? {} : { filtered }) }) },
      examples: {
        sync: () => Promise.resolve(), patch: () => Promise.reject(new Error('no patches')), forPrompt: () => Promise.resolve([]),
        page: (query, asker) => { examples.push({ query, actor: asker.actor }); return Promise.resolve({ fn: QualifiedName.parse(query.fn), items: [], total: 0 }); },
      },
    }),
    views: () => ({ view: () => Promise.reject(new Error('no views')) }),
    facts: () => ({ registry: (names) => Promise.resolve(new Map(names.map((name) => [name, name === 'input/ask' ? [{ thing: 'fns' as const, action: 'create' as const, kind: FORM }, { thing: 'fns' as const, action: 'update' as const, kind: FORM }, { thing: 'fns' as const, action: 'remove' as const, kind: FORM }] : []]))) }),
    decider: () => ({ model: () => Promise.reject(new Error('no decider')), ask: () => Promise.reject(new Error('no decider')) }),
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the hub fns call only these of the insight
    insight: () => ({
      tracer: { realSearch: (actor: ActorId, at: unknown) => { traces.push({ actor, at }); return Promise.resolve(); } },
      usage: { bump: (what: string, names: readonly string[]) => { bumps.push({ what, names }); return Promise.resolve(); } },
    }) as unknown as ReturnType<NonNullable<HubFnDeps['insight']>>,
  };
  const fns = new HubFns();
  registerHubFns(fns, deps);
  // the system's run that calls the hub fn (the parent), and the call
  const parent = mintId('run');
  await store.table('runs').insert(makeRun({ id: parent, fn: QualifiedName.parse('input/ask'), turn: IDS.turn.parse('trn_1'), actor: ADA, status: 'running' }));
  const call = (fn: string, args: Json, options2: { parent?: RunId; user?: ActorId; role?: string; run?: RunId; session?: SessionId } = {}): Promise<OutcomeWire> => {
    const id = options2.run ?? mintId('run');
    const user = { id: options2.user ?? ADA, name: 'Ada', email: 'ada@example.com', role: options2.role ?? 'admin', groups: [], timeZone: 'UTC', locale: 'en' };
    return fns.execute(
      // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the fns read only the run and its request
      { run: { id, fn: QualifiedName.parse(`hub/${fn}`) }, request: { args, run: { id, user, caller: user.id, turn: IDS.turn.parse('trn_1'), time: { now: 5 }, ...(options2.parent === undefined ? {} : { parent: options2.parent }), ...(options2.session === undefined ? {} : { session: options2.session }) } } } as unknown as ExecutionJob,
      new AbortController().signal,
    );
  };
  return { store, fns, call, parent, examples, traces, bumps, filtered };
}

const failedWith = (outcome: OutcomeWire): { code?: string | undefined; message: string } | undefined => (outcome.status === 'failed' ? { code: outcome.error.code, message: outcome.error.message } : undefined);

describe('hub/fns_examples and the searches', () => {
  it('pages a fn\'s examples for the run\'s person', async () => {
    const w = await world();
    expect(await w.call('fns_examples', { fn: 'fs/read', limit: 2 }, { user: BEN, role: 'member' })).toMatchObject({ status: 'done', result: { fn: 'fs/read', items: [], total: 0 } });
    expect(w.examples).toEqual([{ query: { fn: 'fs/read', limit: 2 }, actor: BEN }]);
  });

  it('saves a context search as a trace and counts its hits as searched', async () => {
    const w = await world();
    expect(await w.call('ctx_search', { text: 'files' })).toMatchObject({ status: 'done', result: { items: [{ name: 'fs/guide' }] } });
    expect(w.traces).toMatchObject([{ actor: ADA, at: { text: 'files' } }]);
    expect(w.bumps).toEqual([{ what: 'searched', names: ['fs/guide'] }]);
    // a fn search is no context search: nothing traced
    await w.call('fns_search', { text: 'files' });
    expect(w.traces).toHaveLength(1);
  });

  it('says which names mean no fn when fns are asked for by name', async () => {
    const w = await world();
    const found = await w.call('fns_search', { names: ['nowhere_at_all'] });
    expect(found).toMatchObject({ status: 'done', result: { items: [], missing: { names: ['nowhere_at_all'] } } });
  });

  it('refuses fns_get of a fn that isn\'t there', async () => {
    const w = await world();
    expect(await w.call('fns_get', { fn: 'input/nothing' })).toMatchObject({ status: 'invalid-input' });
  });
});

describe('a saved fn\'s save, removal and runs', () => {
  it('refuses a save under a kind that isn\'t a name, over the system\'s own fn, and passes a catalog refusal on', async () => {
    const own = await world({ records: [record(PROJECT, {}, 'contract')] });
    expect(await own.call('fns_save', { kind: 'not a name', name: 'project', description: 'x', payload: {} }, { parent: own.parent })).toMatchObject({ status: 'invalid-input' });
    expect(failedWith(await own.call('fns_save', { kind: FORM, name: 'project', description: 'x', payload: {}, replace: true }, { parent: own.parent }))).toMatchObject({ code: 'fn-taken', message: containing('own fns') });
    const refused = await world({ refuse: ['bad payload'] });
    const outcome = await refused.call('fns_save', { kind: FORM, name: 'project', description: 'x', payload: {} }, { parent: refused.parent });
    expect(outcome).toMatchObject({ status: 'invalid-input', invalid: { problems: [{ message: 'bad payload' }] } });
    const silent = await world({ refuse: [] });
    expect(await silent.call('fns_save', { kind: FORM, name: 'project', description: 'x', payload: {} }, { parent: silent.parent })).toMatchObject({ status: 'invalid-input', invalid: { problems: [{ message: 'input/project was refused' }] } });
  });

  it('refuses a removal of a fn that isn\'t there, of another kind\'s system, of the system\'s own fn, and passes a catalog refusal on', async () => {
    const saved = record(PROJECT, { kind: FORM });
    const w = await world({ records: [saved, record(QualifiedName.parse('input/native'), {}, 'contract'), record(QualifiedName.parse('input/own'), { kind: FORM }, 'contract')] });
    expect(await w.call('fns_remove', { fn: 'input/nothing' }, { parent: w.parent })).toMatchObject({ status: 'invalid-input' });
    expect(failedWith(await w.call('fns_remove', { fn: 'input/native' }, { parent: w.parent }))?.code).toBe('not-your-kind');
    expect(failedWith(await w.call('fns_remove', { fn: PROJECT }))?.code).toBe('not-your-kind');
    expect(failedWith(await w.call('fns_remove', { fn: 'input/own' }, { parent: w.parent }))?.code).toBe('not-saved');
    const refused = await world({ records: [saved], refuse: ['others call it'] });
    expect(failedWith(await refused.call('fns_remove', { fn: PROJECT }, { parent: refused.parent }))).toEqual({ code: 'refused', message: 'others call it' });
  });

  it('refuses "runs go ahead" for a fn that isn\'t there, of another kind\'s system, or the system\'s own', async () => {
    const w = await world({ records: [record(PROJECT, { kind: FORM }), record(QualifiedName.parse('input/native'), {}, 'contract'), record(QualifiedName.parse('input/own'), { kind: FORM }, 'contract')] });
    expect(await w.call('fns_allow_runs', { fn: 'input/nothing', allow: true }, { parent: w.parent })).toMatchObject({ status: 'invalid-input' });
    expect(failedWith(await w.call('fns_allow_runs', { fn: 'input/native', allow: true }, { parent: w.parent }))?.code).toBe('not-your-kind');
    expect(failedWith(await w.call('fns_allow_runs', { fn: 'input/own', allow: true }, { parent: w.parent }))?.code).toBe('not-saved');
    // the fn's own system, for its owner: allowed, recorded as the owner's yielding policy
    expect(await w.call('fns_allow_runs', { fn: PROJECT, allow: true }, { parent: w.parent })).toEqual({ status: 'done', result: { fn: PROJECT, allowed: true }, undo: { fn: PROJECT, allowed: false } });
    expect((await w.store.table('policies').find({ limit: 5 })).items).toMatchObject([{ subject: { actor: ADA }, target: { via: PROJECT }, yields: true }]);
  });

  it('never runs hub/system_calls itself', async () => {
    const w = await world();
    expect(failedWith(await w.call('system_calls', {}))?.code).toBe('not-callable');
  });

  it('checks that the calling fn declares the change', async () => {
    const w = await world();
    const other = mintId('run');
    await w.store.table('runs').insert(makeRun({ id: other, fn: QualifiedName.parse('input/quiet'), turn: IDS.turn.parse('trn_1'), actor: ADA }));
    expect(failedWith(await w.call('fns_save', { kind: FORM, name: 'project', description: 'x', payload: {} }, { parent: other }))?.code).toBe(UNDECLARED_CHANGE);
  });
});

describe('hub/ask_user', () => {
  it('fails without its run, and with the answer\'s error when the person can\'t be asked', async () => {
    const w = await world({ answer: { ok: false, error: { class: 'caller', message: 'nobody answered' } } });
    expect(failedWith(await w.call('ask_user', { question: 'Which?' }))?.message).toContain('no run');
    const id = mintId('run');
    await w.store.table('runs').insert(makeRun({ id, fn: QualifiedName.parse('hub/ask_user'), turn: IDS.turn.parse('trn_1'), actor: ADA, status: 'running' }));
    expect(failedWith(await w.call('ask_user', { question: 'Which?' }, { run: id }))?.message).toContain('nobody answered');
  });

  it('refuses a name two people in the chat share, asking for their emails', async () => {
    const w = await world();
    const session = IDS.session.parse('ses_two_sams');
    const joined = (actor: ActorId, role: 'owner' | 'member') => ({ actor, role, notify: 'all' as const, joinedAt: 0 });
    await w.store.table('sessions').insert({
      id: session, title: 'Chat', owner: ADA, agent: QualifiedName.parse('hub/chat'), participants: [joined(ADA, 'owner'), joined(SAM1, 'member'), joined(SAM2, 'member')],
      systems: 'all', tools: [], context: [], status: 'idle', transcript: [], createdAt: 0, updatedAt: 0, archived: false,
    });
    const run = makeRun({ id: mintId('run'), fn: QualifiedName.parse('hub/ask_user'), turn: IDS.turn.parse('trn_1'), actor: ADA, session });
    await expect(askedPerson(w.store, run, ADA, 'sam')).rejects.toSatisfy((error: unknown) => error instanceof RunRefused && error.error.code === NOT_ASKABLE && error.message.includes('sam1@example.com, sam2@example.com'));
    expect(await askedPerson(w.store, run, ADA, 'SAM2@example.com')).toBe(SAM2);
  });
});

describe('undoing a fn save or removal', () => {
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- undoing reads only who undoes it
  const ctx = { info: { user: { id: ADA } } } as unknown as HubUndoCtx;
  const decl = (description: string): Json => Json.parse(FnDecl.parse(fnDecl({ name: 'project', description, kind: FORM })));
  const fake = (store: HubStore, refuse: string[] | undefined, present = false) => ({
    store: () => store,
    catalog: () => ({
      fn: () => Promise.resolve(present ? record(PROJECT, {}) : undefined),
      declare: () => Promise.resolve({ added: [], updated: [], removed: [], refused: refuse === undefined ? [] : [{ name: 'project', problems: refuse }] }),
      remove: () => Promise.resolve({ added: [], updated: [], removed: [], refused: refuse === undefined ? [] : [{ name: 'project', problems: refuse }] }),
    }),
  });

  it('has nothing to take back when the save\'s version is gone, or the fn was removed since', async () => {
    const store = await testStore();
    expect(await undoSave(fake(store, undefined), { fn: PROJECT, version: 1, created: true }, ctx)).toEqual({ status: 'gone' });
    await writeItemVersions(store, INPUT, [{ section: 'fns', name: PROJECT, change: 'added', decl: decl('one') }], 1, ADA);
    await writeItemVersions(store, INPUT, [{ section: 'fns', name: PROJECT, change: 'removed', decl: decl('one') }], 2, ADA);
    expect(await undoSave(fake(store, undefined), { fn: PROJECT, version: 1, created: true }, ctx)).toEqual({ status: 'gone' });
  });

  it('says when the catalog refuses to remove or put back what the save changed', async () => {
    const store = await testStore();
    // a save that made it, refused its removal
    await writeItemVersions(store, INPUT, [{ section: 'fns', name: PROJECT, change: 'added', decl: decl('one') }], 1, ADA);
    expect(await undoSave(fake(store, ['others call it']), { fn: PROJECT, version: 1, created: true }, ctx)).toMatchObject({ status: 'failed', error: { code: 'refused', message: containing('could not be removed: others call it') } });
    // a save over it, refused putting the version before back
    await writeItemVersions(store, INPUT, [{ section: 'fns', name: PROJECT, change: 'changed', decl: decl('two') }], 2, ADA);
    expect(await undoSave(fake(store, ['locked']), { fn: PROJECT, version: 2, created: false }, ctx)).toMatchObject({ status: 'failed', error: { message: containing('could not be put back: locked') } });
  });

  it('puts back nothing when the version before was a removal', async () => {
    const store = await testStore();
    await writeItemVersions(store, INPUT, [{ section: 'fns', name: PROJECT, change: 'removed', decl: decl('one') }], 1, ADA);
    await writeItemVersions(store, INPUT, [{ section: 'fns', name: PROJECT, change: 'added', decl: decl('two') }], 2, ADA);
    expect(await undoSave(fake(store, undefined), { fn: PROJECT, version: 2, created: false }, ctx)).toEqual({ status: 'gone' });
  });

  it('restores a removed fn unless it is back already, and says when the catalog refuses', async () => {
    const store = await testStore();
    await writeItemVersions(store, INPUT, [{ section: 'fns', name: PROJECT, change: 'added', decl: decl('one') }], 1, ADA);
    expect(await undoRemove(fake(store, undefined), { fn: PROJECT, version: 1 }, ctx)).toEqual({ status: 'gone' });
    await writeItemVersions(store, INPUT, [{ section: 'fns', name: PROJECT, change: 'removed', decl: decl('one') }], 2, ADA);
    expect(await undoRemove(fake(store, undefined, true), { fn: PROJECT, version: 1 }, ctx)).toEqual({ status: 'gone' });
    expect(await undoRemove(fake(store, ['clash']), { fn: PROJECT, version: 1 }, ctx)).toMatchObject({ status: 'failed', error: { message: containing('could not be restored: clash') } });
    expect(await undoRemove(fake(store, undefined), { fn: PROJECT, version: 1 }, ctx)).toMatchObject({ status: 'undone', summary: `Restored ${PROJECT} (version 1)` });
  });
});
