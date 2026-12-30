/**
 * The bus bridge on a real store: each native event fires once from its bus event, with its declared payload and
 * audience; a fact the bus repeats (a message saved again, an approval told twice) is stored once; never-events never
 * fire; and the hub's own new facts (connection problems, budget warnings, pools down, updates, backups, jobs, the
 * license, the index) each become their event.
 */
import {
  ActorId, ApprovalId, AuthSessionId, BudgetId, ConnectionId, IDS, MessageId, NATIVE_EVENTS, NEVER_EVENTS, NotificationId, PairingId, QualifiedName, RunId, SessionId, SystemName, TurnId,
  type Approval, type BudgetRule, type ChatMessage, type EventRecord, type Run, type SessionSummary,
} from '@fnloom/core';
import { afterEach, describe, expect, it } from 'vitest';
import { openTestStore } from '../store/fixtures.ts';
import type { HubStore } from '../store/index.ts';
import { memoryLog, RecordingBus, settle } from '../testing.ts';
import { EventCatalog } from './catalog.ts';
import { licenseEnding, NativeEventBridge } from './native.ts';
import { EventService } from './service.ts';

const ANN = ActorId.parse('act_ann');
const BOB = ActorId.parse('act_bob');
const CHAT = SessionId.parse('ses_chat');
const RUN = RunId.parse('run_one');

const bridges: NativeEventBridge[] = [];
afterEach(() => { for (const bridge of bridges.splice(0)) bridge.stop(); });

async function world(capabilities: string[] = []) {
  const store = await openTestStore();
  const bus = new RecordingBus();
  const log = memoryLog().log;
  const now = Date.parse('2026-12-12T10:00:00Z');
  const catalog = new EventCatalog({ store, clock: () => now, log, manifest: () => Promise.resolve(undefined) });
  const service = new EventService({ store, bus, clock: () => now, log, catalog, boot: 'hub_a' });
  await catalog.syncNative();
  // every native event on, the ones off by default too, so each route can be seen
  await catalog.setSystemEnabled(SystemName.parse('hub'), true, ANN);
  const caps = { list: capabilities };
  const bridge = new NativeEventBridge({
    bus, service: () => service, store, log, capabilities: () => caps.list,
    systemInfo: () => Promise.resolve({ version: '1.2.0', protocol: 2 }), fnVisibility: () => Promise.resolve('members'),
  });
  bridge.start();
  bridges.push(bridge);
  const events = async (): Promise<EventRecord[]> => {
    await settle(5);
    await bridge.idle();
    return (await store.table('events').find({ order: [['seq', 'asc']], limit: 500 })).items.filter((event) => event.name !== 'hub/events.setting_changed');
  };
  return { store, bus, service, caps, events };
}

function message(over: Partial<ChatMessage>): ChatMessage {
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- a test message with the fields the bridge reads
  return {
    id: MessageId.parse('msg_1'), session: CHAT, turn: TurnId.parse('trn_1'), author: ANN, role: 'user', parts: [{ type: 'text', text: 'Hello there' }], runs: [],
    status: 'done', replyAll: false, answerers: [], ...over,
  } as ChatMessage;
}

async function putRun(store: HubStore, over: Partial<Run> = {}): Promise<Run> {
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- a test run with the fields the bridge reads
  const run = {
    id: RUN, fn: QualifiedName.parse('notes/save'), fnVersion: 'v1', kind: QualifiedName.parse('hub/native'), system: SystemName.parse('notes'), root: RUN, turn: TurnId.parse('trn_1'),
    session: CHAT, key: 'k', actor: ANN, caller: ANN, args: {}, status: 'done', allowed: { cancel: false, pause: false, background: false }, cost: 0.01, totalCost: 0.02,
    priority: 'normal', background: false, attempt: 1, errors: [], stateChanges: [], createdAt: 1_000, startedAt: 1_000, endedAt: 1_500, ...over,
  } as unknown as Run;
  await store.table('runs').put(run);
  return run;
}

