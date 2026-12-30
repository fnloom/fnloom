import { fn, g } from '@fnloom/sdk';
import { ConnectionId, ConnectKey, SystemName, type FnRecord, type Json, type QualifiedName, type Turn, type UserConnection } from '@fnloom/core';
import { afterEach, describe, expect, it } from 'vitest';
import { openScope, type AccessScope, type FnConnection, type FnRef } from '../access/index.ts';
import type { UnconnectedKey } from '../connections/index.ts';
import type { RunInput } from './index.ts';
import type { ExecutionDeps } from './ports.ts';
import { AGENT, ALICE, executionRig, type ExecutionRig } from './testing.ts';

const read = fn({ description: 'Read a file.', args: g.obj({ path: g.text() }), returns: g.text(), tags: ['read'] });
const listEvents = fn({ description: 'List events.', args: g.obj({}), returns: g.text(), tags: ['read'] });
const deleteEvent = fn({ description: 'Delete an event.', args: g.obj({ id: g.text() }), returns: g.text(), approval: { preview: true, remember: true } });

const CONNECTION: UserConnection = {
  id: ConnectionId.parse('cnx_1'), system: SystemName.parse('cal'), owner: ALICE, status: 'connected', settings: {}, fns: {},
  share: { visibility: 'private', with: [] }, createdAt: 0, updatedAt: 0,
};

/** A scope that hides some fns and says how per-person fns stand. */
function scope(hidden: readonly string[], connection: (record: FnRef, args?: Json) => FnConnection | undefined): AccessScope {
  return { ...openScope(ALICE), admin: false, seesFn: (record) => !hidden.includes(record.name), mayUse: (record) => !hidden.includes(record.name), connection };
}

let rig: ExecutionRig;
afterEach(async () => { await rig.module.stop(); });

async function started(access: AccessScope, unconnected: ExecutionDeps['connections']['unconnected'] = () => Promise.resolve(undefined)): Promise<ExecutionRig> {
  rig = await executionRig({
    access: { scope: () => Promise.resolve(access) },
    connections: { forRun: (connection) => Promise.resolve({ id: connection.id, owner: connection.owner, credentials: { token: 't' }, settings: connection.settings }), unconnected },
  });
  rig.catalog.add('fs', 'read', read);
  rig.catalog.add('cal', 'list_events', listEvents);
  rig.catalog.add('cal', 'delete_event', deleteEvent);
  await rig.module.start();
  return rig;
}

const input = (turn: Turn, name: QualifiedName, args: Json = {}): RunInput => ({
  fn: name, args, turn: turn.id, key: 'k', actor: ALICE, caller: ALICE, priority: 'interactive', background: false, handlers: [],
});

/** The record a fn name has as a ref. */
const isCal = (record: Pick<FnRecord, 'name'>): boolean => record.name.startsWith('cal/');

