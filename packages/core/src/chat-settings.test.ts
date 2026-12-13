import { describe, expect, it } from 'vitest';
import {
  changedSettings, changeLine, chatDefaults, chatInstructionsXml, CHAT_SETTINGS, describeChanges, detailFrom, detailShape, instructionsToTell, lockedChat, lockedNotify, lockedSession,
  policyProblems, resolveChatPolicy, settingsChangedXml, type ToldSettingsOf,
} from './chat-settings.ts';
import { CHAT_SETTING_KEYS, EMPTY_CHAT_POLICY } from './chat-policy.ts';
import { ActorId, CompactionId, InstanceName, QualifiedName, SessionId, SystemName } from './primitives.ts';
import { reasonRequest } from './reasoning.ts';
import type { Session } from './records/chat.ts';

const ME = ActorId.parse('act_me');
const TEAM = ActorId.parse('act_team');

describe('Detail levels', () => {
  it('map each older "Hide reasoning" and "Group fn calls" pair to the one level it was', () => {
    expect(detailFrom({})).toBe('grouped-reasoning');
    expect(detailFrom({ groupRuns: true, hideReasoning: false })).toBe('grouped-reasoning');
    expect(detailFrom({ groupRuns: true, hideReasoning: true })).toBe('grouped');
    expect(detailFrom({ groupRuns: false, hideReasoning: false })).toBe('detailed-reasoning');
    expect(detailFrom({ groupRuns: false, hideReasoning: true })).toBe('detailed');
    expect(detailFrom({ hideReasoning: true })).toBe('grouped');
  });

  it('draw as their names say, Dense opening to Grouped with reasoning', () => {
    expect(detailShape('detailed-reasoning')).toEqual({ grouped: false, reasoning: true, dense: false });
    expect(detailShape('detailed')).toEqual({ grouped: false, reasoning: false, dense: false });
    expect(detailShape('grouped-reasoning')).toEqual({ grouped: true, reasoning: true, dense: false });
    expect(detailShape('grouped')).toEqual({ grouped: true, reasoning: false, dense: false });
    expect(detailShape('dense')).toEqual({ grouped: true, reasoning: true, dense: true });
  });
});

