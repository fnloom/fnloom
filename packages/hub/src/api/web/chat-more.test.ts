/**
 * More of the chat endpoints: deleting and sharing a chat the person sees (naming someone else needs a hub that
 * shares with people; taking someone out never does), the people in a chat by name, and a chat's limits (a subagent's
 * chat its own, else the hub's with its agent's step limit when the chat sets none).
 */
import { describe, expect, it } from 'vitest';
import {
  ActorId, mintId, QualifiedName, RunId, SessionId, TurnId, type FnRecord, type ResolvedLimits, type Session,
} from '@fnloom/core';
import { rig, severalPeople, testSettings, webRig, type Fakes } from '../testing/rig.ts';
import type { Capabilities } from '@fnloom/core';

const sessionId = SessionId.parse('ses_1');
const agent = QualifiedName.parse('hub/chat');

const session = (owner: ActorId, fields: Partial<Session> = {}): Session => ({
  id: sessionId, title: 'Plans', owner, agent, participants: [], systems: 'all', tools: [], context: [], status: 'idle', transcript: [], createdAt: 1, updatedAt: 1, archived: false, ...fields,
});

/** An admin signed in, and a member, on a hub with these fakes, where `ses_1` is visible to both (made by `make`). */
async function signedIn(fakes: Fakes, make: (owner: ActorId) => Session = (owner) => session(owner), capabilities?: Capabilities) {
  const r = await rig({
    ...fakes,
    chat: { ...fakes.chat, sessions: { get: (id, viewer) => Promise.resolve(id === sessionId ? make(viewer) : undefined), ...fakes.chat?.sessions } },
  }, testSettings(), capabilities === undefined ? {} : { capabilities });
  const web = await webRig(r);
  const tokens = await web.admin();
  const id = mintId('actor');
  await r.store.table('actors').insert({ id, kind: 'user', name: 'Mem', about: '', email: 'mem@example.com', role: 'member', createdAt: 1, disabled: false });
  return { r, web, as: web.as(tokens), me: tokens.user.id, memberId: id };
}

/** A record with only the fields the code under test reads. */
function partial<T>(fields: Partial<T>): T {
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- only the given fields are read
  return fields as T;
}

const limits: ResolvedLimits = { priority: 'normal', priorityFrom: { default: 'hub' }, turn: { cost: 1, time: 1_000 }, budgets: [] };

