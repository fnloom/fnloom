/**
 * The compactor over fakes of what it reads (the catalog, model choices, roles, the contextor's token estimates, the
 * chat's request and a scripted model stream), for what the rig's chats rarely reach: the settings a person and the
 * admin store, a chat's compactions view, a prompt that can't be planned, the reasons a compaction gives when no model
 * can take the chat or nothing is priced, a model that writes nothing, a chat deleted while it is summarised, the checks
 * before a model switch, and the undo refusals.
 */
import type { Chunk, Message, Request } from '@aeye/core';
import { IDS, mintId, type ActorId, type Compaction, type ModelCall, type Run, type Session, type Turn } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import type { PlannedPrompt, TokenEstimates, TokenEstimator } from '../contextor/index.ts';

import { PromptTooLarge } from '../contextor/planner.ts';
import { memoryLog, RecordingBus, testStore } from '../testing.ts';
import { CompactionRefused, HubCompactor, withoutFns, type CompactorDeps } from './compaction.ts';
import type { HubCallMetadata } from './scope.ts';
import { ALICE, SESSION, testSettings } from './testing.ts';

const HOUR = 3_600_000;

/** A fake standing in for a port or record the compactor only partly reads. */
function fake<T>(value: unknown): T {
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- each fake has the members the code under test reads
  return value as T;
}

/** A fake estimator: a token per four characters of each message's text, a model's window from `windows`. */
function estimates(windows: Record<string, number> = {}): Pick<TokenEstimates, 'forModel'> {
  const count = (messages: readonly Message[]): number => messages.reduce((sum, message) => sum + Math.ceil(JSON.stringify(message.content).length / 4), 0);
  return {
    forModel: (model) => Promise.resolve(fake<TokenEstimator>({
      model, ratio: 1, limits: { contextWindow: windows[model] ?? 10_000, maxOutputTokens: 4_000, reasoningTokens: 0, charsPerToken: 4 },
      text: (text: string) => Math.ceil(text.length / 4), message: (message: Message) => count([message]), tool: () => 0, messages: count,
    })),
  };
}

const tooLarge = (model: string): PromptTooLarge => new PromptTooLarge(fake<ConstructorParameters<typeof PromptTooLarge>[0]>({ message: `${model} can't take it`, report: { cut: [] } }));

interface Options {
  readonly tokens?: Pick<TokenEstimates, 'forModel'> | undefined;
  readonly role?: string | undefined;
  /** Models whose request can't be planned (too large), or that throw something else. */
  readonly tooLarge?: readonly string[];
  readonly broken?: boolean;
  /** What the model streams, by call. */
  readonly replies?: Array<Chunk[] | Error>;
  readonly models?: Array<{ id: string; provider: string; pricing: { input: number; output: number; cached?: number } }>;
  readonly onStream?: () => Promise<void>;
}

