/**
 * The chat settings policy over the web API (`core/chat-settings.ts`, `chat/setting-policy.ts`): admins set a default,
 * a lock or a hide per setting, for everyone or a person or group; each person reads their own rules; a locked setting
 * can't be changed by API (a chat's, a compare variant's or the person's own view), and a new chat starts with the
 * admin's defaults. A change the person makes themselves leaves its line in the chat; the agent's doesn't.
 */
import { mintId, QualifiedName, SessionId, UserView, type ActorId, type Session, type SessionPatch, type Tokens } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { ScryptHasher } from '../hash.ts';
import { rig, severalPeople, testSettings, webRig } from '../testing/rig.ts';
import { personOperations } from '../person-ops.ts';

const sessionId = SessionId.parse('ses_policy');

function chatOf(owner: ActorId, fields: Partial<Session> = {}): Session {
  return {
    id: sessionId, title: 'Plans', owner, agent: QualifiedName.parse('hub/chat'), participants: [], systems: 'all', tools: [], context: [], status: 'idle',
    transcript: [], createdAt: 1, updatedAt: 1, archived: false, ...fields,
  };
}

/** A hub whose chats are one in-memory chat, recording each update and whether it was the person's own. */
async function hubWithChat() {
  const updates: Array<{ patch: SessionPatch; explicit: boolean }> = [];
  let row: Session | undefined;
  const r = await rig({
    chat: {
      sessions: {
        create: (input) => { row = chatOf(input.owner, { agent: input.agent ?? QualifiedName.parse('hub/chat') }); return Promise.resolve(row); },
        get: () => Promise.resolve(row),
        update: (_id, patch, _by, options) => {
          updates.push({ patch, explicit: options?.explicit === true });
          const { model, instructions, ...rest } = patch;
          row = { ...(row ?? chatOf(_by)), ...(model === undefined || model === null ? {} : { model }), ...(instructions === undefined || instructions === null ? {} : { instructions }), ...(rest.citations === undefined ? {} : { citations: rest.citations }) };
          return Promise.resolve(row);
        },
      },
    },
  }, testSettings(), { capabilities: severalPeople() });
  const web = await webRig(r);
  const admin = web.as(await web.admin());
  const id = mintId('actor');
  await r.store.table('actors').insert({ id, kind: 'user', name: 'Mem', about: '', email: 'mem@example.com', role: 'member', createdAt: 1, disabled: false });
  await r.store.table('credentials').insert({ user: id, kind: 'password', secretHash: await new ScryptHasher(10).hash('member password'), createdAt: 1 });
  const tokens: Tokens = await web.client.call('signIn', { email: 'mem@example.com', password: 'member password' });
  return { r, web, admin, member: web.as(tokens), memberId: id, updates };
}

describe('the chat settings policy', () => {
  it('resolves everyone’s rules, then a group’s, then the person’s own, and only admins set them', async () => {
    const { r, web, admin, member, memberId } = await hubWithChat();
    const group = mintId('actor');
    await r.store.table('actors').insert({ id: group, kind: 'group', name: 'Team', about: '', createdAt: 1, disabled: false });
    await r.store.table('memberships').insert({ group, user: memberId, addedBy: memberId, addedAt: 1 });
    await expect(web.client.call('setChatSettingsPolicy', { value: { everyone: {}, actors: [] } }, member)).rejects.toMatchObject({ status: 403 });
    await web.client.call('setChatSettingsPolicy', {
      value: {
        everyone: { detail: { default: 'dense' }, instructions: { hide: true }, citations: { default: true, lock: true } },
        actors: [{ actor: group, rules: { detail: { lock: true } } }, { actor: memberId, rules: { citations: { lock: false } } }],
      },
    }, admin);
    expect(await web.client.call('myChatPolicy', {}, member)).toEqual({
      settings: {
        detail: { default: 'dense', locked: true, hidden: false },
        instructions: { locked: false, hidden: true },
        citations: { default: true, locked: false, hidden: false },
      },
    });
    // the admin is in no group: the detail is a default for them, not locked
    expect((await web.client.call('myChatPolicy', {}, admin)).settings.detail).toEqual({ default: 'dense', locked: false, hidden: false });
  });

  it('refuses a default that doesn’t fit its setting, or a lock on something that only shows', async () => {
    const { web, admin } = await hubWithChat();
    await expect(web.client.call('setChatSettingsPolicy', { value: { everyone: { detail: { default: 'sideways' } }, actors: [] } }, admin)).rejects.toMatchObject({ status: 400 });
    await expect(web.client.call('setChatSettingsPolicy', { value: { everyone: { cost: { lock: true } }, actors: [] } }, admin)).rejects.toMatchObject({ status: 400 });
    await expect(web.client.call('setChatSettingsPolicy', { value: { everyone: { priority: { default: 'urgent' } }, actors: [] } }, admin)).rejects.toMatchObject({ status: 400 });
  });

  it('starts a new chat with the admin’s defaults, and refuses a change to a locked setting by API', async () => {
    const { web, admin, member, updates } = await hubWithChat();
    await web.client.call('setChatSettingsPolicy', {
      value: { everyone: { model: { default: { model: 'small-model' }, lock: true }, instructions: { default: 'Be brief.' }, detail: { default: 'grouped', lock: true } }, actors: [] },
    }, admin);
    const created = await web.client.call('createSession', {}, member);
    expect(created.model).toEqual({ model: 'small-model' });
    expect(created.instructions).toBe('Be brief.');
    // the defaults are the hub's own doing: no line in the chat for them
    expect(updates.map((u) => u.explicit)).toEqual([false]);

    await expect(web.client.call('updateSession', { session: created.id, model: { model: 'big-model' } }, member)).rejects.toMatchObject({ status: 403, code: 'SETTING_LOCKED' });
    await expect(web.client.call('updateSession', { session: created.id, model: null }, member)).rejects.toMatchObject({ status: 403 });
    // setting it to what it is changes nothing, so it passes; a setting not locked changes
    await web.client.call('updateSession', { session: created.id, model: { model: 'small-model' }, instructions: 'Be thorough.' }, member);
    expect(updates.at(-1)).toEqual({ patch: { model: { model: 'small-model' }, instructions: 'Be thorough.' }, explicit: true });
    // a compare variant can't try a locked setting either
    await expect(web.client.call('compare', { session: created.id, parts: [{ type: 'text', text: 'hi' }], variants: [{ settings: { model: { model: 'big-model' } } }, { settings: {} }], client: { timeZone: 'UTC', locale: 'en', now: 1 } }, member)).rejects.toMatchObject({ status: 403 });
    // nor can the person's own view
    await expect(web.client.call('setMyChatView', { detail: 'dense' }, member)).rejects.toMatchObject({ status: 403, code: 'SETTING_LOCKED' });
    expect(await web.client.call('setMyChatView', { detail: 'grouped', diffs: 'open' }, member)).toEqual({ detail: 'grouped', diffs: 'open' });
  });

  it('leaves no change line for a change the agent makes with hub/session_update', async () => {
    const { r, updates, memberId } = await hubWithChat();
    const ops = personOperations(r.hub);
    const user = UserView.parse({ id: memberId, kind: 'user', name: 'Mem', email: 'mem@example.com', role: 'member' });
    await ops.session_create({}, user);
    await ops.session_update({ session: sessionId, instructions: 'From the agent.' }, user);
    expect(updates.at(-1)).toEqual({ patch: { instructions: 'From the agent.' }, explicit: false });
  });
});