describe('more chat endpoints', () => {
  it('delete and share a chat the person sees', async () => {
    const calls: unknown[][] = [];
    const { web, as, me, memberId } = await signedIn({
      chat: {
        sessions: {
          delete: (id, by) => { calls.push(['delete', id, by]); return Promise.resolve(true); },
          share: (id, user, access, by) => { calls.push(['share', id, user, access, by]); return Promise.resolve(session(by)); },
        },
      },
    }, undefined, severalPeople());
    expect(await web.client.call('deleteSession', { session: sessionId }, as)).toEqual({ deleted: true });
    await expect(web.client.call('deleteSession', { session: SessionId.parse('ses_none') }, as)).rejects.toMatchObject({ status: 404 });
    expect((await web.client.call('shareSession', { session: sessionId, user: memberId, access: 'view' }, as)).id).toBe(sessionId);
    expect((await web.client.call('shareSession', { session: sessionId, user: memberId, access: 'none' }, as)).id).toBe(sessionId);
    expect(calls).toEqual([['delete', sessionId, me], ['share', sessionId, memberId, 'view', me], ['share', sessionId, memberId, 'none', me]]);
  });

  it('shares only with the person themselves on a hub for one person, and can always take someone out', async () => {
    const shared: unknown[] = [];
    const { web, as, memberId } = await signedIn({ chat: { sessions: { share: (_id, user, access, by) => { shared.push([user, access]); return Promise.resolve(session(by)); } } } });
    await expect(web.client.call('shareSession', { session: sessionId, user: memberId, access: 'send' }, as)).rejects.toMatchObject({ status: 403 });
    await web.client.call('shareSession', { session: sessionId, user: memberId, access: 'none' }, as);
    expect(shared).toEqual([[memberId, 'none']]);
  });

  it('names the people in a chat, with an email for people only', async () => {
    const stranger = ActorId.parse('act_gone');
    const agentActor = ActorId.parse('act_agent');
    const { r, web, as, me } = await signedIn({}, (owner) => session(owner, {
      participants: [
        { actor: owner, role: 'owner', notify: 'all', joinedAt: 1 }, { actor: agentActor, role: 'agent', notify: 'none', joinedAt: 1 }, { actor: stranger, role: 'viewer', notify: 'all', joinedAt: 1 },
      ],
    }));
    await r.store.table('actors').insert({ id: agentActor, kind: 'agent', name: 'Helper', about: '', fn: agent, createdAt: 1, disabled: false });
    const people = await web.client.call('sessionPeople', { session: sessionId }, as);
    expect(people).toEqual([
      { actor: me, role: 'owner', name: 'Admin', email: 'admin@example.com' },
      { actor: agentActor, role: 'agent', name: 'Helper' },
      { actor: stranger, role: 'viewer', name: 'Someone' },
    ]);
  });

  it('gives a subagent’s chat its own limits, and a chat its agent’s step limit when it sets none', async () => {
    let resolved: ResolvedLimits = limits;
    let payload: FnRecord['decl']['payload'] = { instructions: 'Help.', tools: [], canLoad: 'none', maxTools: 10, context: [], hooks: [], toolExecution: 'parallel', maxIterations: 12 };
    let subagent: Session['subagent'];
    const { web, as } = await signedIn({
      execution: { limits: { resolve: () => Promise.resolve(resolved) } },
      catalog: { fn: (name) => Promise.resolve(name === agent ? partial<FnRecord>({ name, decl: partial<FnRecord['decl']>({ payload }) }) : undefined) },
    }, (owner) => session(owner, subagent === undefined ? {} : { subagent }));

    expect((await web.client.call('limits', { session: sessionId }, as)).turn).toEqual({ cost: 1, time: 1_000, steps: 12 });
    // an agent whose payload can't be read gives no step limit
    payload = 'not a payload';
    expect((await web.client.call('limits', { session: sessionId }, as)).turn).toEqual({ cost: 1, time: 1_000 });
    // the chat's own step limit stands
    resolved = { ...limits, turn: { ...limits.turn, steps: 3 } };
    expect((await web.client.call('limits', { session: sessionId }, as)).turn.steps).toBe(3);

    subagent = {
      run: RunId.parse('run_sub'), turn: TurnId.parse('trn_sub'), level: 1, depthLeft: 0,
      limits: { maxSpend: 0.5, timeout: 60_000, depth: 0, maxSteps: 40, maxTokens: 50_000, maxCalls: 9 },
    };
    expect((await web.client.call('limits', { session: sessionId }, as)).turn).toEqual({ cost: 0.5, time: 60_000, steps: 40, tokens: 50_000, calls: 9 });
    subagent = { ...subagent, limits: { maxSpend: 0.5, timeout: 60_000, depth: 0 } };
    expect((await web.client.call('limits', { session: sessionId }, as)).turn).toEqual({ cost: 0.5, time: 60_000 });
  });

  it('holds a message for the chat\'s runs ("Wait for these") and sends it now or calls it off for the person', async () => {
    const calls: unknown[] = [];
    const { web, as, me } = await signedIn({
      chat: {
        turns: {
          send: (input) => { calls.push(['send', input.waitFor]); return Promise.reject(new Error('not sent here')); },
          hold: (input) => { calls.push(['hold', input]); return Promise.resolve(input.action === 'now'); },
        },
      },
    });
    const turn = TurnId.parse('trn_held');
    expect(await web.client.call('hold', { session: sessionId, turn, action: 'now' }, as)).toEqual({ released: true });
    expect(await web.client.call('hold', { session: sessionId, turn, action: 'cancel' }, as)).toEqual({ released: false });
    await expect(web.client.call('hold', { session: SessionId.parse('ses_none'), turn, action: 'now' }, as)).rejects.toMatchObject({ status: 404 });
    await expect(web.client.call('send', { session: sessionId, parts: [{ type: 'text', text: 'after' }], client: { timeZone: 'UTC', locale: 'en', now: 0 }, waitFor: [RunId.parse('run_a')] }, as)).rejects.toBeDefined();
    expect(calls).toEqual([
      ['hold', { session: sessionId, turn, action: 'now', by: me }], ['hold', { session: sessionId, turn, action: 'cancel', by: me }], ['send', [RunId.parse('run_a')]],
    ]);
  });
});
