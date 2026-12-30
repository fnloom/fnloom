import { describe, expect, it, vi } from 'vitest';
import type { WsConn } from '@ayepi/core';
import {
  ApprovalId, AuthSessionId, BudgetRule, DeliveryId, HandlerCallId, MessageId, TurnId, NotificationId, PairingId, QualifiedName, RunId, SessionId, SystemName, ActorId, type Approval, type SessionSummary,
} from '@fnloom/core';
import { MemoryEventBus } from '../bus/memory.ts';
import { BusEventRelay, Listeners, relaySees } from './events.ts';
import { StoreAccessService } from '../access/service.ts';
import { FixtureCatalog } from '../chat/testing.ts';
import { VaultGuard } from '../vault/guard.ts';
import type { WebEmit } from './index.ts';
import { settle, testStore } from '../testing.ts';

const session = SessionId.parse('ses_1');
const fn = QualifiedName.parse('fs/read');
const run = RunId.parse('run_1');
const ann = ActorId.parse('act_ann');
const bo = ActorId.parse('act_bo');
const admin = ActorId.parse('act_admin');
const signIn = (id: string) => AuthSessionId.parse(`aus_${id}`);

/** A socket as the server hands it to the event guards. */
function socket(): { conn: WsConn; close: () => void } {
  const closed = new AbortController();
  return { conn: { id: 1, req: new Request('http://hub/ws', { signal: closed.signal }), send: () => undefined, subs: new Set(), streams: new Map(), calls: new Map() }, close: () => { closed.abort(); } };
}

async function make() {
  const bus = new MemoryEventBus(() => undefined);
  const sent: unknown[][] = [];
  const closed: WsConn[] = [];
  const emit: WebEmit = (name, ...args) => { sent.push([name, ...args]); };
  // the admins, as the database answers them
  const store = await testStore();
  await store.table('actors').insert({ id: admin, kind: 'user', name: 'Admin', about: '', email: 'admin@example.com', role: 'admin', createdAt: 1, disabled: false });
  const relay = new BusEventRelay({ bus, store });
  const stop = relay.start(emit, { close: (conn) => { closed.push(conn); } });
  return { bus, sent, stop, relay, closed, store };
}

/** Each sent event as `[channel, params, type]`. */
const shapes = (sent: unknown[][]) => sent.map(([name, params, data]) => [name, params, typeof data === 'object' && data !== null && 'type' in data ? data.type : data]);

const summary: SessionSummary = {
  id: session, title: 'Plans', owner: ann, agent: QualifiedName.parse('hub/chat'), status: 'idle', createdAt: 1, updatedAt: 2, archived: false, participants: [],
};
const approval: Approval = {
  id: ApprovalId.parse('apr_1'), run, fn, approver: { by: 'turn-user' }, status: 'pending', decisions: [], createdAt: 1,
};

