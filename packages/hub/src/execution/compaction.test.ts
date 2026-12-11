import { agent, fn, g, system } from '@fnloom/sdk';
import { IDS, CHAT_READ_FN, CHAT_SETTINGS_POLICY_OPTION, CHAT_SEARCH_FN, COMPACTION_OPTION, COMPACTION_SETTING, COMPACTION_TAG, compactionMessage, isCompactionText, workingTranscript, type Compaction, type LlmMessage, type Turn } from '@fnloom/core';
import type { Chunk } from '@aeye/core';
import { afterEach, describe, expect, it } from 'vitest';
import { AGENT_KIND, type AgentKind, type RunInput } from './index.ts';
import { byCost, cleanSummary, compactionCost, compactionPrompt, estimateText, resolveCompaction, summaryTarget, withoutFns, type CompactionDefaults } from './compaction.ts';
import { ALICE, AGENT, calls, executionRig, says, SESSION, TEST_MODEL, type ExecutionRig } from './testing.ts';

/** A matcher for part of a value, typed so it can sit in an expected object. */
const containing = (text: string): unknown => expect.stringContaining(text);
const anyString = (): unknown => expect.any(String);

/** A value a test has just made. */
function present<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('nothing there');
  return value;
}

const DEFAULTS: CompactionDefaults = { FNLOOM_COMPACT_AT: 80, FNLOOM_COMPACT_SHARE: 0.1, FNLOOM_COMPACT_MIN_TOKENS: 2_000, FNLOOM_COMPACT_MAX_TOKENS: 16_000, FNLOOM_PROMPT_CACHE_MINUTES: 60 };

describe('compaction settings', () => {
  it('take each field from the chat, then the person, then the admin, then the hub', () => {
    const resolved = resolveCompaction({ chat: { threshold: 60 }, person: { threshold: 70, size: { tokens: 3_000 } }, admin: { size: { share: 0.2 }, oldChatMinutes: 5 } }, DEFAULTS);
    expect(resolved).toMatchObject({ threshold: 60, size: { tokens: 3_000 }, oldChatMinutes: 5, alwaysCompactionModel: false, from: { threshold: 'chat', size: 'person', oldChatMinutes: 'admin', alwaysCompactionModel: 'default' } });
    expect(resolveCompaction({}, DEFAULTS)).toMatchObject({ threshold: 80, size: { share: 0.1 }, oldChatMinutes: 60, minTokens: 2_000, maxTokens: 16_000, from: { threshold: 'default', size: 'default', oldChatMinutes: 'default' } });
    expect(resolveCompaction({ chat: { alwaysCompactionModel: false }, admin: { alwaysCompactionModel: true } }, DEFAULTS)).toMatchObject({ alwaysCompactionModel: false, from: { alwaysCompactionModel: 'chat' } });
    expect(resolveCompaction({ admin: { alwaysCompactionModel: true } }, DEFAULTS)).toMatchObject({ alwaysCompactionModel: true, from: { alwaysCompactionModel: 'admin' } });
  });

  it('size a summary at a share of the window held to the least and most, or as given, and cap the reply at a quarter more', () => {
    const shares = resolveCompaction({}, DEFAULTS);
    expect(summaryTarget(shares, 128_000, 32_000)).toEqual({ target: 12_800, maxOutput: 16_000 });
    expect(summaryTarget(shares, 8_000, 32_000)).toEqual({ target: 2_000, maxOutput: 2_500 });
    expect(summaryTarget(shares, 1_000_000, 64_000)).toEqual({ target: 16_000, maxOutput: 20_000 });
    expect(summaryTarget({ ...shares, size: { tokens: 5_000 } }, 1_000_000, 64_000)).toEqual({ target: 5_000, maxOutput: 6_250 });
    // a model that can't write that much: the size shrinks so the cap fits its most
    expect(summaryTarget(shares, 200_000, 8_000)).toEqual({ target: 6_400, maxOutput: 8_000 });
  });
});