describe('visibility at a run start', () => {
  it('refuses a fn its person may not see as if it did not exist', async () => {
    const r = await started(scope(['fs/read'], () => undefined));
    await expect(r.module.runs.start(input(await r.turn(), 'fs/read', { path: 'a' }))).rejects.toMatchObject({ error: { code: 'not-found', message: 'There is no fn fs/read.' } });
  });

  it('refuses a per-person fn until its person connects, naming the page', async () => {
    const r = await started(scope([], (record) => (isCal(record) ? { state: 'missing', page: 'Calendar' } : undefined)));
    await expect(r.module.runs.start(input(await r.turn(), 'cal/list_events'))).rejects.toThrow(/connect your account on the Calendar page/);
  });

  it('sends the connection a per-person fn acts as, and waits for approval when it asks first', async () => {
    const ready = { state: 'ready' as const, connection: CONNECTION, option: { on: true, ask: false } };
    const r = await started(scope([], (record) => (isCal(record) ? ready : undefined)));
    const cal = r.connect('cal');
    const { settled } = await r.module.runs.start(input(await r.turn(), 'cal/list_events'));
    expect(await settled).toMatchObject({ status: 'done' });
    expect(cal.requests[0]?.connection).toEqual({ id: CONNECTION.id, owner: ALICE, credentials: { token: 't' }, settings: {} });

    await rig.module.stop();
    const asking = await started(scope([], (record) => (isCal(record) ? { ...ready, option: { on: true, ask: true } } : undefined)));
    asking.connect('cal');
    // an agent's call (not the person's own) to a fn kept on "ask first" waits for the connection's owner
    const { run } = await asking.module.runs.start({ ...input(await asking.turn(), 'cal/list_events'), caller: AGENT });
    expect((await asking.module.runs.get(run))?.status).toBe('awaiting-approval');
  });

  it('hands a per-person fn\'s preview the connection the run will act as, so its card can read the service', async () => {
    const ready = { state: 'ready' as const, connection: CONNECTION, option: { on: true, ask: true } };
    const r = await started(scope([], (record) => (isCal(record) ? ready : undefined)));
    const cal = r.connect('cal');
    const { run } = await r.module.runs.start(input(await r.turn(), 'cal/delete_event', { id: 'e1' }));
    expect((await r.module.runs.get(run))?.status).toBe('awaiting-approval');
    expect(cal.previews[0]).toMatchObject({ run, fn: 'delete_event', args: { id: 'e1' }, user: { id: ALICE }, connection: { id: CONNECTION.id, owner: ALICE, credentials: { token: 't' } } });
  });

  it('acts as the connection chosen at the start, failing rather than act as another one after approval', async () => {
    const asks = { state: 'ready' as const, connection: CONNECTION, option: { on: true, ask: true } };
    let gate: FnConnection = asks;
    const r = await started(scope([], (record) => (isCal(record) ? gate : undefined)));
    const cal = r.connect('cal');
    const { settled } = await r.module.runs.start({ ...input(await r.turn(), 'cal/list_events'), caller: AGENT });
    // while it waits, the person's own connection goes and someone else's shared one is now the one in reach
    gate = { ...asks, connection: { ...CONNECTION, id: ConnectionId.parse('cnx_2'), owner: AGENT } };
    const approval = r.bus.of('approval')[0]?.approval;
    if (approval === undefined) throw new Error('expected an approval');
    await r.module.policies.answer(approval.id, { by: ALICE, approve: true, remember: 'once' });
    const outcome = await settled;
    expect(outcome.status).toBe('failed');
    expect(JSON.stringify(outcome)).toMatch(/no longer connected or shared/);
    expect(cal.requests).toHaveLength(0);
  });

  it('refuses a call through a key that signs in and has no connection before any approval is asked, with the connect link', async () => {
    const tracker: UnconnectedKey = { system: SystemName.parse('cal'), key: ConnectKey.parse('tracker'), label: 'Tracker', shared: false, link: 'http://hub.test/connect/cal' };
    const asked: Array<{ name: string; args: Json | undefined }> = [];
    let missing: UnconnectedKey | undefined = tracker;
    const r = await started(scope([], () => undefined), (record, args) => { asked.push({ name: record.name, args }); return Promise.resolve(missing); });
    // the fn always asks first: the refusal comes before that, so nobody is asked about a call that can't run
    const record = r.catalog.add('cal', 'issues', listEvents);
    r.catalog.set(record.name, { decl: { ...record.decl, approval: { preview: false, remember: false } } });
    r.connect('cal');
    const turn = await r.turn();
    await expect(r.module.runs.start({ ...input(turn, record.name, { repo: 'web' }), caller: AGENT })).rejects.toMatchObject({
      error: { class: 'caller', code: 'not-connected', message: 'Connect to Tracker first, at http://hub.test/connect/cal', data: { system: 'cal', key: 'tracker', link: 'http://hub.test/connect/cal' } },
    });
    expect(asked).toEqual([{ name: 'cal/issues', args: { repo: 'web' } }]);
    expect(r.bus.of('approval')).toEqual([]);
    expect((await r.store.table('runs').find({ limit: 5 })).items).toEqual([]);
    // a shared key says an admin sets it for everyone
    missing = { ...tracker, shared: true };
    await expect(r.module.runs.start({ ...input(turn, record.name), caller: AGENT })).rejects.toThrow('Tracker has no sign-in yet: an admin sets it for everyone at http://hub.test/connect/cal');
    // connected (or a key that needs no connection): the same call is asked about as usual
    missing = undefined;
    const { run } = await r.module.runs.start({ ...input(turn, record.name), caller: AGENT });
    expect((await r.module.runs.get(run))?.status).toBe('awaiting-approval');
  });

  it('acts through the key of a fn a call names when it leaves its key arg out (connectKey.fn), only one of its system the person sees', async () => {
    const seen: Array<Json | undefined> = [];
    const r = await started(scope(['cal/hidden.list'], (record, args) => { if (record.name === 'cal/make') seen.push(args); return undefined; }));
    const make = r.catalog.add('cal', 'make', fn({ description: 'Make or change one.', args: g.obj({ request: g.text(), service: g.optional(g.text()), fn: g.optional(g.text()) }), returns: g.text(), tags: ['read'] }));
    r.catalog.set(make.name, { decl: { ...make.decl, connectKey: { arg: 'service', fn: 'fn' } } });
    for (const [system, local, key] of [['cal', 'tracker.issues', 'tracker'], ['cal', 'hidden.list', 'hidden'], ['fs', 'other.list', 'other']] as const) {
      const record = r.catalog.add(system, local, listEvents);
      r.catalog.set(record.name, { decl: { ...record.decl, connectKey: ConnectKey.parse(key) } });
    }
    const cal = r.connect('cal');
    const turn = await r.turn();
    let calls = 0;
    const call = async (args: Json): Promise<void> => { calls += 1; await (await r.module.runs.start({ ...input(turn, make.name, args), key: `k${String(calls)}` })).settled; };
    // its key is the named fn's own, set as the arg the run gets
    await call({ request: 'Change it.', fn: 'cal/tracker.issues' });
    // a key the call names is kept; a fn the person doesn't see, or another system's, gives none
    await call({ request: 'Change it.', fn: 'cal/tracker.issues', service: 'board' });
    await call({ request: 'Change it.', fn: 'cal/hidden.list' });
    await call({ request: 'Change it.', fn: 'fs/other.list' });
    // the gate is asked more than once a run: each call's args, in order
    expect([...new Set(seen.map((args) => JSON.stringify(args)))].map((args): unknown => JSON.parse(args))).toEqual([
      { request: 'Change it.', fn: 'cal/tracker.issues', service: 'tracker' },
      { request: 'Change it.', fn: 'cal/tracker.issues', service: 'board' },
      { request: 'Change it.', fn: 'cal/hidden.list' },
      { request: 'Change it.', fn: 'fs/other.list' },
    ]);
    expect(cal.requests[0]?.args).toEqual({ request: 'Change it.', fn: 'cal/tracker.issues', service: 'tracker' });
  });

  it('never looks for a key when the call already has a connection to act as', async () => {
    const ready = { state: 'ready' as const, connection: CONNECTION, option: { on: true, ask: false } };
    let asked = 0;
    const r = await started(scope([], (record) => (isCal(record) ? ready : undefined)), () => { asked += 1; return Promise.resolve(undefined); });
    r.connect('cal');
    const { settled } = await r.module.runs.start(input(await r.turn(), 'cal/list_events'));
    expect(await settled).toMatchObject({ status: 'done' });
    expect(asked).toBe(0);
  });
});