describe('BusEventRelay', () => {
  it('sends each user event only to the people it is for', async () => {
    const { bus, sent, relay } = await make();
    relay.listen(socket().conn, { user: ann, session: signIn('1') });
    relay.listen(socket().conn, { user: bo, session: signIn('2') });
    bus.publish('session.changed', { session: summary, participants: [ann] });
    bus.publish('session.deleted', { session, participants: [ann] });
    bus.publish('approval', { session, approval, approvers: [bo], turnUser: ann });
    bus.publish('notification', {
      notification: { id: NotificationId.parse('ntf_1'), user: bo, reason: 'replied', title: 't', body: 'b', link: { session }, read: false, pushed: false, createdAt: 1 },
    });
    bus.publish('pairing', {
      pairing: {
        id: PairingId.parse('par_1'), name: SystemName.parse('fs'), keyFingerprint: 'f', publicKey: 'k', version: '1', address: 'a', method: 'code', status: 'pending', createdAt: 1, expiresAt: 2,
      },
    });
    await settle();
    expect(shapes(sent)).toEqual([
      ['session', { session }, 'session'],
      ['user', { user: ann }, 'session'],
      ['user', { user: ann }, 'session-deleted'],
      ['session', { session }, 'approval'],
      ['user', { user: bo }, 'approval'],
      ['user', { user: ann }, 'approval'],
      ['user', { user: bo }, 'notification'],
      ['user', { user: admin }, 'pairing'],
    ]);
  });

  it('sends what changes for everyone to each person listening, once each', async () => {
    const { bus, sent, relay } = await make();
    relay.listen(socket().conn, { user: ann, session: signIn('1') });
    relay.listen(socket().conn, { user: ann, session: signIn('3') });
    const gone = socket();
    relay.listen(gone.conn, { user: bo, session: signIn('2') });
    gone.close();
    bus.publish('system.status', { system: SystemName.parse('fs'), status: 'connected' });
    await settle();
    expect(shapes(sent)).toEqual([['user', { user: ann }, 'system'], ['user', { user: ann }, 'capabilities']]);
  });

  it('tells a fn\'s numbers and a context item\'s change only to the people who may see them', async () => {
    const bus = new MemoryEventBus(() => undefined);
    const sent: unknown[][] = [];
    const store = await testStore();
    for (const [id, role] of [[admin, 'admin'], [ann, 'member'], [bo, 'member']] as const) {
      await store.table('actors').insert({ id, kind: 'user', name: id, about: '', email: `${id}@example.com`, role, createdAt: 1, disabled: false });
    }
    const catalog = new FixtureCatalog();
    const mine = catalog.addFn('code', { name: 'my_report' }).name;
    const open = catalog.addFn('code', { name: 'weather' }).name;
    const notes = catalog.addContext('memory', { name: 'ann_notes' }).name;
    const access = new StoreAccessService({ store, bus, clock: () => 1, catalog, hubActor: ActorId.parse('act_hub'), gate: () => Promise.resolve({ fn: () => undefined }), systemOf: () => undefined });
    await access.own({ kind: 'fn', fn: mine }, ann, { visibility: 'private', with: [] });
    await access.own({ kind: 'context', context: notes }, ann, { visibility: 'private', with: [] });
    const relay = new BusEventRelay({ bus, store, sees: () => relaySees({ access, catalog }) });
    relay.start((name, ...args) => { sent.push([name, ...args]); }, { close: () => undefined });
    for (const [user, id] of [[ann, '1'], [bo, '2'], [admin, '3']] as const) { relay.listen(socket().conn, { user, session: signIn(id) }); }
    const stats = { outcomes: { done: 3, 'invalid-input': 0, failed: 0, cancelled: 0 }, averageCost: 0.25, averageTime: 40, tokens: 9 };
    bus.publish('fn.stats', { fn: mine, system: SystemName.parse('code'), stats });
    bus.publish('fn.stats', { fn: open, system: SystemName.parse('code'), stats });
    bus.publish('context.changed', { name: notes });
    // a context item that is gone is named to admins only
    bus.publish('context.changed', { name: QualifiedName.parse('memory/removed') });
    await settle();
    const heard = (user: ActorId) => sent.filter(([, params]) => JSON.stringify(params) === JSON.stringify({ user })).map(([, , data]) => JSON.stringify(data));
    expect(heard(bo)).toEqual([JSON.stringify({ type: 'fn', fn: open, system: 'code', stats })]);
    expect(heard(ann)).toHaveLength(3);
    expect(heard(ann).join()).not.toContain('removed');
    expect(heard(admin)).toHaveLength(4);
  });

  it('tells no one a fn\'s numbers before the hub can say who may see it', async () => {
    const bus = new MemoryEventBus(() => undefined);
    const sent: unknown[][] = [];
    const relay = new BusEventRelay({ bus, store: await testStore(), sees: () => undefined });
    relay.start((name, ...args) => { sent.push([name, ...args]); }, { close: () => undefined });
    relay.listen(socket().conn, { user: ann, session: signIn('1') });
    bus.publish('context.changed', { name: QualifiedName.parse('memory/notes') });
    await settle();
    expect(sent).toEqual([]);
  });

  it('relays session events to the session', async () => {
    const { bus, sent } = await make();
    const user = ann;
    bus.publish('message', {
      message: { id: MessageId.parse('msg_1'), session, turn: TurnId.parse('trn_1'), author: user, role: 'assistant', parts: [], runs: [], status: 'done', replyAll: false, answerers: [], createdAt: 1 },
    });
    bus.publish('message.token', { session, message: MessageId.parse('msg_1'), text: 'Hel' });
    bus.publish('message.reasoning', { session, message: MessageId.parse('msg_1'), text: 'think' });
    bus.publish('session.controls', { session, controls: { pause: true, cancel: true, uncancellable: [], undoLastTurn: false } });
    bus.publish('state.changed', { session, system: SystemName.parse('fs'), fields: [{ name: 'open', type: 't', value: true }] });
    bus.publish('delivery', { session, delivery: { id: DeliveryId.parse('dlv_1'), status: 'done' } });
    bus.publish('handler', {
      session,
      call: {
        id: HandlerCallId.parse('hcl_1'), run, handler: 'confirm', args: {}, decl: { description: '', args: { name: 'object', props: {} }, returns: { name: 'bool' } },
        answerer: { user }, status: 'pending', createdAt: 1,
      },
    });
    bus.publish('presence', { presence: { session, user, focused: true, typing: true, lastActiveAt: 1 } });
    const budget = BudgetRule.parse({ id: 'bgt_1', target: { scope: 'hub' }, period: 'all-time', maxCost: 1, onLimit: 'ask', setBy: user });
    bus.publish('budget.reached', { budget, run, reason: 'the hub budget of $1.00 is used up', session });
    bus.publish('budget.reached', { budget, run, reason: 'no session to tell' });
    bus.publish('run.update', { run, fn, update: { type: 'status', status: 'running' } });
    await settle();
    expect(shapes(sent).map(([name, , type]) => [name, type])).toEqual([
      ['session', 'message'], ['session', 'token'], ['session', 'reasoning'], ['session', 'controls'], ['session', 'state'], ['session', 'delivery'], ['session', 'handler'],
      ['session', 'presence'], ['session', 'budget'],
    ]);
  });

  it('ends the sockets of a sign-in, or all of a person’s, when their access ends', async () => {
    const { bus, relay, closed } = await make();
    const [one, two, other] = [socket().conn, socket().conn, socket().conn];
    relay.listen(one, { user: ann, session: signIn('1') });
    relay.listen(two, { user: ann, session: signIn('2') });
    relay.listen(other, { user: bo, session: signIn('3') });
    bus.publish('access.ended', { user: ann, session: signIn('1') });
    await settle();
    // each is ended at once and again once the current work settles (for a subscription a guard was just adding)
    expect(closed).toEqual([one, one]);
    bus.publish('access.ended', { user: ann });
    await settle();
    expect(closed).toEqual([one, one, two, two]);
  });

  it('closes the sockets of a sign-in another process removed, at the next sweep', async () => {
    const { relay, closed, store } = await make();
    const sessions = store.table('authSessions');
    const row = (id: string) => ({ id: signIn(id), user: ann, version: 1, refreshHash: 'h', device: id, createdAt: 1, lastSeenAt: 1 });
    await sessions.insert(row('1'));
    await sessions.insert(row('2'));
    const [one, oneAgain, two] = [socket().conn, socket().conn, socket().conn];
    relay.listen(one, { user: ann, session: signIn('1') });
    relay.listen(oneAgain, { user: ann, session: signIn('1') });
    relay.listen(two, { user: ann, session: signIn('2') });
    expect(await relay.sweep()).toBe(0);
    // `fnloom reset-password` removes the row from its own process: nothing is published on this hub's bus
    await sessions.remove(signIn('1'));
    expect(await relay.sweep()).toBe(1);
    await settle();
    expect(closed).toEqual([one, oneAgain, one, oneAgain]);
    // they are forgotten: the next sweep ends nothing more
    expect(await relay.sweep()).toBe(0);
  });

  it('sweeps on its timer', async () => {
    vi.useFakeTimers();
    try {
      const bus = new MemoryEventBus(() => undefined);
      const store = await testStore();
      const closed: WsConn[] = [];
      const relay = new BusEventRelay({ bus, store, sweepEvery: 1_000 });
      const stop = relay.start(() => undefined, { close: (conn) => { closed.push(conn); } });
      const conn = socket().conn;
      relay.listen(conn, { user: ann, session: signIn('9') });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(closed[0]).toBe(conn);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops relaying when stopped', async () => {
    const { bus, sent, stop } = await make();
    stop();
    bus.publish('capabilities.changed', {});
    await settle();
    expect(sent).toEqual([]);
    expect(bus.listenerCount('message')).toBe(0);
    expect(bus.listenerCount('access.ended')).toBe(0);
  });
});

describe('Listeners', () => {
  it('forgets a socket once it closes', () => {
    const listeners = new Listeners();
    const { conn, close } = socket();
    listeners.add(conn, { user: ann, session: signIn('1') });
    expect(listeners.people()).toEqual([ann]);
    close();
    expect(listeners.people()).toEqual([]);
    expect(listeners.take({ user: ann })).toEqual([]);
  });
});

describe('BusEventRelay with the vault\'s guard', () => {
  it('masks a held value in every event before it leaves for a browser', async () => {
    const bus = new MemoryEventBus(() => undefined);
    const sent: unknown[][] = [];
    const store = await testStore();
    const guard = new VaultGuard();
    guard.register('k@hub', 'maps_api_key', 'mk-0123456789abcdef');
    const relay = new BusEventRelay({ bus, store, guard });
    relay.start((name, ...args) => { sent.push([name, ...args]); }, { close: () => undefined });
    relay.listen(socket().conn, { user: ann, session: signIn('1') });
    bus.publish('message.token', { session, message: MessageId.parse('msg_1'), text: 'the key is mk-0123456789abcdef' });
    bus.publish('session.changed', { session: { ...summary, title: 'mk-0123456789abcdef' }, participants: [ann] });
    await settle();
    expect(JSON.stringify(sent)).not.toContain('mk-0123456789abcdef');
    expect(JSON.stringify(sent)).toContain('⟦vault:maps_api_key⟧');
  });
});