describe('the compaction prompt', () => {
  it('asks for a summary in sections within the size, folding in an earlier one, never calling fns "tools"', () => {
    const prompt = compactionPrompt(6_000);
    for (const heading of ['## Goals and requests', '## Decisions', '## Facts and values', '## Fns used and results that still matter', '## Waiting', '## Preferences and corrections', '## Current state and next step']) {
      expect(prompt).toContain(heading);
    }
    expect(prompt).toContain('6,000 tokens');
    expect(prompt).toContain('<compaction>');
    expect(prompt).toMatch(/verbatim/);
    expect(prompt.toLowerCase()).not.toMatch(/\btools?\b/);
  });

  it('cleans what the model wrote: its thinking out, a wrapper it added itself off', () => {
    expect(cleanSummary('<think>hmm</think>\n## Goals\nA')).toBe('## Goals\nA');
    expect(cleanSummary('<compaction>\n## Goals\nB\n</compaction>')).toBe('## Goals\nB');
  });

  it('wraps the summary as the first user message, saying the messages can be searched', () => {
    const text = compactionMessage('## Goals\nC');
    expect(text.startsWith(`<${COMPACTION_TAG}>`)).toBe(true);
    expect(text).toContain('hub/chat_search');
    expect(isCompactionText(text)).toBe(true);
    const transcript: LlmMessage[] = [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }, { role: 'user', content: 'c' }];
    expect(workingTranscript({ transcript, compacted: { compaction: IDS.compaction.parse('cmp_1'), upTo: 2, text } })).toEqual([{ role: 'user', content: text }, { role: 'user', content: 'c' }]);
    expect(workingTranscript({ transcript })).toEqual(transcript);
  });
});

const readDef = fn({ description: 'Read a file.', args: g.obj({ path: g.text() }), returns: g.text(), tags: ['read'] });
const files = system('fs', { description: 'Files.' }).with({ fns: { read: readDef } });
const helper = agent({ description: 'Helps.', args: g.obj({}), returns: g.text(), instructions: 'Be helpful.', tools: [files.fns.read], maxIterations: 4 });

/** Words that make an answer long enough to be worth compacting (about 1,000 tokens). */
const PAD = ` ${'and so on '.repeat(400)}`;

/** An answer of the conversation, padded, whose prompt was `input` tokens. */
function answer(text: string, input: number): Chunk[] {
  return big(`${text}${PAD}`, input);
}

/** A reply whose prompt was `input` tokens, as the provider reports it. */
function big(text: string, input: number, extra: Partial<Chunk> = {}): Chunk[] {
  return [{ content: text }, { finishReason: 'stop', usage: { text: { input, output: 5 }, cost: 0.001 }, ...extra }];
}

let rig: ExecutionRig | undefined;
afterEach(async () => { await rig?.module.stop(); rig = undefined; });

/** A rig whose chat compacts; `small`: its summaries are asked to be 256 tokens, so a short chat is worth compacting. */
async function started(options: Parameters<typeof executionRig>[0] = {}, small = true): Promise<ExecutionRig> {
  const r = await executionRig({ compaction: true, ...options });
  rig = r;
  r.catalog.add('fs', 'read', readDef);
  r.catalog.add('tools', 'helper', helper);
  // the model's reply may be 32,000 tokens (nothing in the rig says, so it would be the hub's 1,024 default)
  await r.store.table('modelLimits').put({ model: 'test-model', limits: { maxOutputTokens: 32_000 }, setBy: ALICE, updatedAt: 0 });
  await r.module.start();
  await r.session(small ? { compactionSettings: { size: { tokens: 256 } } } : {});
  return r;
}

function agentInput(turn: Turn): RunInput & { kind: AgentKind } {
  return { kind: AGENT_KIND, fn: 'tools/helper', args: {}, turn: turn.id, key: 'answer', actor: ALICE, caller: AGENT, priority: 'interactive', background: false, handlers: [], session: SESSION };
}

