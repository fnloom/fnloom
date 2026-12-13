/**
 * Runs and notices a system starts by itself, the paths the main test leaves out: an unknown kind, a contract fn or a
 * fn of no kind, a run whose settling fails (its turn fails), the fns of a kind removed since a time (listed once as
 * removed, unless saved again), and a notice to another system's page.
 */
import {
  ActorId, ItemSection, LinkSession, NotificationId, KindDecl, noFnStats, QualifiedName, RunId, SystemName, type FnDecl, type FnRecord, type KindRecord, type ResolvedLimits,
} from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import type { NotificationInput } from '../chat/index.ts';
import { FakeRuns } from '../chat/testing.ts';
import { manifestFor, systemRow } from '../catalog/fixtures.ts';
import { system } from '@fnloom/sdk';
import { openScope } from '../access/index.ts';
import { NotifyMeService } from '../chat/notify-me.ts';
import { RecordingBus, memoryLog, testStore } from '../testing.ts';
import { OwnerRuns } from './owner-runs.ts';

const SCHEDULE = SystemName.parse('timer');
const OTHER = SystemName.parse('other');
const ADA = ActorId.parse('act_ada');
const BEN = ActorId.parse('act_ben');
const link = LinkSession.parse({ system: SCHEDULE, instance: 'main', boot: 'b1' });
const q = (name: string) => QualifiedName.parse(name);

/** A fn of a kind as `hub/fns_save` keeps it: a person's saved fn. */
function savedFn(name: string, kind: string, payload: FnDecl['payload'], origin: FnRecord['origin'] = 'runtime'): FnRecord {
  const qualified = q(name);
  return {
    name: qualified, system: SystemName.parse(qualified.split('/')[0] ?? ''), version: 'h1', origin, available: true, paused: false, disabled: false, stats: noFnStats(), updatedAt: 100,
    decl: {
      name: qualified.split('/')[1] ?? '', description: 'A saved fn.', kind: q(kind), payload, args: { name: 'any' }, returns: { name: 'any' }, deps: [], handlers: {}, progress: { type: 'none' },
      operations: { cancel: true, pause: false, undo: false, background: false }, display: 'card', limits: {}, visibility: 'both', tags: [],
    },
  };
}

const kindRecord = (name: string, system: SystemName): KindRecord => ({
  name: q(name), system, decl: KindDecl.parse({ name: name.split('/')[1], description: 'k', applicability: 'k', payload: { name: 'any' }, approveChanges: false }),
});

const LIMITS: ResolvedLimits = { priority: 'background', priorityFrom: { default: 'hub' }, turn: { cost: 5, time: 60_000 }, budgets: [] };

async function world() {
  const store = await testStore();
  const bus = new RecordingBus();
  let n = 0;
  const runs = new FakeRuns(store, () => RunId.parse(`run_${String(++n)}`));
  const fns = new Map<string, FnRecord>();
  const kinds = new Map<string, KindRecord>([['timer/plan', kindRecord('timer/plan', SCHEDULE)], ['other/note', kindRecord('other/note', OTHER)]]);
  const owners = new Map<string, ActorId>();
  const notices: NotificationInput[] = [];
  const asked: Array<{ requested: string | undefined }> = [];
  for (const [id, name] of [[ADA, 'Ada'], [BEN, 'Ben']] as const) {
    await store.table('actors').insert({ id, kind: 'user', name, about: '', email: `${name.toLowerCase()}@example.com`, role: 'member', createdAt: 1, disabled: false });
  }
  await store.table('systems').put(systemRow(SCHEDULE, 'connected', { stage: 'live' }));
  // the system declares one page, `item`
  const contract = system('timer', { description: 'Timers.', pages: [{ segment: 'item', title: 'Item', nav: 'hidden', component: 'ItemPage' }] });
  await store.table('manifests').put({ system: SCHEDULE, manifest: await manifestFor(contract), importedAt: 1 });
  const owner = new OwnerRuns({
    store: () => store,
    catalog: () => ({ fn: (name) => Promise.resolve(fns.get(name)), kind: (name) => Promise.resolve(kinds.get(name)), type: () => Promise.resolve(undefined) }),
    runs: () => runs,
    limits: () => ({ resolve: (input) => { asked.push({ requested: input.requested }); return Promise.resolve(LIMITS); } }),
    notifications: () => ({ deliver: () => Promise.reject(new Error('not here')), notify: (input) => { notices.push(input); return Promise.resolve({ id: NotificationId.parse(`ntf_${String(notices.length)}`), ...input, read: false, pushed: false, createdAt: 1 }); } }),
    sharing: () => ({ scope: (actor) => Promise.resolve(openScope(actor)), sharing: (target) => Promise.resolve({ owner: owners.get('fn' in target ? target.fn : '') ?? ADA, visibility: 'private' as const, with: [] }) }),
    notifyMe: () => new NotifyMeService({
      store: () => store, clock: () => 1_000, notifications: () => ({ deliver: () => Promise.reject(new Error('not here')) }), turns: () => ({ send: () => Promise.reject(new Error('not here')) }),
      seesUri: () => Promise.resolve(true), presign: () => Promise.resolve(''), bus: () => bus, log: memoryLog().log,
    }),
    people: () => ({ maySignIn: () => Promise.resolve(true) }),
    bus: () => bus,
    clock: () => 1_000,
    log: memoryLog().log,
  });
  const save = async (fn: FnRecord, by: ActorId = ADA): Promise<void> => {
    fns.set(fn.name, fn);
    owners.set(fn.name, by);
    await store.table('fnLinks').put({ fn: fn.name, to: QualifiedName.parse(fn.decl.kind), link: 'kind', system: fn.system });
    await store.table('itemVersions').put({ id: `${fn.system}:fns:${fn.name}:1`, system: fn.system, section: ItemSection.parse('fns'), name: fn.name, number: 1, change: 'added', decl: { kind: fn.decl.kind }, hash: 'h', savedAt: 1 });
  };
  return { store, bus, runs, fns, notices, owner, save, asked, owners };
}