async function compactor(options: Options = {}) {
  const store = await testStore();
  const { log, records } = memoryLog();
  const bus = new RecordingBus();
  const time = { now: 10 * 24 * HOUR };
  let n = 0;
  const sent: Array<{ request: Request; metadata: HubCallMetadata }> = [];
  const replies = [...(options.replies ?? [])];
  const deps: CompactorDeps = {
    store, bus, log, clock: () => time.now, random: () => `c${++n}`, settings: testSettings(),
    catalog: fake<CompactorDeps['catalog']>({ fn: () => Promise.resolve(undefined) }),
    roles: fake<CompactorDeps['roles']>({ resolve: (role: string) => Promise.resolve(role === 'compact' && options.role !== undefined ? { model: options.role, provider: 'openrouter' } : undefined) }),
    models: fake<CompactorDeps['models']>({ resolve: (choice: { model?: string } | undefined) => Promise.resolve({ model: choice?.model ?? 'chat-model', provider: 'openrouter' }) }),
    llm: {
      streamer: fake<CompactorDeps['llm']['streamer']>(async function* (request: Request, _ctx: unknown, metadata: HubCallMetadata) {
        sent.push({ request, metadata });
        await options.onStream?.();
        const reply = replies.shift() ?? [{ content: 'A summary.' }, { finishReason: 'stop' }];
        if (reply instanceof Error) throw reply;
        for (const chunk of reply) yield chunk;
      }),
      models: () => fake<ReturnType<NonNullable<CompactorDeps['llm']['models']>>>((options.models ?? []).map((model) => ({ id: model.id, provider: model.provider, pricing: model.pricing }))),
    },
    tokens: options.tokens === undefined && !('tokens' in options) ? estimates() : options.tokens,
    request: ({ model, ask }) => {
      if (options.broken === true) return Promise.reject(new Error('the agent is gone'));
      if (options.tooLarge?.includes(model) === true) return Promise.reject(tooLarge(model));
      const request: Request = { messages: [{ role: 'user', content: 'hello' }, { role: 'user', content: ask }], tools: fake<NonNullable<Request['tools']>>([{ name: 'fs_read', description: 'Read.', parameters: {} }]) };
      return Promise.resolve({ request, planned: fake<PlannedPrompt>({ estimate: 1_000 }) });
    },
  };
  const session = (patch: Partial<Session> = {}): Promise<Session> => store.table('sessions').insert({
    id: SESSION, title: 'Test', owner: ALICE, agent: 'tools/helper', participants: [], systems: 'all', tools: [], context: [], status: 'idle',
    transcript: [{ role: 'user', content: 'What is the capital of Portugal?' }, { role: 'assistant', content: 'Lisbon.' }], createdAt: 0, updatedAt: 0, archived: false, ...patch,
  });
  /** A finished call of the chat's agent, `ago` ms before now. */
  const agentCall = async (model: string, ago: number, input = 2_000, output = 300): Promise<void> => {
    const call: ModelCall = {
      id: mintId('modelCall', () => `mc${++n}`), provider: 'openrouter', model, run: IDS.run.parse(`run_${n}`), session: SESSION, cost: 0, status: 'done', sent: 0, received: 0, queued: 0,
      startedAt: time.now - ago - 10, endedAt: time.now - ago, modality: 'chat', units: { modality: 'chat', input, output },
    };
    await store.table('modelCalls').insert(call);
  };
  const compact = (s: Session, extra: { signal?: AbortSignal } = {}): Promise<Compaction> => new HubCompactor(deps).compact({
    session: s, trigger: 'manual', by: ALICE, chat: { model: 'chat-model', metadata: { model: 'chat-model', provider: 'openrouter' } }, upTo: s.transcript.length, ...extra,
  });
  return { store, records, bus, time, deps, sent, session, agentCall, compact, it: new HubCompactor(deps) };
}

describe('compaction settings people and admins store', () => {
  it('keep a person\'s and the admin\'s, and resolve a person\'s chats by both over the hub\'s', async () => {
    const { it: c, time } = await compactor();
    const BOB: ActorId = IDS.actor.parse('act_bob');
    await c.setAdminSettings({ threshold: 70, oldChatMinutes: 10 }, ALICE);
    await c.setPersonSettings(BOB, { size: { tokens: 500 }, threshold: 60 });
    expect(await c.adminSettings()).toEqual({ value: { threshold: 70, oldChatMinutes: 10 }, setBy: ALICE, updatedAt: time.now });
    expect(await c.personSettings(BOB)).toEqual({ size: { tokens: 500 }, threshold: 60 });
    expect(await c.forPerson(BOB)).toMatchObject({ threshold: 60, size: { tokens: 500 }, oldChatMinutes: 10, from: { threshold: 'person', size: 'person', oldChatMinutes: 'admin', alwaysCompactionModel: 'default' } });
    expect(await c.forPerson(ALICE)).toMatchObject({ threshold: 70, from: { threshold: 'admin', size: 'default' } });
  });
});

