import { describe, expect, it } from 'vitest';
import { compaction, compactionsView, message } from '../test/fakes.ts';
import { compactionFacts, compactionLine, inForce, placeCompactions, resolvedWords, settingsDraft, settingsOf, sizeText, switchText } from './compaction.ts';
import { threadItems } from './thread.ts';

describe('a compaction line', () => {
  it('says the sizes, the trigger and the model; marks cut short and undone; says why one failed; and "Compacting…" while running', () => {
    expect(compactionLine(compaction({ trigger: 'manual' }))).toEqual({ text: 'Compacted 142k → 6.0k tokens · Compact now · gpt-4.1-mini', tone: 'done' });
    expect(compactionLine(compaction({ trigger: 'threshold', cutShort: true })).text).toBe('Compacted 142k → 6.0k tokens · the next message went over the threshold · gpt-4.1-mini · cut short');
    expect(compactionLine(compaction({ undone: true })).tone).toBe('undone');
    expect(compactionLine(compaction({ undone: true })).text).toContain('Undone');
    expect(compactionLine(compaction({ status: 'running', tokensAfter: undefined }))).toEqual({ text: 'Compacting…', tone: 'running' });
    expect(compactionLine(compaction({ status: 'failed', error: 'A budget refused it' }))).toEqual({
      text: 'Couldn’t compact: A budget refused it. The chat carried on with its history as it was.', tone: 'failed',
    });
  });

  it('lists each way\'s estimate when the hub kept them', () => {
    const facts = compactionFacts(compaction({ estimates: [{ option: 'cached', model: 'gpt-x', input: 90_000, cached: 89_000, output: 2_000, cost: 0.0123 }, { option: 'role', model: 'mini', input: 90_000, cached: 0, output: 2_000 }] }));
    expect(facts.map((f) => f.label)).toEqual(['When', 'Prompt', 'Summary', 'Model', 'Why', 'Estimates', 'Cost']);
    expect(facts[5]?.value).toBe('own model, cache warm (gpt-x): $0.0123 · compaction model (mini): no price');
  });

  it('lists the dialog’s facts: when, the sizes against the window, the summary’s size and cap, the model, why and the cost', () => {
    const facts = compactionFacts(compaction({ trigger: 'model-switch', cached: 120_000 }));
    expect(facts.map((f) => f.label)).toEqual(['When', 'Prompt', 'Summary', 'Model', 'Why', 'Cost']);
    expect(facts[0]?.value).toBe('When before switching model');
    expect(facts[1]?.value).toBe('142k → 6.0k tokens of 128k');
    expect(facts[5]?.value).toBe('$0.012 · 120k read from the cache');
  });
});

describe('the compaction in force', () => {
  it('is the latest written one not undone', () => {
    const a = compaction({ id: 'cmp_a', createdAt: 1 });
    const b = compaction({ id: 'cmp_b', createdAt: 2, undone: true });
    const c = compaction({ id: 'cmp_c', createdAt: 3, status: 'failed' });
    expect(inForce([a, b, c])?.id).toBe('cmp_a');
    expect(inForce([])).toBeUndefined();
  });
});

