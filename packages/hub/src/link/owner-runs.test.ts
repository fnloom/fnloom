/**
 * Runs a system starts by itself as the owners of its kinds' fns, and its notices (`owner-runs.ts`): only its own
 * kinds' saved fns, the same key is the same run (doubled at once or later), a start is refused for an owner who is
 * gone or a system that isn't live, notices reach the owner (or the run's person) only and link only to their runs or
 * the system's own declared pages, a key is kept per system, and a run that notified is marked up its tree. Notices to
 * people a system names (`notifyPeople`) expand groups, keep to those who may see the audience type (and are `within`),
 * never reach a person a hub for one person keeps, follow each person's own choice and the daily limit, and refuse another system's type.
 */
import {
  ActorId, IDS, ItemSection, LinkSession, NotificationId, SessionId, KindDecl, noFnStats, QualifiedName, RunId, SystemName, TurnId, type FnDecl, type FnRecord, type KindRecord, type ResolvedLimits,
} from '@fnloom/core';
import { reject } from '@ayepi/core';
import { describe, expect, it } from 'vitest';
import type { DeliverOptions, NotificationInput } from '../chat/index.ts';
import { NotifyMeService } from '../chat/notify-me.ts';
import { openScope } from '../access/index.ts';
import { FakeRuns, makeRun } from '../chat/testing.ts';
import { manifestFor, systemRow } from '../catalog/fixtures.ts';
import { system } from '@fnloom/sdk';
import { RecordingBus, memoryLog, testStore } from '../testing.ts';
import { OwnerRuns, STARTED_KEY } from './owner-runs.ts';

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
  /** How each notice was delivered (`notifyPeople`'s go through `deliver`), by its place in `notices`. */
  const deliveries = new Map<number, DeliverOptions>();
  /** People who may not see records of the audience type. */
  const blind = new Set<ActorId>();
  // people a hub for one person keeps: they can't sign in
  const kept = new Set<ActorId>();
  const types = new Map<string, { system: SystemName }>([['timer/plan_item', { system: SCHEDULE }], ['other/note_item', { system: OTHER }]]);
  const stored = (input: NotificationInput) => ({ id: NotificationId.parse(`ntf_${String(notices.length)}`), ...input, read: false, pushed: false, createdAt: 1 });
  const asked: Array<{ requested: string | undefined }> = [];
  for (const [id, name] of [[ADA, 'Ada'], [BEN, 'Ben']] as const) {
    await store.table('actors').insert({ id, kind: 'user', name, about: '', email: `${name.toLowerCase()}@example.com`, role: 'member', createdAt: 1, disabled: false });
  }
  await store.table('systems').put(systemRow(SCHEDULE, 'connected', { stage: 'live' }));
  // the system declares one page, `item`
  const contract = system('timer', { description: 'Timers.', pages: [{ segment: 'item', title: 'Item', nav: 'hidden', component: 'ItemPage' }] });
  await store.table('manifests').put({ system: SCHEDULE, manifest: await manifestFor(contract), importedAt: 1 });
  const notifyMe = new NotifyMeService({
    store: () => store, clock: () => 1_000, notifications: () => ({ deliver: () => Promise.reject(new Error('not here')) }), turns: () => ({ send: () => Promise.reject(new Error('not here')) }),
    seesUri: () => Promise.resolve(true), presign: () => Promise.resolve(''), bus: () => bus, log: memoryLog().log,
  });
  const owner = new OwnerRuns({
    store: () => store,
    catalog: () => ({ fn: (name) => Promise.resolve(fns.get(name)), kind: (name) => Promise.resolve(kinds.get(name)), type: (name) => Promise.resolve(types.get(name)) }),
    runs: () => runs,
    limits: () => ({ resolve: (input) => { asked.push({ requested: input.requested }); return Promise.resolve(LIMITS); } }),
    notifications: () => ({
      notify: (input) => { notices.push(input); return Promise.resolve(stored(input)); },
      deliver: (input, options = {}) => { notices.push(input); deliveries.set(notices.length - 1, options); return Promise.resolve({ notification: stored(input), device: options.device === false ? 'skipped' as const : 'sent' as const }); },
    }),
    sharing: () => ({
      sharing: (target) => Promise.resolve({ owner: owners.get('fn' in target ? target.fn : '') ?? ADA, visibility: 'private' as const, with: [] }),
      scope: (actor) => Promise.resolve({ ...openScope(actor), seesType: () => !blind.has(actor) }),
    }),
    notifyMe: () => notifyMe,
    people: () => ({ maySignIn: (user) => Promise.resolve(!kept.has(user)) }),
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
  return { store, bus, runs, fns, notices, deliveries, blind, kept, notifyMe, owner, save, asked, owners };
}

describe('kindFns', () => {
  it('lists the saved fns of its own kind with owner, title, version and payload, and refuses another system’s kind', async () => {
    const w = await world();
    await w.save(savedFn('timer/weekly_sales_summary', 'timer/plan', { every: 'monday' }));
    await w.save(savedFn('timer/built_in', 'timer/plan', {}, 'contract'));
    const page = await w.owner.kindFns(link, { kind: q('timer/plan') });
    expect(page.items).toEqual([{
      fn: 'timer/weekly_sales_summary', kind: 'timer/plan', owner: ADA, title: 'Weekly sales summary', version: 1, payload: { every: 'monday' }, removed: false, updatedAt: 100,
    }]);
    expect((await w.owner.kindFns(link, { kind: q('timer/plan'), changedSince: 200 })).items).toEqual([]);
    await expect(w.owner.kindFns(link, { kind: q('other/note') })).rejects.toMatchObject({ status: 403 });
  });
});

describe('start', () => {
  it('starts a run of the fn as its owner in a sessionless turn of theirs, with the system as caller, at background priority under the cap', async () => {
    const w = await world();
    await w.save(savedFn('timer/weekly', 'timer/plan', {}));
    const started = await w.owner.start(link, { fn: q('timer/weekly'), args: { at: 5 }, key: 'weekly@5', maxSpend: 0.5 });
    expect(w.runs.started).toMatchObject([{ fn: 'timer/weekly', args: { at: 5 }, actor: ADA, caller: 'act_timer', key: `${STARTED_KEY}timer:weekly@5`, priority: 'background' }]);
    expect(w.runs.started[0]?.session).toBeUndefined();
    expect(w.asked).toEqual([{ requested: 'background' }]);
    const turn = await w.store.table('turns').get(started.turn);
    expect(turn).toMatchObject({ actor: ADA, root: started.run, limits: { turn: { cost: 0.5 } }, status: 'running' });
    // the turn ends with its run
    await w.store.table('runs').update(started.run, { status: 'done' });
    w.runs.finish(started.run, { status: 'done', result: {} });
    await new Promise((resolve) => { setTimeout(resolve, 10); });
    expect((await w.store.table('turns').get(started.turn))?.status).toBe('done');
  });

  it('runs in the zone the start names (a schedule\'s own), else the owner\'s; a zone it doesn\'t know is the owner\'s', async () => {
    const w = await world();
    await w.store.table('actors').update(ADA, { timeZone: 'Asia/Tokyo' });
    await w.save(savedFn('timer/weekly', 'timer/plan', {}));
    const turnOf = async (started: { turn: TurnId }) => w.store.table('turns').get(started.turn);
    const ny = await turnOf(await w.owner.start(link, { fn: q('timer/weekly'), args: {}, key: 'ny', timeZone: 'America/New_York' }));
    expect(ny?.user.timeZone).toBe('America/New_York');
    expect(ny?.time).toMatchObject({ timeZone: 'America/New_York', local: '1969-12-31T19:00:01-05:00' });
    expect((await turnOf(await w.owner.start(link, { fn: q('timer/weekly'), args: {}, key: 'own' })))?.user.timeZone).toBe('Asia/Tokyo');
    expect((await turnOf(await w.owner.start(link, { fn: q('timer/weekly'), args: {}, key: 'bad', timeZone: 'Mars/Olympus' })))?.time.timeZone).toBe('Asia/Tokyo');
  });

  it('stamps the turn with the event a trigger reacts to: its depth from the event, the started fn as the trigger', async () => {
    const w = await world();
    await w.save(savedFn('timer/weekly', 'timer/plan', {}));
    await w.store.table('events').insert({
      id: IDS.event.parse('evt_cause'), seq: 1, name: q('tasks/task.done'), system: SystemName.parse('tasks'), at: 1, aud: [], typeHash: 'h', title: 'Done', depth: 2, sensitivity: 'normal', size: 2,
    });
    const started = await w.owner.start(link, { fn: q('timer/weekly'), args: {}, key: 'caused', cause: IDS.event.parse('evt_cause') });
    expect((await w.store.table('turns').get(started.turn))?.cause).toEqual({ event: 'evt_cause', trigger: 'timer/weekly', depth: 2 });
    await expect(w.owner.start(link, { fn: q('timer/weekly'), args: {}, key: 'nothing', cause: IDS.event.parse('evt_none') })).rejects.toMatchObject({ status: 404 });
  });

  it('is idempotent per key: a doubled start at once, and one later, give the first run', async () => {
    const w = await world();
    await w.save(savedFn('timer/weekly', 'timer/plan', {}));
    const input = { fn: q('timer/weekly'), args: {}, key: 'weekly@5' };
    const [a, b] = await Promise.all([w.owner.start(link, input), w.owner.start(link, input)]);
    expect(b.run).toBe(a.run);
    expect(await w.owner.start(link, input)).toMatchObject({ run: a.run, turn: a.turn });
    expect(w.runs.started).toHaveLength(1);
    // another key is another run
    await w.owner.start(link, { ...input, key: 'weekly@6' });
    expect(w.runs.started).toHaveLength(2);
  });

  it('refuses another system’s kind, a fn that isn’t saved, a system that isn’t live, and an owner who is gone', async () => {
    const w = await world();
    await w.save(savedFn('other/note_1', 'other/note', {}));
    await w.save(savedFn('timer/weekly', 'timer/plan', {}));
    await expect(w.owner.start(link, { fn: q('other/note_1'), args: {}, key: 'k' })).rejects.toMatchObject({ status: 403 });
    await expect(w.owner.start(link, { fn: q('timer/nope'), args: {}, key: 'k' })).rejects.toMatchObject({ status: 404 });
    await w.store.table('actors').update(ADA, { disabled: true });
    await expect(w.owner.start(link, { fn: q('timer/weekly'), args: {}, key: 'k' })).rejects.toMatchObject({ status: 409 });
    await w.store.table('actors').update(ADA, { disabled: false });
    await w.store.table('systems').put(systemRow(SCHEDULE, 'connected', { stage: 'installed' }));
    await expect(w.owner.start(link, { fn: q('timer/weekly'), args: {}, key: 'k' })).rejects.toMatchObject({ status: 409 });
    expect(w.runs.started).toHaveLength(0);
  });

  it('turns a refusal of the run (a policy, an unknown fn) into a refused start and ends the turn', async () => {
    const w = await world();
    await w.save(savedFn('timer/weekly', 'timer/plan', {}));
    w.runs.refuseStart = reject(403, 'DENIED', 'Not allowed: no');
    await expect(w.owner.start(link, { fn: q('timer/weekly'), args: {}, key: 'k' })).rejects.toMatchObject({ status: 409 });
    const turns = await w.store.table('turns').find({ limit: 5 });
    expect(turns.items.map((t) => t.status)).toEqual(['failed']);
  });
});

describe('notices', () => {
  it('reach the fn’s owner only, with a run of theirs or the system’s own page, the body clamped and the key kept per system', async () => {
    const w = await world();
    await w.save(savedFn('timer/weekly', 'timer/plan', {}), BEN);
    await w.store.table('turns').insert({ id: TurnId.parse('trn_1'), actor: BEN, user: { id: BEN, name: 'Ben', email: '', role: 'member', groups: [], timeZone: 'UTC', locale: 'en' }, time: { now: 1, timeZone: 'UTC', local: 'x' }, status: 'done', limits: LIMITS, cost: 0, errors: { max: 1 }, createdAt: 1 });
    await w.store.table('runs').insert(makeRun({ id: RunId.parse('run_ben'), fn: q('timer/weekly'), turn: TurnId.parse('trn_1'), actor: BEN }));
    await w.owner.notifyOwner(link, q('timer/weekly'), {
      title: 'Weekly ran', body: 'word '.repeat(60), tone: 'ok', key: 'weekly',
      link: { run: RunId.parse('run_ben') }, also: { label: 'History', link: { page: { system: SCHEDULE, segment: 'item', path: ['weekly'], query: { tab: 'history' } } } },
    });
    expect(w.notices).toHaveLength(1);
    expect(w.notices[0]).toMatchObject({ user: BEN, reason: 'system-message', tone: 'ok', key: 'timer:weekly', link: { run: 'run_ben' }, also: { label: 'History' } });
    expect(w.notices[0]?.body.length).toBeLessThanOrEqual(160);
    // no link: the system's own page
    await w.owner.notifyOwner(link, q('timer/weekly'), { title: 't', body: 'b' });
    expect(w.notices[1]?.link).toEqual({ system: SCHEDULE });
    // a run of someone else's, another system's page, an undeclared page, another system's fn: refused, nothing sent
    await w.store.table('runs').insert(makeRun({ id: RunId.parse('run_ada'), fn: q('timer/weekly'), turn: TurnId.parse('trn_none'), actor: ADA }));
    await expect(w.owner.notifyOwner(link, q('timer/weekly'), { title: 't', body: 'b', link: { run: RunId.parse('run_ada') } })).rejects.toMatchObject({ status: 403 });
    await expect(w.owner.notifyOwner(link, q('timer/weekly'), { title: 't', body: 'b', link: { page: { system: OTHER, segment: 'item' } } })).rejects.toMatchObject({ status: 403 });
    await expect(w.owner.notifyOwner(link, q('timer/weekly'), { title: 't', body: 'b', link: { page: { system: SCHEDULE, segment: 'month' } } })).rejects.toMatchObject({ status: 422 });
    await expect(w.owner.notifyOwner(link, q('timer/weekly'), { title: 't', body: 'b', link: { session: SessionId.parse('ses_1') } })).rejects.toMatchObject({ status: 422 });
    expect(w.notices).toHaveLength(2);
  });

  it('from a run, reach its person, link to the run by default, and mark it and the runs above it as having notified', async () => {
    const w = await world();
    await w.store.table('turns').insert({ id: TurnId.parse('trn_1'), actor: ADA, user: { id: ADA, name: 'Ada', email: '', role: 'member', groups: [], timeZone: 'UTC', locale: 'en' }, time: { now: 1, timeZone: 'UTC', local: 'x' }, status: 'running', limits: LIMITS, cost: 0, errors: { max: 1 }, createdAt: 1 });
    await w.store.table('runs').insert(makeRun({ id: RunId.parse('run_top'), fn: q('timer/weekly'), turn: TurnId.parse('trn_1'), actor: ADA, status: 'running' }));
    await w.store.table('runs').insert(makeRun({ id: RunId.parse('run_child'), fn: q('timer/remind'), turn: TurnId.parse('trn_1'), actor: ADA, parent: RunId.parse('run_top'), root: RunId.parse('run_top'), status: 'running' }));
    await w.owner.notify(link, RunId.parse('run_child'), { title: 'Reminder', body: 'Take the bins out.' });
    expect(w.notices[0]).toMatchObject({ user: ADA, link: { run: 'run_child' } });
    expect(w.bus.of('run.notified')).toEqual([{ runs: ['run_child', 'run_top'] }]);
    // another system's run, or one that settled, is refused
    await expect(w.owner.notify({ ...link, system: OTHER }, RunId.parse('run_child'), { title: 't', body: 'b' })).rejects.toMatchObject({ status: 403 });
    await w.store.table('runs').update(RunId.parse('run_top'), { status: 'done' });
    await expect(w.owner.notify(link, RunId.parse('run_top'), { title: 't', body: 'b' })).rejects.toMatchObject({ status: 403 });
  });
});

describe('notifyPeople', () => {
  const CAL = ActorId.parse('act_cal');
  const DEB = ActorId.parse('act_deb');
  const TEAM = ActorId.parse('act_team');
  const BOARD = ActorId.parse('act_board');
  const audience = q('timer/plan_item');
  const notice = { title: 'Assigned to you', body: 'Water the plants.' };

  async function people() {
    const w = await world();
    for (const [id, name] of [[CAL, 'Cal'], [DEB, 'Deb']] as const) {
      await w.store.table('actors').insert({ id, kind: 'user', name, about: '', email: `${name.toLowerCase()}@example.com`, role: 'member', createdAt: 1, disabled: false });
    }
    for (const [id, name] of [[TEAM, 'Team'], [BOARD, 'Board']] as const) await w.store.table('actors').insert({ id, kind: 'group', name, about: '', createdAt: 1, disabled: false });
    await w.store.table('memberships').insert({ group: TEAM, user: BEN, addedBy: ADA, addedAt: 1 });
    await w.store.table('memberships').insert({ group: TEAM, user: CAL, addedBy: ADA, addedAt: 1 });
    await w.store.table('memberships').insert({ group: BOARD, user: CAL, addedBy: ADA, addedAt: 1 });
    return w;
  }

  it('expands groups to their members, each person once, keyed per system, leading to the system’s page by default', async () => {
    const w = await people();
    const told = await w.owner.notifyPeople(link, { to: [ADA, TEAM, BEN], notice: { ...notice, key: 'task_1' }, audience });
    expect(told).toEqual({ sent: [ADA, BEN, CAL], skipped: [] });
    expect(w.notices.map((n) => n.user)).toEqual([ADA, BEN, CAL]);
    expect(w.notices[0]).toMatchObject({ reason: 'system-message', key: 'timer:task_1', link: { system: SCHEDULE } });
    expect([...w.deliveries.values()]).toEqual([{ device: true }, { device: true }, { device: true }]);
  });

  it('skips who isn’t a person, is unknown, can’t see the audience, turned notices off or had enough today', async () => {
    const w = await people();
    await w.store.table('actors').update(DEB, { disabled: true });
    w.blind.add(BEN);
    await w.notifyMe.setPerson(CAL, { allow: 'off' });
    await w.notifyMe.setSettings({ ...(await w.notifyMe.settings()).value, perPersonDay: 2 }, ADA);
    for (const n of [1, 2]) {
      await w.store.table('notifications').insert({ id: NotificationId.parse(`ntf_old${String(n)}`), user: ADA, reason: 'system-message', title: 't', body: 'b', link: { system: SCHEDULE }, read: false, pushed: false, createdAt: 500 });
    }
    const told = await w.owner.notifyPeople(link, { to: [ADA, BEN, CAL, DEB, ActorId.parse('act_timer'), ActorId.parse('act_ghost')], notice, audience });
    expect(told.sent).toEqual([]);
    expect(told.skipped).toEqual(expect.arrayContaining([
      { actor: ADA, why: 'rate' }, { actor: BEN, why: 'cannot-see' }, { actor: CAL, why: 'off' }, { actor: DEB, why: 'cannot-see' },
      { actor: 'act_ghost', why: 'unknown' },
    ]));
    expect(w.notices).toEqual([]);
  });

  it('keeps an Inbox-only or quiet person to the Inbox, with no push', async () => {
    const w = await people();
    await w.notifyMe.setPerson(ADA, { allow: 'inbox' });
    // the clock is just past midnight UTC
    await w.notifyMe.setPerson(BEN, { allow: 'on', quiet: { from: '23:00', to: '07:00' } });
    expect((await w.owner.notifyPeople(link, { to: [ADA, BEN, CAL], notice, audience })).sent).toEqual([ADA, BEN, CAL]);
    expect([...w.deliveries.values()]).toEqual([{ device: false }, { device: false }, { device: true }]);
  });

  it('never tells a person a hub for one person keeps, named or in a group', async () => {
    const w = await people();
    w.kept.add(BEN);
    w.kept.add(CAL);
    const told = await w.owner.notifyPeople(link, { to: [ADA, TEAM, BEN], notice, audience });
    expect(told).toEqual({ sent: [ADA], skipped: [{ actor: BEN, why: 'cannot-see' }, { actor: CAL, why: 'cannot-see' }] });
    expect(w.notices.map((n) => n.user)).toEqual([ADA]);
  });

  it('keeps to the people within, groups on both sides', async () => {
    const w = await people();
    // Cal is within through the board; Ben, in the team only, is not
    const told = await w.owner.notifyPeople(link, { to: [TEAM], notice, audience, within: [BOARD, ADA] });
    expect(told).toEqual({ sent: [CAL], skipped: [{ actor: BEN, why: 'not-within' }] });
  });

  it('refuses another system’s type, an unknown type, a link to someone else’s run, and a run not its own', async () => {
    const w = await people();
    await expect(w.owner.notifyPeople(link, { to: [ADA], notice, audience: q('other/note_item') })).rejects.toMatchObject({ status: 403 });
    await expect(w.owner.notifyPeople(link, { to: [ADA], notice, audience: q('timer/nothing') })).rejects.toMatchObject({ status: 404 });
    await w.store.table('runs').insert(makeRun({ id: RunId.parse('run_ada'), fn: q('timer/weekly'), turn: TurnId.parse('trn_none'), actor: ADA, status: 'running' }));
    // Ada's run is not Ben's: nobody is told, not even Ada
    await expect(w.owner.notifyPeople(link, { to: [ADA, BEN], notice: { ...notice, link: { run: RunId.parse('run_ada') } }, audience })).rejects.toMatchObject({ status: 403 });
    await expect(w.owner.notifyPeople({ ...link, system: OTHER }, { to: [ADA], notice, audience, run: RunId.parse('run_ada') })).rejects.toMatchObject({ status: 403 });
    expect(w.notices).toEqual([]);
  });
});