describe('a chat\'s compactions view', () => {
  it('lists its compactions with its settings, its own, its prompt and its model\'s window', async () => {
    const { session, compact, it: c } = await compactor({ tokens: estimates({ 'chat-model': 64_000 }) });
    const s = await session({ compactionSettings: { threshold: 50 } });
    const done = await compact(s);
    const view = await c.view(s);
    expect(view.compactions.map((one) => one.id)).toEqual([done.id]);
    expect(view).toMatchObject({ own: { threshold: 50 }, settings: { threshold: 50 }, tokens: 0, window: 64_000 });
  });

  it('says a window of 0 without the contextor\'s estimates', async () => {
    const { session, it: c } = await compactor({ tokens: undefined });
    expect(await c.view(await session())).toMatchObject({ compactions: [], own: {}, window: 0 });
  });
});

describe('a chat\'s prompt size', () => {
  it('is its agent\'s last call\'s prompt, with the mean answer of its recent calls', async () => {
    const { session, agentCall, it: c, time } = await compactor();
    const s = await session();
    await agentCall('chat-model', 2 * HOUR, 1_000, 100);
    await agentCall('chat-model', HOUR, 3_000, 300);
    const size = await c.size(s);
    expect(size).toMatchObject({ tokens: 3_000, typicalOutput: 200, last: { model: 'chat-model', provider: 'openrouter', at: time.now - HOUR, prompt: 3_000, output: 300 } });
  });

  it('is planned when it can be, and undefined (with a note) when the agent\'s prompt can\'t be planned', async () => {
    const planned = await compactor();
    expect(await planned.it.plannedTokens(await planned.session(), ALICE, 'chat-model', {})).toBe(1_000);
    const broken = await compactor({ broken: true });
    expect(await broken.it.plannedTokens(await broken.session(), ALICE, 'chat-model', {})).toBeUndefined();
    expect(broken.records.find((record) => record.msg === 'compaction.planned-failed')).toMatchObject({ model: 'chat-model', session: SESSION });
  });
});

describe('a model\'s prices', () => {
  it('are the pinned provider\'s, else the model\'s under any provider, else none', async () => {
    const { it: c } = await compactor({ models: [{ id: 'm', provider: 'a', pricing: { input: 1, output: 2 } }, { id: 'm', provider: 'b', pricing: { input: 3, output: 4 } }] });
    expect(c.prices('m', 'b')).toEqual({ input: 3, output: 4 });
    expect(c.prices('a/m', undefined)).toEqual({ input: 1, output: 2 });
    expect(c.prices('m', 'elsewhere')).toEqual({ input: 1, output: 2 });
    expect(c.prices('other', undefined)).toBeUndefined();
  });
});

