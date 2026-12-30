/**
 * "Branch from here" on the web API: `branchSession` hands the chat module a chat the person sees, and a branch's copied
 * cards read the original chat's runs through the branch (`mayView`): only the runs of the turns the branch copied.
 */
import { describe, expect, it } from 'vitest';
import { IDS, mintId, MessageId, QualifiedName, SessionId, type ActorId, type Session, type Tokens, type TurnId } from '@fnloom/core';
import { ScryptHasher } from '../hash.ts';
import { rig, severalPeople, testSettings, webRig } from '../testing/rig.ts';
import { makeRun } from '../../chat/testing.ts';

const chatId = SessionId.parse('ses_chat');
const message = MessageId.parse('msg_1');

const chat = (owner: ActorId, fields: Partial<Session> = {}): Session => ({
  id: chatId, title: 'Plans', owner, agent: QualifiedName.parse('hub/chat'), participants: [{ actor: owner, role: 'owner', notify: 'all', joinedAt: 1 }], systems: 'all', tools: [], context: [],
  status: 'idle', transcript: [], createdAt: 1, updatedAt: 1, archived: false, ...fields,
});

describe('branching on the web API', () => {
  it('branches a chat the person sees, as them, and 404s one they do not', async () => {
    const asked: unknown[] = [];
    const r = await rig({
      chat: {
        sessions: {
          get: (id, viewer) => Promise.resolve(id === chatId ? chat(viewer) : undefined),
          branch: (input) => { asked.push(input); return Promise.resolve(chat(input.by, { id: SessionId.parse('ses_branch'), title: 'Plans (branch)', branchOf: chatId, branchAt: input.message })); },
        },
      },
    }, testSettings());
    const web = await webRig(r);
    const tokens = await web.admin();
    const made = await web.client.call('branchSession', { session: chatId, message, keep: 'before' }, web.as(tokens));
    expect(made).toMatchObject({ id: 'ses_branch', branchOf: chatId, branchAt: message, title: 'Plans (branch)' });
    expect(asked).toEqual([{ session: chatId, message, keep: 'before', by: tokens.user.id }]);
    await expect(web.client.call('branchSession', { session: SessionId.parse('ses_none'), message }, web.as(tokens))).rejects.toMatchObject({ status: 404 });
  });

  it('shows a member a run of a chat they no longer see through their branch of it, only a run of a turn the branch copied', async () => {
    const seen: Array<{ session: SessionId; viewer: ActorId; turn: TurnId }> = [];
    const copied = IDS.turn.parse('trn_copied');
    const after = IDS.turn.parse('trn_after');
    const early = makeRun({ id: IDS.run.parse('run_early'), fn: 'hub/chat', turn: copied, session: chatId, actor: mintId('actor'), createdAt: 100 });
    // made before the branch, but in a turn after its cut
    const late = makeRun({ id: IDS.run.parse('run_late'), fn: 'hub/chat', turn: after, session: chatId, actor: mintId('actor'), createdAt: 100 });
    const r = await rig({
      chat: {
        sessions: {
          // the member is no longer in the chat
          get: () => Promise.resolve(undefined),
          // their branch holds a copy of the first turn only
          throughBranches: (session, viewer, turn) => { seen.push({ session, viewer, turn }); return Promise.resolve(turn === copied); },
        },
      },
      execution: { runs: { get: (id) => Promise.resolve(id === early.id ? early : id === late.id ? late : undefined) } },
    }, testSettings(), { capabilities: severalPeople() });
    const web = await webRig(r);
    await web.admin();
    const id = mintId('actor');
    await r.store.table('actors').insert({ id, kind: 'user', name: 'Mem', about: '', email: 'mem@example.com', role: 'member', createdAt: 1, disabled: false });
    await r.store.table('credentials').insert({ user: id, kind: 'password', secretHash: await new ScryptHasher(10).hash('member password'), createdAt: 1 });
    const member: Tokens = await web.client.call('signIn', { email: 'mem@example.com', password: 'member password' });
    expect((await web.client.call('run', { run: early.id }, web.as(member))).id).toBe(early.id);
    await expect(web.client.call('run', { run: late.id }, web.as(member))).rejects.toMatchObject({ status: 404 });
    expect(seen).toEqual([{ session: chatId, viewer: id, turn: copied }, { session: chatId, viewer: id, turn: after }]);
  });
});
