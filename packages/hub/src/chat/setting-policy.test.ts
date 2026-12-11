/**
 * A chat as its turns run it under the chat settings policy (`runningChat`): what its owner's admin locked is the
 * admin's in a chat made before the lock too, and each person hears about it as their own rules say.
 */
import { ActorId, CHAT_SETTINGS_POLICY_OPTION, QualifiedName, SessionId, SystemName, type ChatSettingsPolicy, type Session } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { testStore } from '../testing.ts';
import { runningChat } from './setting-policy.ts';

const OWNER = ActorId.parse('act_owner');
const FRIEND = ActorId.parse('act_friend');
const TEAM = ActorId.parse('act_team');
const AGENT = ActorId.parse('act_agent');

const chat: Session = {
  id: SessionId.parse('ses_old'), title: 'Old', owner: OWNER, agent: QualifiedName.parse('hub/chat'),
  participants: [
    { actor: OWNER, role: 'owner', notify: 'none', joinedAt: 1 },
    { actor: FRIEND, role: 'member', notify: 'none', joinedAt: 1 },
    { actor: AGENT, role: 'agent', notify: 'none', joinedAt: 1 },
  ],
  systems: [SystemName.parse('fs')], compactionSettings: { threshold: 50 }, model: { model: 'big' },
  tools: [], context: [], status: 'idle', transcript: [], createdAt: 1, updatedAt: 1, archived: false,
};

async function withPolicy(value: ChatSettingsPolicy) {
  const store = await testStore();
  await store.table('hubOptions').put({ key: CHAT_SETTINGS_POLICY_OPTION, value, setBy: OWNER, updatedAt: 1 });
  return store;
}

describe('a chat as its turns run it', () => {
  it('is the chat itself when no policy is set', async () => {
    expect(await runningChat(await testStore(), chat)).toBe(chat);
  });

  it('uses the owner’s locked systems, compaction and model, and each person’s own notify rules', async () => {
    const store = await withPolicy({
      everyone: { systems: { lock: true }, compaction: { lock: true }, model: { default: { model: 'small' }, lock: true } },
      actors: [{ actor: TEAM, rules: { notify: { default: 'replies', lock: true } } }],
    });
    await store.table('memberships').insert({ group: TEAM, user: FRIEND, addedBy: OWNER, addedAt: 1 });
    const running = await runningChat(store, chat);
    expect(running).toMatchObject({ systems: 'all', model: { model: 'small' } });
    expect(running.compactionSettings).toBeUndefined();
    // the friend's team locks notify; the owner's rules don't, and the agent hears nothing either way
    expect(running.participants.map((p) => [p.actor, p.notify])).toEqual([[OWNER, 'none'], [FRIEND, 'replies'], [AGENT, 'none']]);
    // only read: the chat row keeps its own values
    expect(chat.systems).toEqual(['fs']);
  });
});
