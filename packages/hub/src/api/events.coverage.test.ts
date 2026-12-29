/**
 * How each relayed bus event reaches browsers (the `ROUTES` table): to a chat's windows, to people, to everyone or to
 * admins, and nothing for an event outside a chat; and a chat no longer shared with someone ends their sockets that
 * watch it (closed for access, or ended by the server when it can't close one), once its `session-deleted` went out.
 */
import { describe, expect, it } from 'vitest';
import type { WsConn } from '@ayepi/core';
import { ActorId, AuthSessionId, QualifiedName, RunId, SessionId, SystemName, type SessionSummary } from '@fnloom/core';
import { MemoryEventBus } from '../bus/memory.ts';
import { ACCESS_CHANGED_CLOSE, BusEventRelay, ROUTES, type WebAudience } from './events.ts';
import type { WebEmit } from './index.ts';
import { settle, testStore } from '../testing.ts';

const session = SessionId.parse('ses_1');
const other = SessionId.parse('ses_2');
const run = RunId.parse('run_1');
const fn = QualifiedName.parse('fs/read');
const ann = ActorId.parse('act_ann');
const bo = ActorId.parse('act_bo');
const summary: SessionSummary = { id: session, title: 'Plans', owner: ann, agent: QualifiedName.parse('hub/chat'), status: 'idle', createdAt: 1, updatedAt: 2, archived: false, participants: [] };

/** An audience that records who each event went to, as `[to, type]`. */
function recording(): { audience: WebAudience; heard: Array<[string, string]> } {
  const heard: Array<[string, string]> = [];
  const typeOf = (event: { readonly type: string }) => event.type;
  return {
    heard,
    audience: {
      session: (id, event) => { heard.push([`session:${id}`, typeOf(event)]); },
      people: (users, event) => { heard.push([`people:${users.join(',')}`, typeOf(event)]); },
      everyone: (event) => { heard.push(['everyone', typeOf(event)]); },
      seeing: (_may, event) => { heard.push(['seeing', typeOf(event)]); return Promise.resolve(); },
      admins: (event) => { heard.push(['admins', typeOf(event)]); return Promise.resolve(); },
      leave: (user, id) => { heard.push([`leave:${user}`, id]); },
    },
  };
}

/** Run one route with its data: only the fields a route reads are given, so its data's type is left open here. */
function route(name: keyof typeof ROUTES, data: unknown, audience: WebAudience): void {
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- each route reads only the fields of its event the test gives
  const one = ROUTES[name] as ((data: unknown, to: WebAudience) => void) | undefined;
  one?.(data, audience);
}