describe('the bus bridge', () => {
  it('stores a person\'s message once, however often the bus tells it, with the chat\'s audience', async () => {
    const w = await world();
    w.bus.publish('message', { message: message({}) });
    w.bus.publish('message', { message: message({}) });
    w.bus.publish('message', { message: message({ id: MessageId.parse('msg_2'), role: 'assistant', author: BOB, status: 'streaming' }) });
    w.bus.publish('message', { message: message({ id: MessageId.parse('msg_2'), role: 'assistant', author: BOB, status: 'done', parts: [{ type: 'text', text: 'Hi Ann' }] }) });
    const events = await w.events();
    expect(events.map((event) => event.name)).toEqual(['hub/message.sent', 'hub/message.answered']);
    expect(events[0]).toMatchObject({ actor: ANN, aud: [{ kind: 'chat', chat: CHAT }], payload: { chat: CHAT, message: 'msg_1', author: ANN, text: 'Hello there', via: 'typed' } });
    expect(events[1]?.payload).toMatchObject({ text: 'Hi Ann', runs: 0 });
  });

  it('fires a run\'s start and settle once each, in the run, with the run\'s audience', async () => {
    const w = await world();
    await putRun(w.store, { status: 'running' });
    w.bus.publish('run.update', { run: RUN, fn: QualifiedName.parse('notes/save'), update: { type: 'status', status: 'running' } });
    await settle(5);
    await putRun(w.store);
    w.bus.publish('run.notified', { runs: [RUN] });
    w.bus.publish('run.update', { run: RUN, fn: QualifiedName.parse('notes/save'), update: { type: 'status', status: 'done' } });
    w.bus.publish('run.update', { run: RUN, fn: QualifiedName.parse('notes/save'), update: { type: 'status', status: 'done' } });
    const events = await w.events();
    expect(events.map((event) => event.name)).toEqual(['hub/run.started', 'hub/run.settled']);
    expect(events[1]).toMatchObject({ run: RUN, aud: [{ kind: 'run', run: RUN }], subjectKind: 'run', subjectId: RUN, payload: { status: 'done', ms: 500, cost: 0.02, notified: true, by: ANN } });
  });

  it('stamps an approval\'s run and approvers, and its decision, once each', async () => {
    const w = await world();
    const approval = { id: ApprovalId.parse('apr_1'), run: RUN, fn: QualifiedName.parse('notes/save'), approver: 'admins', status: 'pending', decisions: [], createdAt: 1 } as unknown as Approval; // eslint-disable-line @typescript-eslint/consistent-type-assertions -- the fields the bridge reads
    w.bus.publish('approval', { approval, approvers: [BOB], turnUser: ANN });
    w.bus.publish('approval', { approval, approvers: [BOB], turnUser: ANN });
    w.bus.publish('approval', { approval: { ...approval, status: 'approved', decisions: [{ by: BOB, approve: true, remember: 'once', at: 2 }] } as unknown as Approval, approvers: [BOB], turnUser: ANN }); // eslint-disable-line @typescript-eslint/consistent-type-assertions -- as above
    const events = await w.events();
    expect(events.map((event) => event.name)).toEqual(['hub/approval.requested', 'hub/approval.decided']);
    expect(events[0]?.aud).toEqual([{ kind: 'run', run: RUN }, { kind: 'people', people: [BOB] }]);
    expect(events[1]?.payload).toMatchObject({ status: 'approved', by: BOB });
  });

  it('tells a chat\'s creation, rename, sharing and deletion, the last to its participants then', async () => {
    const w = await world();
    const summary = { id: CHAT, title: 'Trip', owner: ANN, participants: [], status: 'idle', createdAt: 1_000, updatedAt: 1_000, archived: false } as unknown as SessionSummary; // eslint-disable-line @typescript-eslint/consistent-type-assertions -- the fields the bridge reads
    w.bus.publish('session.changed', { session: summary, participants: [ANN] });
    w.bus.publish('session.changed', { session: { ...summary, title: 'Oslo trip', updatedAt: 90_000 }, participants: [ANN] });
    w.bus.publish('session.shared', { session: { ...summary, title: 'Oslo trip' }, user: BOB, access: 'view', by: ANN });
    w.bus.publish('session.deleted', { session: CHAT, participants: [ANN, BOB] });
    const events = await w.events();
    expect(events.map((event) => event.name)).toEqual(['hub/chat.created', 'hub/chat.renamed', 'hub/chat.shared', 'hub/chat.deleted']);
    expect(events[1]?.payload).toEqual({ chat: CHAT, from: 'Trip', to: 'Oslo trip' });
    expect(events[3]).toMatchObject({ aud: [{ kind: 'people', people: [ANN, BOB] }], payload: { title: 'Oslo trip', owner: ANN } });
  });

  it('turns the hub\'s own facts into their events, each with its audience', async () => {
    const w = await world(['events']);
    const budget: BudgetRule = { id: BudgetId.parse('bgt_1'), target: { scope: 'user', user: ANN }, period: { window: 86_400_000 }, maxCost: 10, onLimit: 'refuse', setBy: BOB };
    w.bus.publish('connection.problem', { connection: ConnectionId.parse('cnx_1'), system: SystemName.parse('gmail'), person: ANN, account: 'ann@example.com', problem: 'revoked' });
    w.bus.publish('budget.warning', { budget, person: ANN, used: 8.5 });
    w.bus.publish('provider.down', { provider: 'ollama-a', pool: 'ollama/qwen', error: 'refused', until: 5 });
    w.bus.publish('provider.recovered', { provider: 'ollama-a', pool: 'ollama/qwen', downFor: 60_000 });
    w.bus.publish('update.available', { version: '0.14.0', notes: 'Events', channel: 'stable' });
    w.bus.publish('update.started', { from: '0.13.0', to: '0.14.0' });
    w.bus.publish('update.applied', { from: '0.13.0', to: '0.14.0' });
    w.bus.publish('backup.done', { where: '/data/backups/b.sqlite', bytes: 2048 });
    w.bus.publish('backup.failed', { where: '/data/backups', error: 'disk full' });
    w.bus.publish('job.failed', { job: 'events.retention', error: 'boom', count: 3 });
    w.bus.publish('license.expiring', { edition: 'pro', endsAt: 99, what: 'updates', days: 7 });
    w.bus.publish('index.rebuilt', { space: 'embedder/b', items: 120, ms: 4_000 });
    w.caps.list = ['events', 'people'];
    w.bus.publish('capabilities.changed', {});
    w.bus.publish('auth.signed-in', { user: ANN, method: 'password', device: 'Firefox' });
    w.bus.publish('permission.changed', { by: BOB, change: { kind: 'membership', group: ActorId.parse('act_team'), user: ANN, member: true } });
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the fields the bridge reads
    w.bus.publish('notification', { notification: { id: NotificationId.parse('ntf_1'), user: ANN, reason: 'approval', title: 'Approve?', body: '', link: { session: CHAT }, read: false, pushed: false } as never });
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the fields the bridge reads
    w.bus.publish('pairing', { pairing: { id: PairingId.parse('par_1'), name: SystemName.parse('notes'), status: 'pending', address: '10.0.0.2' } as never });
    w.bus.publish('system.status', { system: SystemName.parse('notes'), status: 'connected' });
    const events = await w.events();
    const by = Object.fromEntries(events.map((event) => [event.name, event]));
    expect(Object.keys(by).sort()).toEqual([
      'hub/backup.done', 'hub/backup.failed', 'hub/budget.warning', 'hub/capabilities.changed', 'hub/connection.needs_reconnect', 'hub/group.membership_changed', 'hub/index.rebuilt',
      'hub/job.failed', 'hub/license.expiring', 'hub/notification.sent', 'hub/pairing.requested', 'hub/person.signed_in', 'hub/provider.down', 'hub/provider.recovered',
      'hub/system.connected', 'hub/update.applied', 'hub/update.available', 'hub/update.started',
    ]);
    expect(by['hub/connection.needs_reconnect']).toMatchObject({ aud: [{ kind: 'person', person: ANN }], audOwner: ANN, payload: { account: 'ann@example.com', problem: 'revoked' } });
    expect(by['hub/budget.warning']).toMatchObject({ payload: { scope: 'person', person: ANN, used: 8.5, limit: 10 } });
    expect(by['hub/provider.down']?.aud).toEqual([{ kind: 'admins' }]);
    expect(by['hub/capabilities.changed']?.payload).toEqual({ added: ['people'], removed: [] });
    expect(by['hub/group.membership_changed']?.aud).toEqual([{ kind: 'admins' }, { kind: 'people', people: ['act_team'] }]);
    expect(by['hub/system.connected']?.payload).toEqual({ system: 'notes', version: '1.2.0', protocol: 2 });
    expect(by['hub/notification.sent']?.aud).toEqual([{ kind: 'person', person: ANN }]);
  });

  it('tells a changed password, and why each sign-in ended', async () => {
    const w = await world();
    const session = AuthSessionId.parse('aus_phone');
    w.bus.publish('auth.password-changed', { user: ANN, signedOut: 2, from: '10.0.0.5' });
    w.bus.publish('access.ended', { user: ANN, session, why: 'password changed' });
    w.bus.publish('access.ended', { user: ANN, session, why: 'signed out from another device' });
    w.bus.publish('access.ended', { user: ANN, session });
    w.bus.publish('access.ended', { user: ANN });
    const events = await w.events();
    expect(events.find((event) => event.name === 'hub/person.password_changed')).toMatchObject({
      payload: { person: ANN, signedOut: 2, from: '10.0.0.5' }, aud: [{ kind: 'admins' }, { kind: 'person', person: ANN }],
    });
    expect(events.filter((event) => event.name === 'hub/access.ended').map((event) => event.payload?.['why'])).toEqual(['password changed', 'signed out from another device', 'signed out', 'turned off']);
  });

  it('never stores the never-events', async () => {
    const w = await world();
    w.bus.publish('message.token', { session: CHAT, message: MessageId.parse('msg_1'), text: 'tok' });
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- never read
    w.bus.publish('presence', { presence: { session: CHAT } as never });
    w.bus.publish('state.changed', { session: CHAT, system: SystemName.parse('notes'), fields: [] });
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- never read
    w.bus.publish('fn.stats', { fn: QualifiedName.parse('notes/save'), system: SystemName.parse('notes'), stats: {} as never });
    expect(await w.events()).toEqual([]);
    // and none of them is a native event's name
    const names = new Set(NATIVE_EVENTS.map((decl) => decl.name));
    for (const never of NEVER_EVENTS) expect(names.has(never)).toBe(false);
    expect(IDS.event).toBeDefined();
  });
});

describe('the license warnings', () => {
  const now = Date.parse('2026-12-12T00:00:00Z');
  const day = 86_400_000;
  it('name the step (30, 7 or 1 days) each end is in, and nothing further off or past', () => {
    expect(licenseEnding({ edition: 'pro', expires: new Date(now + 20 * day).toISOString(), forever: false, updatesUntil: new Date(now + 3 * day).toISOString() }, now))
      .toEqual([{ what: 'updates', endsAt: now + 3 * day, days: 7, edition: 'pro' }, { what: 'license', endsAt: now + 20 * day, days: 30, edition: 'pro' }]);
    expect(licenseEnding({ expires: new Date(now + 12 * 3_600_000).toISOString(), forever: false }, now)).toEqual([{ what: 'license', endsAt: now + 12 * 3_600_000, days: 1, edition: '' }]);
    expect(licenseEnding({ expires: new Date(now + 40 * day).toISOString(), forever: false }, now)).toEqual([]);
    expect(licenseEnding({ expires: new Date(now - day).toISOString(), forever: false }, now)).toEqual([]);
    expect(licenseEnding({ expires: '9999-12-31T00:00:00Z', forever: true }, now)).toEqual([]);
  });
});
