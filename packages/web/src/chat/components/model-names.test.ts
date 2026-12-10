/**
 * Which model a chat uses, as the chat shows it (`logic/model-names.ts`): friendly names with ids on hover, "Auto →"
 * for an automatic choice with what it came to last time, an answer's quiet model tag (several models, retries,
 * subagents), nothing at all when the hub hides model names, and the status bar's "Model:" chip.
 */
import type { AnswerModel, ChatModelView, ModelInfo } from '@fnloom/core';
import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import { answerModelWords, chatModelWords, modelName, useName } from '../logic/model-names.ts';
import { message } from '../test/fakes.ts';
import AssistantAnswer from './AssistantAnswer.vue';
import ComposerMeta from './ComposerMeta.vue';
import ModelName from './ModelName.vue';

const MODELS: ModelInfo[] = [
  { id: 'anthropic/claude-sonnet-5.5', provider: 'openrouter', name: 'Claude Sonnet 5.5', capabilities: ['chat'] },
  { id: 'nvidia/nemotron-3.5-super-vl:free', provider: 'openrouter', name: 'Nemotron 3.5 Super VL (free)', capabilities: ['chat'] },
  { id: 'gpt-6', provider: 'openai', name: 'GPT-6', capabilities: ['chat'] },
];
const ROUTED = 'nvidia/nemotron-3.5-super-vl:free';
const last = { model: 'openrouter/auto', provider: 'openrouter', routedTo: ROUTED, at: 1 };

describe('model names', () => {
  it('names a model by the hub\'s list, else by its id, and a hidden one not at all', () => {
    expect(modelName('anthropic/claude-sonnet-5.5', 'openrouter', MODELS)).toBe('Claude Sonnet 5.5');
    expect(modelName('openai/gpt-6', undefined, MODELS)).toBe('GPT-6');
    expect(modelName('someone/new-model', 'openrouter', MODELS)).toBe('someone/new-model');
    expect(modelName('', '', MODELS)).toBe('');
    expect(useName({ model: 'openrouter/auto', provider: 'openrouter', routedTo: ROUTED }, MODELS)).toBe('Auto → Nemotron 3.5 Super VL (free)');
  });

  it('says the next turn\'s model, and for an automatic one what it came to last time', () => {
    const router: ChatModelView = { shown: true, next: { source: 'default', model: 'openrouter/auto', auto: 'router' }, last };
    expect(chatModelWords(router, MODELS)).toEqual({ text: 'Auto → Nemotron 3.5 Super VL (free)', title: `Automatic: openrouter/auto picks a model for each call. Last time: ${ROUTED}.`, auto: true });
    expect(chatModelWords({ shown: true, next: { source: 'default', model: 'openrouter/auto', auto: 'router' } }, MODELS)?.text).toBe('Auto');
    const weights: ChatModelView = { shown: true, next: { source: 'chat', auto: 'weights' }, last: { model: 'gpt-6', provider: 'openai', at: 1 } };
    expect(chatModelWords(weights, MODELS)?.text).toBe('Auto → GPT-6');
    const chosen: ChatModelView = { shown: true, next: { source: 'chat', model: 'anthropic/claude-sonnet-5.5', provider: 'openrouter' } };
    expect(chatModelWords(chosen, MODELS)).toEqual({ text: 'Claude Sonnet 5.5', title: 'anthropic/claude-sonnet-5.5 · openrouter (this chat’s choice)', auto: false });
    expect(chatModelWords({ shown: true, next: { source: 'role', model: 'gpt-6', provider: 'openai' } }, MODELS)?.title).toBe('gpt-6 · openai (the hub’s Chat model)');
    // hidden from this person, or not said yet: nothing
    expect(chatModelWords({ shown: false }, MODELS)).toBeUndefined();
    expect(chatModelWords(undefined, MODELS)).toBeUndefined();
  });

  it('tags an answer with every model that wrote it: the agent\'s, a retry\'s and its subagents\'', () => {
    const used: AnswerModel[] = [
      { model: 'openrouter/auto', provider: 'openrouter', routedTo: ROUTED, calls: 2, failed: 0, subagent: false },
      { model: 'gpt-6', provider: 'openai', calls: 1, failed: 1, subagent: false },
      { model: 'anthropic/claude-sonnet-5.5', provider: 'openrouter', calls: 3, failed: 0, subagent: true },
    ];
    const tag = answerModelWords(used, MODELS);
    expect(tag?.text).toBe('Auto → Nemotron 3.5 Super VL (free), GPT-6 · subagent: Claude Sonnet 5.5');
    expect(tag?.title.split('\n')).toEqual([
      `Auto → Nemotron 3.5 Super VL (free) (openrouter/auto → ${ROUTED}): 2 calls`,
      'GPT-6 (gpt-6 · openai): 1 call, 1 failed',
      'Claude Sonnet 5.5 (anthropic/claude-sonnet-5.5 · openrouter): 3 calls, a subagent',
    ]);
    // the hub hid the names, or no model wrote it: no tag
    expect(answerModelWords([{ model: '', provider: '', calls: 1, failed: 0, subagent: false }], MODELS)).toBeUndefined();
    expect(answerModelWords([], MODELS)).toBeUndefined();
  });
});