describe('the way a compaction is written', () => {
  it('fails, saying so, when no model can take the whole chat, and leaves the chat as it was', async () => {
    const { session, compact, store, records } = await compactor({ tooLarge: ['chat-model'] });
    const failed = await compact(await session());
    expect(failed).toMatchObject({ status: 'failed', error: 'no model can take the whole chat (chat-model)', why: 'chat-model', target: 1 });
    expect((await store.table('sessions').get(SESSION))?.compacted).toBeUndefined();
    expect(records.some((record) => record.msg === 'compaction.too-large')).toBe(true);
  });

  it('fails when the agent\'s request can\'t be made for another reason', async () => {
    const { session, compact } = await compactor({ broken: true });
    expect(await compact(await session())).toMatchObject({ status: 'failed', error: 'the agent is gone' });
  });

  it('falls back to the chat\'s own model when the Compaction role\'s, always used, can\'t take the chat', async () => {
    const { session, compact, sent } = await compactor({ role: 'small-model', tooLarge: ['small-model'] });
    const s = await session({ compactionSettings: { alwaysCompactionModel: true } });
    const done = await compact(s);
    expect(done).toMatchObject({ status: 'done', model: 'chat-model', option: 'plain', why: 'chat-model', whyText: 'Compacted with chat-model: the Compaction role\'s model (small-model) can\'t take the whole chat' });
    expect(sent.map((one) => one.metadata.model)).toEqual(['chat-model']);
    // with no fn declared: the summary request never carries the chat's fns
    expect(sent[0]?.request.tools).toBeUndefined();
  });

  it('fails when neither the role\'s model nor the chat\'s can take it', async () => {
    const { session, compact } = await compactor({ role: 'small-model', tooLarge: ['small-model', 'chat-model'] });
    const failed = await compact(await session({ compactionSettings: { alwaysCompactionModel: true } }));
    expect(failed).toMatchObject({ status: 'failed', error: 'neither small-model nor chat-model can take the whole chat' });
  });

  it('says how long ago the chat last called when its cache is cold and nothing is priced', async () => {
    const hours = await compactor({ role: 'role-model' });
    await hours.agentCall('chat-model', 3 * HOUR);
    expect(await hours.compact(await hours.session())).toMatchObject({
      status: 'done', model: 'role-model', why: 'old-chat', whyText: 'Compacted with role-model: the chat\'s last model call was 3 hours ago, so its prompt cache is likely cold (no prices to compare)',
    });
    const days = await compactor({ role: 'role-model' });
    await days.agentCall('chat-model', 72 * HOUR);
    expect((await days.compact(await days.session())).whyText).toContain('was 3 days ago');
  });

  it('takes the chat\'s warm cache first when nothing is priced', async () => {
    const { session, agentCall, compact, sent } = await compactor({ role: 'role-model' });
    await agentCall('chat-model', 60_000);
    const done = await compact(await session());
    expect(done).toMatchObject({ status: 'done', option: 'cached', model: 'chat-model', why: 'chat-model', whyText: 'Compacted with chat-model (its own request, prompt cache warm): no prices to compare' });
    // the chat's own request, its fns declared but not callable
    expect(sent[0]?.request).toMatchObject({ toolChoice: 'none' });
    expect(sent[0]?.request.tools).toHaveLength(1);
  });

  it('stops at a refused cached request when the compaction was stopped', async () => {
    const controller = new AbortController();
    const { session, agentCall, compact, sent } = await compactor({ role: 'role-model', replies: [new Error('refused with fns')], onStream: () => { controller.abort(); return Promise.resolve(); } });
    await agentCall('chat-model', 60_000);
    const failed = await compact(await session(), { signal: controller.signal });
    expect(failed).toMatchObject({ status: 'failed', error: 'refused with fns' });
    expect(sent).toHaveLength(1);
  });

  it('fails when the model writes no summary', async () => {
    const { session, compact } = await compactor({ replies: [[{ content: '<think>hmm</think>' }, { finishReason: 'stop' }]] });
    expect(await compact(await session())).toMatchObject({ status: 'failed', error: 'the model wrote no summary' });
  });

  it('fails when the chat is deleted while it is summarised', async () => {
    const holder: { store?: Awaited<ReturnType<typeof compactor>>['store'] } = {};
    const made = await compactor({ onStream: async () => { await holder.store?.table('sessions').remove(SESSION); } });
    holder.store = made.store;
    expect(await made.compact(await made.session())).toMatchObject({ status: 'failed', error: `no session ${SESSION}` });
  });

  it('keeps the cached tokens and cut-short mark the provider reports', async () => {
    const { session, compact } = await compactor({ replies: [[{ content: 'Summary.' }, { finishReason: 'length', usage: { text: { input: 10, cached: 7, output: 3 } } }]] });
    expect(await compact(await session())).toMatchObject({ status: 'done', summary: 'Summary.', cutShort: true, cached: 7 });
  });
});