/** Send a message and wait for its answer. */
async function exchange(r: ExecutionRig, text: string): Promise<Turn> {
  const turn = await r.turn({ session: SESSION, text });
  const { run } = await r.module.agents.start(agentInput(turn));
  await r.module.runs.wait(run);
  r.time.now += 1_000;
  return turn;
}

async function compactions(r: ExecutionRig): Promise<Compaction[]> {
  return (await r.store.table('compactions').find({ where: { session: SESSION }, order: [['createdAt', 'asc']], limit: 50 })).items;
}

describe('a chat over its threshold', () => {
  it('is compacted when the next message is sent, by its own model with the same prompt, and the summary leads from then on', async () => {
    const r = await started({}, false);
    // a long answer, so the 90,000 tokens the provider reports are mostly the conversation
    const long = `The capital is Lisbon. ${'word '.repeat(30_000)}`;
    r.provider.script(big(long, 90_000), says('## Goals and requests\n"capital"\n## Facts and values\nLisbon'), says('Yes, Lisbon.'));
    await exchange(r, 'What is the capital of Portugal?');
    const turn = await exchange(r, 'Remind me of the capital?');

    expect(r.provider.requests).toHaveLength(3);
    const [first, summary, answer] = r.provider.requests;
    // the compaction call: the chat's own prompt (system, messages), one more user message, no fn declared at all, its reply capped
    expect(first?.tools?.length).toBeGreaterThan(0);
    expect(summary?.tools).toBeUndefined();
    expect(summary?.toolChoice).toBeUndefined();
    // a tenth of the 100,000 window, and a quarter more for the reply's cap
    expect(summary?.maxTokens).toBe(12_500);
    expect(summary?.cacheKey).toBe(SESSION);
    expect(summary?.messages[0]).toEqual(first?.messages[0]);
    expect(summary?.messages.slice(0, first?.messages.length)).toEqual(first?.messages);
    expect(summary?.messages.at(-1)).toMatchObject({ role: 'user', content: compactionPrompt(10_000) });
    // the next answer reads the summary in place of the earlier messages, then the new one; the system prompt is the same
    expect(answer?.messages[0]).toEqual(first?.messages[0]);
    expect(answer?.messages.slice(1, 3).map((m) => (typeof m.content === 'string' ? m.content : ''))).toEqual([compactionMessage('## Goals and requests\n"capital"\n## Facts and values\nLisbon'), 'Remind me of the capital?']);

    const [made] = await compactions(r);
    expect(made).toMatchObject({ status: 'done', trigger: 'threshold', upTo: 2, before: turn.message, model: 'test-model', why: 'chat-model', tokensBefore: 90_000, cutShort: false, undone: false });
    expect(made?.tokensAfter).toBeLessThan(70_000);
    expect(made?.cost).toBeCloseTo(0.001);
    const session = await r.store.table('sessions').get(SESSION);
    expect(session?.compacted).toMatchObject({ compaction: made?.id, upTo: 2 });
    expect(session?.transcript).toHaveLength(4);
    expect(session?.tools).toEqual(expect.arrayContaining([CHAT_SEARCH_FN, CHAT_READ_FN]));
    // charged to the turn's run, recorded under its purpose
    const call = (await r.store.table('modelCalls').find({ where: { session: SESSION }, order: [['startedAt', 'asc']], limit: 10 })).items.find((one) => one.purpose === 'compaction');
    expect(call).toMatchObject({ run: anyString(), purpose: 'compaction' });
    expect(r.bus.of('compaction').map((event) => event.compaction.status)).toEqual(['running', 'done']);
  });

  it('is not compacted under its threshold, nor again until a later prompt is over it', async () => {
    const r = await started();
    r.provider.script(big('One.', 50_000), says('Two.'));
    await exchange(r, 'First?');
    await exchange(r, 'Second?');
    expect(r.provider.requests).toHaveLength(2);
    expect(await compactions(r)).toHaveLength(0);
  });

  it('is not compacted when its messages are small next to the summary (its prompt is mostly instructions and fns)', async () => {
    const r = await started({}, false);
    r.provider.script(answer('One.', 90_000), says('Two.'));
    await exchange(r, 'First?');
    await exchange(r, 'Second?');
    expect(r.provider.requests).toHaveLength(2);
    expect(await compactions(r)).toHaveLength(0);
    expect(r.records.some((record) => record.msg === 'compaction.skipped')).toBe(true);
  });

  it('folds an earlier compaction into the next one', async () => {
    const r = await started();
    r.provider.script(answer('A.', 90_000), says('Summary one.'), answer('B.', 95_000), says('Summary two.'), says('C.'));
    await exchange(r, 'One');
    await exchange(r, 'Two');
    await exchange(r, 'Three');
    const second = r.provider.requests[3];
    expect(second?.messages.map((m) => (typeof m.content === 'string' ? m.content : ''))).toContain(compactionMessage('Summary one.'));
    const [one, two] = await compactions(r);
    expect(two).toMatchObject({ previous: one?.id, upTo: 4, status: 'done' });
    expect((await r.store.table('sessions').get(SESSION))?.compacted?.compaction).toBe(two?.id);
  });

  it('marks a summary cut at its cap as cut short, and keeps it', async () => {
    const r = await started();
    r.provider.script(answer('A.', 90_000), big('Partial summ', 10, { finishReason: 'length' }), says('B.'));
    await exchange(r, 'One');
    await exchange(r, 'Two');
    expect((await compactions(r))[0]).toMatchObject({ status: 'done', cutShort: true, summary: 'Partial summ' });
  });

  it('falls back to the history as it was when the call fails, says why, and answers anyway', async () => {
    const r = await started();
    r.provider.script(answer('A.', 90_000), new Error('the provider is down'), says('B.'));
    await exchange(r, 'One');
    await exchange(r, 'Two');
    const [failed] = await compactions(r);
    expect(failed).toMatchObject({ status: 'failed', error: containing('the provider is down') });
    // the chat hears it failed (it draws the line saying why), as it does for Compact now
    expect(r.bus.of('compaction').map((event) => event.compaction.status)).toEqual(['running', 'failed']);
    expect((await r.store.table('sessions').get(SESSION))?.compacted).toBeUndefined();
    // (a request's messages grow with its answer once it is back)
    expect(r.provider.requests[2]?.messages.slice(1, 4).map((m) => (typeof m.content === 'string' ? m.content : '').split(' ')[0])).toEqual(['One', 'A.', 'Two']);
    expect(r.chat.finished.at(-1)?.parts).toEqual([{ type: 'text', text: 'B.' }]);
  });

  it('is compacted between a turn\'s steps, keeping a small current exchange whole', async () => {
    const r = await started();
    const fs = r.connect('fs');
    fs.behaviour.run = () => Promise.resolve({ status: 'done', result: 'contents' });
    r.provider.script(answer('Earlier.', 10), [...calls([['fs__read', { path: 'a.txt' }]]).slice(0, -1), { finishReason: 'tool_calls', usage: { text: { input: 92_000, output: 10 }, cost: 0.002 } }], says('Summary.'), says('It says contents.'));
    await exchange(r, 'Earlier question');
    await exchange(r, 'Read a.txt');
    const [made] = await compactions(r);
    expect(made).toMatchObject({ trigger: 'mid-turn', status: 'done', upTo: 2 });
    const last = r.provider.requests.at(-1);
    expect(last?.messages.slice(1, 5).map((m) => m.role)).toEqual(['user', 'user', 'assistant', 'tool']);
    expect(last?.messages[1]?.content).toBe(compactionMessage('Summary.'));
    // the summary call itself declares no fn, and carries no fn call or result as such: they are written out as text
    const summary = r.provider.requests.find((request) => request.messages.at(-1)?.content === compactionPrompt(256));
    expect(summary).toBeDefined();
    expect(summary?.tools).toBeUndefined();
    expect(summary?.toolChoice).toBeUndefined();
    expect(summary?.messages.some((m) => m.role === 'tool' || (m.toolCalls?.length ?? 0) > 0)).toBe(false);
    const texts = summary?.messages.map((m) => (typeof m.content === 'string' ? m.content : '')) ?? [];
    expect(texts).toEqual(expect.arrayContaining([expect.stringContaining('Called fs__read with {"path":"a.txt"}'), expect.stringContaining('Result of fs__read:')]));
  });

  it('works when the provider refuses any summary call that declares fns (Compact now and automatic)', async () => {
    const r = await started();
    // as a provider did with an enum schema it didn't accept: every fn-declaring summary call fails
    const refusing = (): Promise<Chunk[] | Error> => Promise.resolve((r.provider.requests.at(-1)?.tools?.length ?? 0) > 0
      ? new Error("tools.3.custom: Invalid schema: Enum value 'question' does not match declared type '['string', 'null']'")
      : says('## Goals\nA'));
    // automatic: over the threshold, the next message compacts first
    r.provider.script(answer('A.', 90_000), refusing, says('B.'));
    await exchange(r, 'One');
    await exchange(r, 'Two');
    expect((await compactions(r))[0]).toMatchObject({ status: 'done', trigger: 'threshold' });
    // Compact now
    r.provider.script(refusing);
    const session = present(await r.store.table('sessions').get(SESSION));
    expect(await r.module.compaction.manual({ session, by: ALICE })).toMatchObject({ status: 'done', trigger: 'manual' });
  });
});