describe('where the model shows', () => {
  const props = { agent: 'Chat', fnMode: 'read' as const, systems: { total: 1, offline: 0 }, background: 0, spent: 0 };

  it('labels the status bar\'s model, with how it is chosen on hover; leaves it to the answers on a phone; read-only when shared', () => {
    const meta = mount(ComposerMeta, { props: { ...props, model: 'Auto → Nemotron', modelTitle: 'Automatic: openrouter/auto picks a model for each call.', compact: false } });
    const chip = meta.get('[data-testid=model-chip]');
    expect(chip.text()).toBe('Model: Auto → Nemotron');
    expect(chip.attributes('title')).toBe('Model: Auto → Nemotron\nAutomatic: openrouter/auto picks a model for each call.');
    expect(mount(ComposerMeta, { props: { ...props, model: 'Auto → Nemotron', compact: true } }).find('[data-testid=model-chip]').exists()).toBe(false);
    const shared = mount(ComposerMeta, { props: { ...props, model: 'GPT-6', compact: false, owner: false } });
    expect(shared.get('[data-testid=model-chip]').element.tagName).toBe('SPAN');
    // the hub hides model names from this person: no chip
    expect(mount(ComposerMeta, { props: { ...props, model: '', compact: false } }).find('[data-testid=model-chip]').exists()).toBe(false);
  });

  it('puts a quiet model tag in an answer\'s head', () => {
    const answer = mount(AssistantAnswer, {
      props: {
        messages: [message({ role: 'assistant', author: 'act_agent', parts: [{ type: 'text', text: 'Done.' }] })], authorName: 'Chat agent', now: 0, streaming: false, failed: false,
        runsOf: () => [], collapsed: () => false, viewOf: () => undefined, attachmentView: () => undefined, actions: [],
        modelTag: { text: 'Auto → Nemotron', title: 'Auto → Nemotron (openrouter/auto → nvidia/nemotron): 1 call' },
      },
    });
    const tag = answer.get('[data-testid=answer-model]');
    expect(tag.text()).toBe('Auto → Nemotron');
    expect(tag.attributes('title')).toContain('openrouter/auto');
  });

  it('names a model call by its friendly name with its id on hover, and a hidden one plainly', () => {
    const named = mount(ModelName, { props: { model: 'openrouter/auto', provider: 'openrouter', routedTo: ROUTED } });
    expect(named.text()).toBe(`Auto → ${ROUTED}`);
    expect(named.attributes('title')).toBe(`openrouter/auto → ${ROUTED}`);
    const hidden = mount(ModelName, { props: { model: '' } });
    expect(hidden.text()).toBe('Model call');
    expect(hidden.attributes('title')).toBeUndefined();
    expect(hidden.attributes('data-hidden')).toBe('true');
  });
});