describe('compacting by hand', () => {
  it('is refused while the chat is answering', async () => {
    const { session, it: c } = await compactor();
    const s = await session({ status: 'running' });
    await expect(c.manual({ session: s, by: ALICE })).rejects.toMatchObject({ reason: 'conflict' });
    await expect(c.manual({ session: s, by: ALICE })).rejects.toThrow(/answering/);
  });
});

describe('the check before a model switch', () => {
  it('says nothing is needed without the contextor\'s estimates', async () => {
    const { session, it: c } = await compactor({ tokens: undefined });
    expect(await c.check(await session(), { model: 'other-model' })).toEqual({ needed: false, tokens: 0, window: 0, threshold: 0 });
  });

  it('says a compaction is needed, by which model and at what estimated cost, when the prompt is over the new model\'s threshold', async () => {
    const { session, agentCall, it: c } = await compactor({ tokens: estimates({ 'small-model': 4_000, 'chat-model': 100_000 }), models: [{ id: 'chat-model', provider: 'openrouter', pricing: { input: 1, output: 2 } }] });
    await agentCall('chat-model', 60_000, 5_000);
    const check = await c.check(await session(), { model: 'small-model' });
    // 80% of the small model's 4,000 window; the summary is held to the 2,000 least
    expect(check).toMatchObject({ needed: true, tokens: 5_000, window: 4_000, threshold: 3_200, model: 'chat-model', target: 2_000 });
    expect(check.estimatedCost).toBeCloseTo((5_000 * 1 + 2_000 * 2) / 1_000_000);
  });
});

describe('undoing a compaction', () => {
  it('is refused for one that doesn\'t exist, one undone already, and while the chat is answering', async () => {
    const { session, compact, it: c, store } = await compactor();
    await expect(c.undo(IDS.compaction.parse('cmp_none'), ALICE)).rejects.toBeInstanceOf(CompactionRefused);
    const done = await compact(await session());
    await store.table('sessions').update(SESSION, { status: 'running' });
    await expect(c.undo(done.id, ALICE)).rejects.toThrow(/answering/);
    await store.table('sessions').update(SESSION, { status: 'idle' });
    expect(await c.undo(done.id, ALICE)).toMatchObject({ undone: true, undoneBy: ALICE });
    await expect(c.undo(done.id, ALICE)).rejects.toThrow(/undone already/);
  });

  it('is refused as not found when its chat is gone', async () => {
    const { session, compact, it: c, store } = await compactor({ tokens: undefined });
    const done = await compact(await session());
    await store.table('sessions').remove(SESSION);
    await expect(c.undo(done.id, ALICE)).rejects.toMatchObject({ reason: 'not-found' });
  });
});

describe('automatic compaction', () => {
  it('does nothing without the contextor\'s estimates or for an archived chat', async () => {
    const none = await compactor({ tokens: undefined });
    const input = { session: SESSION, run: fake<Run>({}), turn: fake<Turn>({}), model: 'chat-model', metadata: {}, trigger: 'threshold' as const };
    expect(await none.it.auto(input)).toBeUndefined();
    const archived = await compactor();
    await archived.session({ archived: true });
    expect(await archived.it.auto(input)).toBeUndefined();
  });
});

describe('a request with no fns', () => {
  it('writes an assistant message\'s text parts and its calls as one text', () => {
    const request: Request = {
      messages: [
        { role: 'assistant', content: fake<Message['content']>([{ type: 'text', content: 'Looking.' }, { type: 'image', content: 'x' }]), toolCalls: [{ id: 'c1', name: 'fs_read', arguments: '{"path":"a"}' }] },
        { role: 'tool', toolCallId: 'c9', content: 'orphan' },
      ],
    };
    expect(withoutFns(request).messages).toEqual([
      { role: 'assistant', content: 'Looking.\n\nCalled fs_read with {"path":"a"}' },
      { role: 'user', content: 'Result of a fn call:\norphan' },
    ]);
  });
});