describe('a compaction request with no fns', () => {
  it('drops the fns and writes each call and its result as text, the reasoning with them', () => {
    const sent = withoutFns({
      tools: [], toolChoice: 'auto',
      messages: [
        { role: 'user', content: 'Read a.txt' },
        { role: 'assistant', content: 'Reading.', toolCalls: [{ id: 'c1', name: 'fs__read', arguments: '{"path":"a.txt"}' }], reasoning: { content: 'hmm' } },
        { role: 'tool', toolCallId: 'c1', content: 'contents' },
        { role: 'tool', toolCallId: 'c2', content: 'oops', failure: 'tool' },
      ],
    });
    expect(sent.tools).toBeUndefined();
    expect(sent.toolChoice).toBeUndefined();
    expect(sent.messages).toEqual([
      { role: 'user', content: 'Read a.txt' },
      { role: 'assistant', content: 'Reading.\n\nCalled fs__read with {"path":"a.txt"}' },
      { role: 'user', content: 'Result of fs__read:\ncontents' },
      { role: 'user', content: 'Failed result of a fn call:\noops' },
    ]);
  });
});

describe('the model a compaction uses', () => {
  it('is the Compaction role\'s when it costs the same as the chat\'s own and the chat\'s cache is cold', async () => {
    const r = await started({ roles: { resolve: (role) => Promise.resolve(role === 'compact' ? { model: 'test-model', provider: 'openrouter' } : undefined) } });
    r.provider.script(answer('A.', 90_000), says('S.'), says('B.'));
    await exchange(r, 'One');
    r.time.now += 2 * 60 * 60_000;
    await exchange(r, 'Two');
    expect((await compactions(r))[0]).toMatchObject({ option: 'role', why: 'cheapest', whyText: containing('cheapest (est. $') });
  });

  it('says why in the old terms when no model can be priced', async () => {
    const unpriced = { ...TEST_MODEL, pricing: {} };
    const r = await started({ models: [unpriced], roles: { resolve: (role) => Promise.resolve(role === 'compact' ? { model: 'test-model', provider: 'openrouter' } : undefined) } });
    r.provider.script(answer('A.', 90_000), says('S.'), says('B.'));
    await exchange(r, 'One');
    r.time.now += 2 * 60 * 60_000;
    await exchange(r, 'Two');
    const [made] = await compactions(r);
    expect(made).toMatchObject({ option: 'role', why: 'old-chat', whyText: containing('2 hours ago') });
    expect(made?.estimates?.every((one) => one.cost === undefined)).toBe(true);
  });

  it('honours an admin\'s and a person\'s settings, the chat\'s own over both', async () => {
    const r = await started({}, false);
    await r.store.table('hubOptions').put({ key: COMPACTION_OPTION, value: { threshold: 40 }, setBy: ALICE, updatedAt: 0 });
    await r.store.table('actorSettings').put({ setting: COMPACTION_SETTING, actor: ALICE, value: { size: { tokens: 3_000 } }, setBy: ALICE, updatedAt: 0 });
    r.provider.script(big(`A.${PAD.repeat(8)}`, 50_000), says('S.'), says('B.'));
    await exchange(r, 'One');
    await exchange(r, 'Two');
    expect((await compactions(r))[0]).toMatchObject({ target: 3_000, maxOutput: 3_750 });
    expect(r.provider.requests[1]?.maxTokens).toBe(3_750);
    await r.store.table('sessions').update(SESSION, { compactionSettings: { threshold: 95 } });
    expect((await r.module.compaction.settings(present(await r.store.table('sessions').get(SESSION)))).threshold).toBe(95);
    // an admin locks Compaction: the chat's own settings, set before the lock, no longer count; the admin's do
    await r.store.table('hubOptions').put({ key: CHAT_SETTINGS_POLICY_OPTION, value: { everyone: { compaction: { lock: true } }, actors: [] }, setBy: ALICE, updatedAt: 1 });
    expect((await r.module.compaction.settings(present(await r.store.table('sessions').get(SESSION)))).threshold).toBe(40);
  });
});