describe('where lines sit in the thread', () => {
  const m1 = message({ id: 'msg_1', turn: 'trn_1', createdAt: 10 });
  const a1 = message({ id: 'msg_2', turn: 'trn_1', role: 'assistant', author: 'act_agent', createdAt: 20 });
  const m2 = message({ id: 'msg_3', turn: 'trn_2', createdAt: 30 });
  const a2 = message({ id: 'msg_4', turn: 'trn_2', role: 'assistant', author: 'act_agent', createdAt: 40 });

  it('goes before the message it names, else before the first message made after it, else last', () => {
    const named = compaction({ id: 'cmp_named', before: 'msg_3', createdAt: 35 });
    const timed = compaction({ id: 'cmp_timed', createdAt: 25 });
    const last = compaction({ id: 'cmp_last', createdAt: 50 });
    const gone = compaction({ id: 'cmp_gone', before: 'msg_old', createdAt: 15 });
    const placed = placeCompactions([named, timed, last, gone], [m1, a1, m2, a2]);
    expect(placed.get('msg_3')?.map((c) => c.id)).toEqual(['cmp_timed', 'cmp_named']);
    expect(placed.get('msg_2')?.map((c) => c.id)).toEqual(['cmp_gone']);
    expect(placed.get(undefined)?.map((c) => c.id)).toEqual(['cmp_last']);
  });

  it('draws as a row of the thread, the earlier messages kept above it', () => {
    const items = threadItems([m1, a1, m2, a2], 'act_ada', 50, { compactions: [compaction({ id: 'cmp_1', before: 'msg_3', createdAt: 31 })] });
    expect(items.map((i) => i.kind)).toEqual(['day', 'user', 'answer', 'compaction', 'user', 'answer']);
  });

  it('splits an answer when it happened during it, and draws a compaction made after the last message at the end', () => {
    const a1b = message({ id: 'msg_2b', turn: 'trn_1', role: 'assistant', author: 'act_agent', createdAt: 22 });
    const items = threadItems([m1, a1, a1b], 'act_ada', 50, { compactions: [compaction({ id: 'cmp_mid', createdAt: 21 }), compaction({ id: 'cmp_end', createdAt: 60 })] });
    expect(items.map((i) => i.kind)).toEqual(['day', 'user', 'answer', 'compaction', 'answer', 'compaction']);
  });
});

describe('compaction settings in words and forms', () => {
  it('says what each setting resolves to and where it came from', () => {
    const view = compactionsView({ settings: { threshold: 70, size: { tokens: 6_000 }, oldChatMinutes: 30, alwaysCompactionModel: true, minTokens: 2_000, maxTokens: 16_000, from: { threshold: 'chat', size: 'person', oldChatMinutes: 'admin', alwaysCompactionModel: 'admin' } } });
    expect(resolvedWords(view.settings)).toEqual({ threshold: '70% of the window, from this chat', size: '6.0k tokens, from your settings', oldChat: '30 minutes, from the hub’s settings', always: 'On, from the hub’s settings' });
    expect(resolvedWords(compactionsView().settings).size).toBe('10% of the window, between 2.0k and 16k tokens, from the hub’s default');
    expect(sizeText(62_000, 128_000)).toBe('62k of 128k tokens');
  });

  it('reads a form back: blank fields go to the next level, a share is a percent, and wrong numbers say why', () => {
    expect(settingsDraft({ threshold: 75, size: { share: 0.08 } })).toEqual({ threshold: '75', sizeKind: 'share', size: '8', oldChatMinutes: '', always: '' });
    expect(settingsDraft({ alwaysCompactionModel: false }).always).toBe('off');
    expect(settingsOf({ threshold: '75', sizeKind: 'share', size: '8', oldChatMinutes: '', always: '' })).toEqual({ ok: true, value: { threshold: 75, size: { share: 0.08 } } });
    expect(settingsOf({ threshold: '', sizeKind: 'tokens', size: '4000', oldChatMinutes: '0', always: 'on' })).toEqual({ ok: true, value: { size: { tokens: 4_000 }, oldChatMinutes: 0, alwaysCompactionModel: true } });
    expect(settingsOf({ threshold: '', sizeKind: 'share', size: '', oldChatMinutes: '', always: 'off' })).toEqual({ ok: true, value: { alwaysCompactionModel: false } });
    expect(settingsOf({ threshold: '', sizeKind: 'share', size: '', oldChatMinutes: '', always: '' })).toEqual({ ok: true, value: {} });
    const range: unknown = expect.stringContaining('10 to 100');
    expect(settingsOf({ threshold: '5', sizeKind: 'share', size: '', oldChatMinutes: '', always: '' })).toMatchObject({ ok: false, problem: range });
    expect(settingsOf({ threshold: '', sizeKind: 'tokens', size: '10', oldChatMinutes: '', always: '' })).toMatchObject({ ok: false });
  });

  it('says what a model switch will do', () => {
    const text = switchText({ needed: true, tokens: 90_000, window: 32_000, threshold: 25_600, model: 'gpt-4.1', target: 3_200, estimatedCost: 0.18 }, 'GPT-4.1', 'Small model');
    expect(text).toContain('about 90k tokens');
    expect(text).toContain('Small model (its window is 32k)');
    expect(text).toContain('GPT-4.1 will compact it');
    expect(text).toContain('about $0.18');
  });
});