describe('the chat settings policy', () => {
  it('lists every setting once, each in a section', () => {
    expect(CHAT_SETTINGS.map((one) => one.key).sort()).toEqual([...CHAT_SETTING_KEYS].sort());
  });

  it('resolves everyone’s rules, then each group’s, then the person’s own, field by field', () => {
    const policy = {
      everyone: { model: { default: { model: 'small' }, lock: true }, instructions: { hide: true }, detail: { default: 'dense' } },
      actors: [{ actor: TEAM, rules: { model: { lock: false }, citations: { lock: true } } }, { actor: ME, rules: { citations: { default: true } } }],
    };
    expect(resolveChatPolicy(EMPTY_CHAT_POLICY, { id: ME })).toEqual({ settings: {} });
    expect(resolveChatPolicy(policy, { id: ActorId.parse('act_other') }).settings).toEqual({
      model: { default: { model: 'small' }, locked: true, hidden: false }, instructions: { locked: false, hidden: true }, detail: { default: 'dense', locked: false, hidden: false },
    });
    expect(resolveChatPolicy(policy, { id: ME, groups: new Set([TEAM]) }).settings).toEqual({
      model: { default: { model: 'small' }, locked: false, hidden: false }, instructions: { locked: false, hidden: true }, detail: { default: 'dense', locked: false, hidden: false },
      citations: { default: true, locked: true, hidden: false },
    });
  });

  it('refuses a default that doesn’t fit, a default for a setting that takes none, a lock on a view, a person twice', () => {
    expect(policyProblems({ everyone: { detail: { default: 'dense' }, model: { default: { model: 'x' } }, mode: { default: { type: 'static' } } }, actors: [] })).toEqual([]);
    expect(policyProblems({ everyone: { detail: { default: 'loud' } }, actors: [] })).toHaveLength(1);
    expect(policyProblems({ everyone: { systems: { default: 'all' } }, actors: [] })).toHaveLength(1);
    expect(policyProblems({ everyone: { cost: { lock: true } }, actors: [] })).toHaveLength(1);
    expect(policyProblems({ everyone: {}, actors: [{ actor: ME, rules: {} }, { actor: ME, rules: {} }] })).toHaveLength(1);
  });

  it('finds what a patch changes, ignoring values it already holds', () => {
    const chat = { agent: QualifiedName.parse('hub/chat'), model: { model: 'a' }, systems: 'all' as const, instructions: 'x' };
    expect(changedSettings(chat, { model: { model: 'a' }, instructions: 'x', agent: QualifiedName.parse('hub/chat') })).toEqual([]);
    expect(changedSettings(chat, { model: null, instructions: 'y', citations: false, reasoning: { effort: 'low' }, priority: 'urgent' })).toEqual(['model', 'instructions', 'reasoningEffort', 'priority']);
    expect(changedSettings(chat, { citations: true, systems: [] })).toEqual(['citations', 'systems']);
  });

  it('runs a chat with the admin’s locked values, and starts a new one with their defaults', () => {
    const view = resolveChatPolicy({ everyone: { model: { default: { model: 'small' }, lock: true }, instructions: { lock: true }, citations: { default: true }, reasoningEffort: { default: 'low', lock: true } }, actors: [] }, { id: ME });
    const chat = { model: { model: 'big' }, instructions: 'Be a pirate.', citations: false, reasoning: { effort: 'high' as const, keep: 'keep' as const } };
    expect(lockedSession(chat, view)).toEqual({ model: { model: 'small' }, citations: false, reasoning: { effort: 'low', keep: 'keep' } });
    expect(chatDefaults(view)).toEqual({ model: { model: 'small' }, citations: true, reasoning: { effort: 'low' } });
  });

  it('runs a chat made before a lock by it: systems, compaction and notify too', () => {
    const view = resolveChatPolicy({ everyone: { systems: { lock: true }, compaction: { lock: true }, notify: { default: 'replies', lock: true } }, actors: [] }, { id: ME });
    const chat: Session = {
      id: SessionId.parse('ses_old'), title: 'Old', owner: ME, agent: QualifiedName.parse('hub/chat'), participants: [{ actor: ME, role: 'owner', notify: 'none', joinedAt: 1 }],
      systems: [SystemName.parse('fs')], instances: { [SystemName.parse('fs')]: [InstanceName.parse('work')] }, compactionSettings: { threshold: 50 }, model: { model: 'big' },
      tools: [], context: [], status: 'idle', transcript: [], createdAt: 1, updatedAt: 1, archived: false,
    };
    const running = lockedChat(chat, view);
    expect(running.systems).toBe('all');
    expect(running.instances).toEqual({ fs: ['work'] });
    expect(running.compactionSettings).toBeUndefined();
    expect(running.model).toEqual({ model: 'big' });
    expect(lockedNotify('none', view)).toBe('replies');
    // locked with no default: what a new chat's person starts with
    expect(lockedNotify('none', resolveChatPolicy({ everyone: { notify: { lock: true } }, actors: [] }, { id: ME }))).toBe('all');
    // nothing locked: the chat as it is
    expect(lockedChat(chat, resolveChatPolicy(EMPTY_CHAT_POLICY, { id: ME }))).toEqual(chat);
    expect(lockedNotify('none', resolveChatPolicy(EMPTY_CHAT_POLICY, { id: ME }))).toBe('none');
  });
});