describe('compacting by hand and undoing', () => {
  it('compacts now, checks a model switch, and undoes the one in force back to the one before', async () => {
    const r = await started();
    r.provider.script(answer('A.', 30_000), says('First summary.'), says('B.'), says('Second summary.'));
    await exchange(r, 'One');
    const session = async () => present(await r.store.table('sessions').get(SESSION));
    const first = await r.module.compaction.manual({ session: await session(), by: ALICE });
    expect(first).toMatchObject({ status: 'done', trigger: 'manual', upTo: 2 });
    await expect(r.module.compaction.manual({ session: await session(), by: ALICE })).rejects.toThrow(/Nothing new to compact/);
    await exchange(r, 'Two');
    const check = await r.module.compaction.check(await session(), { model: 'test-model' });
    // the threshold is 80% of the window, or nine tenths of what the prompt may hold (100,000 less 16,000 for the reply and 6,000 margin) when less
    expect(check).toMatchObject({ needed: false, window: 100_000, threshold: 70_200 });
    const second = await r.module.compaction.manual({ session: await session(), by: ALICE, switchTo: { model: 'test-model' } });
    expect(second).toMatchObject({ status: 'done', trigger: 'model-switch', previous: first.id, why: 'chat-model' });
    expect((await session()).model).toEqual({ model: 'test-model' });
    await expect(r.module.compaction.undo(first.id, ALICE)).rejects.toThrow(/latest compaction/);
    const undone = await r.module.compaction.undo(second.id, ALICE);
    expect(undone).toMatchObject({ undone: true, undoneBy: ALICE });
    expect((await session()).compacted).toMatchObject({ compaction: first.id, upTo: 2, text: compactionMessage('First summary.') });
    await r.module.compaction.undo(first.id, ALICE);
    expect((await session()).compacted).toBeUndefined();
  });

  it('refuses to undo when the full chat would not fit the model', async () => {
    const r = await started();
    r.provider.script(big(`A. ${'word '.repeat(70_000)}`, 99_000), says('S.'), says('B.'));
    await exchange(r, 'One');
    await exchange(r, 'Two');
    const [made] = await compactions(r);
    // the summary stands for about 90,000 tokens of messages: with room for the answer the full chat no longer fits
    await expect(r.module.compaction.undo(present(made).id, ALICE)).rejects.toThrow(/more than test-model can take/);
  });
});