describe('kind fns', () => {
  it('refuse a kind there is none of', async () => {
    const w = await world();
    await expect(w.owner.kindFns(link, { kind: q('timer/nope') })).rejects.toMatchObject({ status: 404 });
  });

  it('list a fn removed since a time once, as removed with its last payload, unless it was saved again', async () => {
    const w = await world();
    const versions = w.store.table('itemVersions');
    const removed = (name: string, kind: string, savedAt: number) => versions.put({
      id: `timer:fns:${name}:2`, system: SCHEDULE, section: ItemSection.parse('fns'), name, number: 2, change: 'removed', decl: { kind, payload: { every: 'day' } }, hash: 'h', savedAt,
    });
    await removed('timer/daily', 'timer/plan', 500);
    await removed('timer/old', 'timer/plan', 10);
    await removed('timer/other_kind', 'timer/other', 500);
    await removed('not a name', 'timer/plan', 500);
    await w.save(savedFn('timer/back', 'timer/plan', {}));
    await removed('timer/back', 'timer/plan', 500);
    const page = await w.owner.kindFns(link, { kind: q('timer/plan'), changedSince: 200 });
    expect(page.items).toEqual([{ fn: 'timer/daily', kind: 'timer/plan', owner: ADA, title: 'Daily', version: 2, payload: { every: 'day' }, removed: true, updatedAt: 500 }]);
  });
});

describe('starting a run as the owner', () => {
  it('refuses a fn of no kind, and a contract\'s own fn', async () => {
    const notOfKind: unknown = expect.stringMatching(/not of one of timer's kinds/);
    const notSaved: unknown = expect.stringMatching(/not a saved fn/);
    const w = await world();
    const native = savedFn('timer/raw', 'timer/plan', {});
    w.fns.set(native.name, { ...native, decl: { ...native.decl, kind: 'native' } });
    await expect(w.owner.start(link, { fn: q('timer/raw'), args: {}, key: 'k' })).rejects.toMatchObject({ status: 403, message: notOfKind });
    await w.save(savedFn('timer/built_in', 'timer/plan', {}, 'contract'));
    await expect(w.owner.start(link, { fn: q('timer/built_in'), args: {}, key: 'k' })).rejects.toMatchObject({ status: 403, message: notSaved });
  });

  it('fails its turn when the run\'s settling fails', async () => {
    const w = await world();
    await w.save(savedFn('timer/weekly', 'timer/plan', {}));
    const started = await w.owner.start(link, { fn: q('timer/weekly'), args: {}, key: 'k' });
    w.runs.lose(started.run, new Error('lost'));
    await new Promise((resolve) => { setTimeout(resolve, 10); });
    expect((await w.store.table('turns').get(started.turn))?.status).toBe('failed');
  });
});

describe('notices', () => {
  it('refuse a notice that leads to another system\'s own page', async () => {
    const w = await world();
    await w.save(savedFn('timer/weekly', 'timer/plan', {}));
    await expect(w.owner.notifyOwner(link, q('timer/weekly'), { title: 't', body: 'b', link: { system: OTHER } })).rejects.toMatchObject({ status: 403 });
    expect(w.notices).toEqual([]);
  });
});
