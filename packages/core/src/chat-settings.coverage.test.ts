/**
 * Chat settings beyond the main tests: every field a patch can change, the one-change lines for each kind of setting,
 * how model choices read, and instances in the systems line.
 */
import { describe, expect, it } from 'vitest';
import { changedSettings, changeLine, chatSetting, describeChanges, modelChoiceText, type ToldSettingsOf } from './chat-settings.ts';
import type { ChatSettingKey } from './chat-policy.ts';
import { ChatModeConfig, ContextorConfig } from './modes.ts';
import { InstanceName, QualifiedName, SystemName } from './primitives.ts';

const AGENT = QualifiedName.parse('hub/chat');

describe('chatSetting', () => {
  it('reads a setting’s entry, and refuses a key it doesn’t know', () => {
    expect(chatSetting('model')).toMatchObject({ key: 'model', label: 'Model', section: 'model' });
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- a key from outside the types, as a stale caller would send
    expect(() => chatSetting('nope' as ChatSettingKey)).toThrow('no chat setting nope');
  });
});

describe('changedSettings, field by field', () => {
  const chat = {
    agent: AGENT, systems: 'all' as const, model: { model: 'a' }, mode: ChatModeConfig.parse({ type: 'tools' }), contextor: ContextorConfig.parse({ type: 'plain' }),
    fnMode: 'read' as const, instructions: undefined, citations: true, reasoning: { effort: 'low' as const, keep: 'keep' as const }, compactionSettings: { threshold: 50 },
  };

  it('counts each field set to something new', () => {
    expect(changedSettings(chat, {
      agent: QualifiedName.parse('hub/other'), mode: ChatModeConfig.parse({ type: 'static' }), contextor: ContextorConfig.parse({ type: 'graph' }), fnMode: 'write',
      instructions: 'Be brief.', citations: false, reasoning: { effort: 'low', keep: 'drop' }, compactionSettings: { threshold: 60 }, notify: 'replies',
    })).toEqual(['agent', 'mode', 'contextor', 'fnMode', 'instructions', 'citations', 'reasoningKeep', 'compaction', 'notify']);
  });

  it('counts nothing for fields set to what they hold', () => {
    expect(changedSettings(chat, {
      mode: ChatModeConfig.parse({ type: 'tools' }), contextor: ContextorConfig.parse({ type: 'plain' }), fnMode: 'read', instructions: null, citations: true,
      reasoning: { effort: 'low', keep: 'keep' }, systems: 'all', compactionSettings: { threshold: 50 },
    })).toEqual([]);
  });

  it('counts naming instances as a systems change', () => {
    expect(changedSettings(chat, { instances: {} })).toEqual(['systems']);
  });
});

describe('changeLine for one change', () => {
  it('says citations on and off, a model switched back, and a setting set or reset', () => {
    expect(changeLine([{ setting: 'citations', label: 'Use citations', from: 'Off', to: 'On' }])).toBe('Turned citations on');
    expect(changeLine([{ setting: 'citations', label: 'Use citations', from: 'On', to: 'Off' }])).toBe('Turned citations off');
    expect(changeLine([{ setting: 'model', label: 'Model', from: 'a' }])).toBe('Switched back to the agent’s model');
    expect(changeLine([{ setting: 'instructions', label: 'Instructions', to: 'Be brief.' }])).toBe('Set the chat’s instructions');
    expect(changeLine([{ setting: 'mode', label: 'Chat mode', to: 'Static toolset' }])).toBe('Changed chat mode to Static toolset');
    expect(changeLine([{ setting: 'mode', label: 'Chat mode', from: 'Static toolset' }])).toBe('Set chat mode back to the agent’s');
  });
});

describe('modelChoiceText', () => {
  it('reads a model, a category, automatic choice, or nothing', () => {
    expect(modelChoiceText(undefined)).toBeUndefined();
    expect(modelChoiceText({ model: 'gpt' })).toBe('gpt');
    expect(modelChoiceText({ category: 'fast' })).toBe('the fast category');
    expect(modelChoiceText({ auto: { cost: 1 } })).toBe('automatic choice');
  });
});

describe('describeChanges in words', () => {
  const before: ToldSettingsOf = { agent: AGENT, systems: 'all', model: { category: 'fast' } };

  it('names the mode, contextor, reasoning and fn mode, and the systems with their instances', () => {
    const after: ToldSettingsOf = {
      ...before, model: { auto: {} }, mode: ChatModeConfig.parse({ type: 'static' }), contextor: ContextorConfig.parse({ type: 'suggest' }), fnMode: 'write',
      reasoning: { effort: 'high', keep: 'drop' }, systems: [SystemName.parse('fs'), SystemName.parse('web')],
      instances: { [SystemName.parse('fs')]: [InstanceName.parse('work'), InstanceName.parse('home')] },
    };
    expect(describeChanges(before, after)).toEqual([
      { setting: 'model', label: 'Model', from: 'the fast category', to: 'automatic choice' },
      { setting: 'reasoningEffort', label: 'Reasoning effort', to: 'High' },
      { setting: 'reasoningKeep', label: 'Keep reasoning between turns', to: 'This turn only' },
      { setting: 'mode', label: 'Chat mode', to: 'Static toolset' },
      { setting: 'fnMode', label: 'Fn mode', to: 'Up to write' },
      { setting: 'contextor', label: 'Context', to: 'Suggestions' },
      { setting: 'systems', label: 'Systems', from: 'All systems', to: 'fs, web (instances: fs: work, home)' },
    ]);
    expect(describeChanges(after, { ...after, systems: [], instances: {} }).at(-1)).toMatchObject({ setting: 'systems', to: 'No systems' });
  });
});