/** The chat's model, with a cached-input price a tenth of its input price. */
const CACHING = { ...TEST_MODEL, pricing: { text: { input: 1, output: 2, cached: 0.1 } } };
/** A Compaction role's model far dearer than the chat's, and one far cheaper. */
const DEAR = { ...TEST_MODEL, id: 'dear-model', name: 'Dear model', pricing: { text: { input: 10, output: 20 } } };
const CHEAP = { ...TEST_MODEL, id: 'cheap-model', name: 'Cheap model', pricing: { text: { input: 0.05, output: 0.1 } } };
const roleIs = (model: string) => ({ resolve: (role: string) => Promise.resolve(role === 'compact' ? { model, provider: 'openrouter' as const } : undefined) });

describe('the cheapest way to compact', () => {
  it('estimates each way: uncached input, cached input at its price, the summary at the output price', () => {
    // 10,000 tokens of which 9,000 cached, 500 out: (1,000 × $1 + 9,000 × $0.10 + 500 × $2) / 1M
    expect(compactionCost({ input: 10_000, cached: 9_000, output: 500 }, { input: 1, output: 2, cached: 0.1 })).toBeCloseTo(0.0029);
    // no cached-input price: the cache reads cost the input price
    expect(compactionCost({ input: 10_000, cached: 9_000, output: 500 }, { input: 1, output: 2 })).toBeCloseTo(0.011);
    expect(compactionCost({ input: 10_000, cached: 0, output: 500 }, undefined)).toBeUndefined();
    expect(byCost([{ id: 'a', cost: 0.3 }, { id: 'b' }, { id: 'c', cost: 0.1 }, { id: 'd', cost: 0.1 }]).map((one) => one.id)).toEqual(['c', 'd', 'a', 'b']);
    expect([estimateText(0.0123), estimateText(0.00041)]).toEqual(['$0.0123', '$0.0004']);
  });

  it('sends the chat\'s own request, fns declared but not callable, to its own model while its cache is warm', async () => {
    const r = await started({ models: [CACHING, DEAR], roles: roleIs('dear-model') });
    r.provider.script(answer('A.', 90_000), says('S.'), says('B.'));
    await exchange(r, 'One');
    await exchange(r, 'Two');
    const [first, summary] = r.provider.requests;
    // the same request the chat sent (system prompt, fns, messages) with the ask after it, so the provider's cache reads the prefix
    expect(summary?.tools?.map((tool) => tool.name)).toEqual(first?.tools?.map((tool) => tool.name));
    expect(summary?.toolChoice).toBe('none');
    expect(summary?.messages.slice(0, first?.messages.length)).toEqual(first?.messages);
    expect(summary?.messages.at(-1)).toMatchObject({ role: 'user', content: compactionPrompt(256) });
    const [made] = await compactions(r);
    expect(made).toMatchObject({ status: 'done', model: 'test-model', option: 'cached', why: 'cheapest', whyText: containing('Compacted with test-model (its own request, prompt cache warm): cheapest (est. $') });
    // every way's estimate is kept: the cached one reads the whole prefix from the cache
    expect(made?.estimates?.map((one) => one.option)).toEqual(['cached', 'plain', 'role']);
    const [cached, plain, role] = made?.estimates ?? [];
    expect(cached?.cached).toBe(cached?.input);
    expect(plain?.cached).toBe(0);
    expect(cached?.output).toBe(256);
    expect(present(cached?.cost)).toBeLessThan(present(plain?.cost));
    expect(present(plain?.cost)).toBeLessThan(present(role?.cost));
    expect(made?.whyText).toContain(`vs ${estimateText(present(plain?.cost))} with no fns, ${estimateText(present(role?.cost))} with dear-model`);
  });

  it('takes the cheaper of the chat\'s own model with no fns and the role\'s once the cache is cold', async () => {
    const r = await started({ models: [CACHING, DEAR], roles: roleIs('dear-model') });
    r.provider.script(answer('A.', 90_000), says('S.'), says('B.'));
    await exchange(r, 'One');
    // past the prompt cache's lifetime (5 minutes by default)
    r.time.now += 6 * 60_000;
    await exchange(r, 'Two');
    const summary = r.provider.requests[1];
    expect(summary?.tools).toBeUndefined();
    expect(summary?.toolChoice).toBeUndefined();
    const [made] = await compactions(r);
    expect(made).toMatchObject({ model: 'test-model', option: 'plain', why: 'cheapest' });
    expect(made?.estimates?.map((one) => one.option)).toEqual(['plain', 'role']);
  });

  it('is cold when the chat\'s last call went to another model', async () => {
    const r = await started({ models: [CACHING, DEAR], roles: roleIs('dear-model') });
    r.provider.script(answer('A.', 90_000), says('S.'), says('B.'));
    await exchange(r, 'One');
    await r.store.table('sessions').update(SESSION, { model: { model: 'dear-model' } });
    await exchange(r, 'Two');
    expect((await compactions(r))[0]?.estimates?.some((one) => one.option === 'cached')).toBe(false);
  });

  it('takes the Compaction role\'s model when it is cheaper, even with the chat\'s cache warm', async () => {
    const r = await started({ models: [CACHING, CHEAP], roles: roleIs('cheap-model') });
    r.provider.script(answer('A.', 90_000), says('S.'), says('B.'));
    await exchange(r, 'One');
    await exchange(r, 'Two');
    const [made] = await compactions(r);
    expect(made).toMatchObject({ model: 'cheap-model', option: 'role', why: 'cheapest', whyText: containing('Compacted with cheap-model') });
    expect(r.provider.requests[1]?.tools).toBeUndefined();
  });

  it('always takes the Compaction role\'s model when the setting says so', async () => {
    const r = await started({ models: [CACHING, DEAR], roles: roleIs('dear-model') });
    await r.store.table('sessions').update(SESSION, { compactionSettings: { size: { tokens: 256 }, alwaysCompactionModel: true } });
    r.provider.script(answer('A.', 90_000), says('S.'), says('B.'));
    await exchange(r, 'One');
    await exchange(r, 'Two');
    const [made] = await compactions(r);
    expect(made).toMatchObject({ model: 'dear-model', option: 'role', why: 'always', whyText: containing('"Always use compaction model for compaction" is on (est. $') });
    expect(made?.estimates?.map((one) => one.option)).toEqual(['role']);
  });

  it('falls back to the next cheapest way when the provider refuses the request with fns declared', async () => {
    const r = await started({ models: [CACHING, DEAR], roles: roleIs('dear-model') });
    const refusing = (): Promise<Chunk[] | Error> => Promise.resolve(r.provider.requests.at(-1)?.toolChoice === 'none'
      ? new Error('tool_choice none is not supported with tools')
      : says('## Goals\nA'));
    r.provider.script(answer('A.', 90_000), refusing, refusing, says('B.'));
    await exchange(r, 'One');
    await exchange(r, 'Two');
    const [made] = await compactions(r);
    expect(made).toMatchObject({ status: 'done', model: 'test-model', option: 'plain', summary: '## Goals\nA', whyText: containing('test-model refused its own request with fns declared') });
    expect(r.provider.requests[1]?.toolChoice).toBe('none');
    expect(r.provider.requests[2]?.tools).toBeUndefined();
    // the estimates still list the way it tried first
    expect(made?.estimates?.map((one) => one.option)).toEqual(['cached', 'plain', 'role']);
  });
});