describe('ROUTES', () => {
  it('send chat events to the chat, and nothing for a run or call outside a chat', () => {
    const { audience, heard } = recording();
    route('session.changed', { session: summary, participants: [ann, bo] }, audience);
    route('session.deleted', { session, participants: [bo] }, audience);
    route('session.controls', { session, controls: {} }, audience);
    route('turn.compare', { session, turn: {} }, audience);
    route('compaction', { compaction: { session } }, audience);
    route('chat.suggestions', { session, texts: ['a'] }, audience);
    route('chat.suggestions', { session, texts: ['b'], turn: 'trn_1' }, audience);
    route('budget.reached', { session, run, budget: { id: 'bgt_1' }, reason: 'cost' }, audience);
    route('budget.reached', { run, reason: 'cost' }, audience);
    route('run.update', { run, fn, update: {} }, audience);
    route('state.changed', { session, system: SystemName.parse('fs'), fields: [] }, audience);
    route('delivery', { session, delivery: {} }, audience);
    route('handler', { call: {} }, audience);
    route('handler', { session, call: {} }, audience);
    route('presence', { presence: { session } }, audience);
    expect(heard).toEqual([
      ['session:ses_1', 'session'], ['people:act_ann,act_bo', 'session'],
      ['people:act_bo', 'session-deleted'],
      ['session:ses_1', 'controls'], ['session:ses_1', 'compare'], ['session:ses_1', 'compaction'],
      ['session:ses_1', 'chat-suggestions'], ['session:ses_1', 'chat-suggestions'],
      ['session:ses_1', 'budget'],
      ['session:ses_1', 'state'], ['session:ses_1', 'delivery'], ['session:ses_1', 'handler'], ['session:ses_1', 'presence'],
    ]);
  });

  it('carry the sending browser\'s id on its own message\'s event, and none on others', () => {
    const sent: unknown[] = [];
    const audience = { ...recording().audience, session: (_id: SessionId, event: unknown) => { sent.push(event); } };
    const message = { session, id: 'msg_1' };
    route('message', { message, clientId: 'tab-1' }, audience);
    route('message', { message }, audience);
    expect(sent).toEqual([{ type: 'message', message, clientId: 'tab-1' }, { type: 'message', message }]);
  });

  it('send an approval to its chat, a subagent’s own chat and whoever may answer it', () => {
    const { audience, heard } = recording();
    route('approval', { session, also: other, approval: {}, approvers: [bo], turnUser: ann }, audience);
    route('approval', { session, also: session, approval: {}, approvers: [], turnUser: ann }, audience);
    route('approval', { approval: {}, approvers: [bo], turnUser: ann }, audience);
    expect(heard).toEqual([
      ['session:ses_1', 'approval'], ['session:ses_2', 'approval'], ['people:act_bo,act_ann', 'approval'],
      ['session:ses_1', 'approval'], ['people:act_ann', 'approval'],
      ['people:act_bo,act_ann', 'approval'],
    ]);
  });

  it('send hub-wide changes to everyone, pairings to admins, and a person’s own to them', () => {
    const { audience, heard } = recording();
    route('notification', { notification: { user: ann } }, audience);
    route('system.status', { system: 'fs', status: 'connected' }, audience);
    route('pairing', { pairing: {} }, audience);
    route('identity', { identity: {} }, audience);
    route('catalog.changed', {}, audience);
    route('fn.stats', { fn, system: 'fs', stats: {} }, audience);
    route('resource.forms', { uri: 'fs://a', forms: [] }, audience);
    route('context.changed', { name: 'hub/note' }, audience);
    route('ctx.trace.step', { trace: 'ctr_1', by: bo, step: {} }, audience);
    route('context.source', { source: 'csr_1', group: 'g', change: {}, to: [ann, bo] }, audience);
    expect(heard).toEqual([
      ['people:act_ann', 'notification'], ['everyone', 'system'], ['everyone', 'capabilities'], ['admins', 'pairing'], ['everyone', 'identity'], ['everyone', 'capabilities'],
      ['seeing', 'fn'], ['everyone', 'resource'], ['seeing', 'context'], ['people:act_bo', 'trace'], ['people:act_ann,act_bo', 'source'],
    ]);
  });

  it('adds a chat shared with someone to their list, and takes one no longer shared away', () => {
    const { audience, heard } = recording();
    route('session.shared', { session: summary, user: bo, access: 'viewer' }, audience);
    route('session.shared', { session: summary, user: bo, access: 'none' }, audience);
    expect(heard).toEqual([['people:act_bo', 'session'], ['people:act_bo', 'session-deleted'], ['leave:act_bo', 'ses_1']]);
  });
});

/** A socket as the server hands it to the event guards. */
function socket(id: number): WsConn {
  return { id, req: new Request('http://hub/ws'), send: () => undefined, subs: new Set(), streams: new Map(), calls: new Map() };
}

describe('a chat no longer shared', () => {
  it('ends the person’s sockets watching it, after its last event went out, and leaves the rest', async () => {
    const bus = new MemoryEventBus(() => undefined);
    const store = await testStore();
    const sent: unknown[][] = [];
    const emit: WebEmit = (name, ...args) => { sent.push([name, ...args]); };
    const ended: Array<[number, number, string]> = [];
    const relay = new BusEventRelay({ bus, store });
    relay.start(emit, { close: () => { throw new Error('ended, not closed'); }, end: (conn, code, reason) => { ended.push([conn.id, code, reason]); } });
    const signIn = AuthSessionId.parse('aus_1');
    relay.listen(socket(1), { user: bo, session: signIn, watches: session });
    relay.listen(socket(2), { user: bo, session: signIn, watches: other });
    relay.listen(socket(3), { user: ann, session: AuthSessionId.parse('aus_2'), watches: session });
    bus.publish('session.shared', { session: summary, user: bo, access: 'none', by: ann });
    await settle();
    await new Promise((resolve) => setImmediate(resolve));
    expect(sent).toContainEqual(['user', { user: bo }, { type: 'session-deleted', session }]);
    expect(ended).toEqual([[1, ACCESS_CHANGED_CLOSE, 'access changed']]);

    // a socket is forgotten as watching it: sharing it away again ends nothing more
    bus.publish('session.shared', { session: summary, user: bo, access: 'none', by: ann });
    await settle();
    await new Promise((resolve) => setImmediate(resolve));
    expect(ended).toHaveLength(1);
  });

  it('closes its subscriptions when the server can’t end the socket', async () => {
    const bus = new MemoryEventBus(() => undefined);
    const closed: number[] = [];
    const relay = new BusEventRelay({ bus, store: await testStore() });
    relay.start(() => undefined, { close: (conn) => { closed.push(conn.id); } });
    relay.listen(socket(7), { user: bo, session: AuthSessionId.parse('aus_1'), watches: session });
    bus.publish('session.shared', { session: summary, user: bo, access: 'none', by: ann });
    await settle();
    await new Promise((resolve) => setImmediate(resolve));
    expect(closed).toEqual([7]);
  });
});