describe('telling the model', () => {
  const before: ToldSettingsOf = { agent: QualifiedName.parse('hub/chat'), systems: 'all', model: { model: 'a' }, instructions: 'Be brief.' };

  it('describes the changes old → new, and says them in one line', () => {
    const changes = describeChanges(before, { ...before, model: { model: 'b' }, instructions: 'Be thorough.', citations: true });
    expect(changes).toEqual([
      { setting: 'model', label: 'Model', from: 'a', to: 'b' },
      { setting: 'instructions', label: 'Instructions', from: 'Be brief.', to: 'Be thorough.' },
      { setting: 'citations', label: 'Use citations', from: 'Off', to: 'On' },
    ]);
    expect(describeChanges(before, before)).toEqual([]);
    expect(changeLine(changes.slice(0, 1))).toBe('Switched model to b');
    expect(changeLine(changes.slice(1, 2))).toBe('Changed the chat’s instructions');
    expect(changeLine(changes)).toBe('Changed model, instructions and use citations');
    expect(changeLine([{ setting: 'instructions', label: 'Instructions', from: 'x' }])).toBe('Removed the chat’s instructions');
  });

  it('names fn modes by the labels the composer shows, older lines included', () => {
    const changes = describeChanges({ ...before, fnMode: 'delete' }, { ...before, fnMode: 'full' });
    expect(changes).toEqual([{ setting: 'fnMode', label: 'Fn mode', from: 'Up to delete', to: 'Full access' }]);
    expect(changeLine(changes)).toBe('Changed fn mode to Full access');
    // a line saved before the labels kept the mode's id
    expect(changeLine([{ setting: 'fnMode', label: 'Fn mode', from: 'read', to: 'auto' }])).toBe('Changed fn mode to Auto');
    expect(settingsChangedXml([{ setting: 'fnMode', label: 'Fn mode', from: 'read', to: 'full' }])).toContain('- Fn mode: Read only → Full access.');
  });

  it('tells settings changes in a block, leaving instructions and systems to their own blocks', () => {
    const xml = settingsChangedXml(describeChanges(before, { ...before, model: undefined, instructions: 'new', systems: [] }));
    expect(xml).toBe('<settings_changed note="The person changed these chat settings since their last message.">\n- Model: a → the agent’s own.\n</settings_changed>');
    expect(settingsChangedXml([{ setting: 'instructions', label: 'Instructions', to: 'x' }])).toBeUndefined();
  });

  it('tells the instructions the first time, when they change or go, and again after a compaction', () => {
    const compaction = CompactionId.parse('cmp_1');
    expect(instructionsToTell(undefined, undefined, undefined)).toBeUndefined();
    expect(instructionsToTell(undefined, 'Be brief.', undefined)).toEqual({ why: 'first', text: 'Be brief.' });
    expect(instructionsToTell({ text: 'Be brief.' }, 'Be brief.', undefined)).toBeUndefined();
    expect(instructionsToTell({ text: 'Be brief.' }, 'Be thorough.', undefined)).toEqual({ why: 'changed', text: 'Be thorough.' });
    expect(instructionsToTell({ text: 'Be brief.' }, undefined, undefined)).toEqual({ why: 'changed', text: undefined });
    expect(instructionsToTell({}, undefined, compaction)).toBeUndefined();
    expect(instructionsToTell({ text: 'Be brief.' }, 'Be brief.', compaction)).toEqual({ why: 'again', text: 'Be brief.' });
    expect(chatInstructionsXml('Use <b> tags', 'first')).toMatch(/^<chat_instructions note="[^"]+">\nUse &lt;b> tags\n<\/chat_instructions>$/);
    expect(chatInstructionsXml(undefined, 'changed')).toContain('removed');
  });

  it('asks aeye for the chat’s reasoning effort and context', () => {
    expect(reasonRequest(undefined)).toBeUndefined();
    expect(reasonRequest({})).toBeUndefined();
    expect(reasonRequest({ effort: 'off' })).toEqual({ effort: 'none' });
    expect(reasonRequest({ effort: 'high', keep: 'keep' })).toEqual({ effort: 'high', context: 'all_turns' });
    expect(reasonRequest({ keep: 'drop' })).toEqual({ context: 'current_turn' });
  });
});
