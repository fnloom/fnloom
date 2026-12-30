/**
 * Retention: model calls lose their request and response after the keep time (the metering rows stay), a deleted chat's
 * leftovers go (what a run still settling needs waits for the sweep), and chats deleted before this are found by their
 * turns and finished.
 */
import { IDS, type LlmInteraction, type Run, type Session, type SessionId, type Turn } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { makeRun } from '../chat/testing.ts';
import type { HubStore } from '../store/index.ts';
import { memoryLog, ReadCountingStore, testStore } from '../testing.ts';
import { ALICE, ALICE_INFO, OPEN_LIMITS } from './testing.ts';
import { forgetChat, PRUNE_BATCH, PRUNED_REQUEST, pruneModelCalls, retentionJob, sweepRetention, type RetentionDeps } from './retention.ts';

const DAY = 86_400_000;
const NOW = 400 * DAY;

const session = (id: string, fields: Partial<Session> = {}): Session => ({
  id: IDS.session.parse(id), title: 'T', owner: ALICE, agent: 'hub/chat', participants: [], systems: 'all', tools: [], context: [], status: 'idle', transcript: [],
  createdAt: 0, updatedAt: 0, archived: false, ...fields,
});
const turn = (id: string, chat: SessionId): Turn => ({
  id: IDS.turn.parse(id), session: chat, actor: ALICE, user: ALICE_INFO, time: { now: 0, timeZone: ALICE_INFO.timeZone, local: '' }, status: 'done', limits: OPEN_LIMITS,
  cost: 0, errors: 'feed-back', createdAt: 0,
});
const run = (id: string, chat: SessionId, trn: string, status: Run['status'] = 'done'): Run => makeRun({
  id: IDS.run.parse(id), fn: 'fs/write', turn: IDS.turn.parse(trn), actor: ALICE, session: chat, status, args: { text: 'what the person pasted' },
});
const call = (n: number, fields: Partial<LlmInteraction> = {}): LlmInteraction => ({
  id: IDS.llmInteraction.parse(`llm_${String(n)}`), turn: IDS.turn.parse('trn_1'), run: IDS.run.parse('run_1'), iteration: 0, provider: 'p', model: 'm',
  request: { messages: [{ role: 'user', content: `the whole chat, again (${String(n)})` }], tools: [{ name: 'fs_write', description: 'Writes.', parameters: {} }] },
  response: { content: 'the answer', finishReason: 'stop' }, usage: { input: 100, output: 20 }, cost: 0.01, status: 'done', priority: 'interactive',
  prep: [{ name: 'begin', start: 0, ms: 2 }],
  queuedAt: NOW - 100 * DAY + n, ...fields,
});

function deps(store: HubStore, keepDays = 90): RetentionDeps & { logs: ReturnType<typeof memoryLog> } {
  const logs = memoryLog();
  return { store, clock: () => NOW, log: logs.log, keepDays: () => keepDays, logs };
}

describe('model call retention', () => {
  it('removes the request and response of calls past the keep time, keeping usage, cost, timing and the metering rows', async () => {
    const store = await testStore();
    await store.table('llmInteractions').putAll([call(1), call(2), call(3, { queuedAt: NOW - 10 * DAY })]);
    await store.table('ledger').insert({ id: IDS.ledger.parse('led_1'), at: NOW - 100 * DAY, cost: 0.01, tokens: 120, actor: ALICE, fn: 'hub/chat', run: IDS.run.parse('run_1') });
    expect(await pruneModelCalls(deps(store))).toBe(2);
    const pruned = await store.table('llmInteractions').get(IDS.llmInteraction.parse('llm_1'));
    expect(pruned).toMatchObject({ request: PRUNED_REQUEST, usage: { input: 100, output: 20 }, cost: 0.01, status: 'done', model: 'm', prunedAt: NOW });
    expect(pruned?.response).toBeUndefined();
    expect(pruned?.prep).toEqual([{ name: 'begin', start: 0, ms: 2 }]);
    // the recent call keeps everything, and the ledger is never touched
    expect((await store.table('llmInteractions').get(IDS.llmInteraction.parse('llm_3')))?.request.messages).toHaveLength(1);
    expect(await store.table('ledger').count()).toBe(1);
    // again: nothing more to do
    expect(await pruneModelCalls(deps(store))).toBe(0);
  });

  it('keeps everything when the keep time is 0, and stops when its signal does', async () => {
    const store = await testStore();
    await store.table('llmInteractions').putAll(Array.from({ length: PRUNE_BATCH + 5 }, (_, i) => call(i + 1)));
    expect(await pruneModelCalls(deps(store, 0))).toBe(0);
    const stopped = new AbortController();
    stopped.abort();
    expect(await pruneModelCalls(deps(store), stopped.signal)).toBe(0);
    // in batches until none is left
    expect(await pruneModelCalls(deps(store))).toBe(PRUNE_BATCH + 5);
    expect(await store.table('llmInteractions').count({ prunedAt: { exists: false } })).toBe(0);
  });

  it('reads the calls to prune without their requests and responses', async () => {
    const store = await testStore();
    await store.table('llmInteractions').putAll([call(1), call(2)]);
    const counting = new ReadCountingStore(store);
    await pruneModelCalls(deps(counting));
    expect(counting.finds.filter((find) => find.table === 'llmInteractions').map((find) => find.unread.toSorted())).toEqual([['prep', 'request', 'response', 'selection']]);
  });

  it('runs as an hourly job that hands off on hold', () => {
    const job = retentionJob(deps({} as HubStore)); // eslint-disable-line @typescript-eslint/consistent-type-assertions -- never run here
    expect(job).toMatchObject({ name: 'retention.sweep', every: 3_600_000, onHold: 'handoff' });
  });
});

describe('a deleted chat’s leftovers', () => {
  /** A chat with two turns, a settled run with a child, a running run, their calls, and what else holds its text. */
  async function chatWithHistory(store: HubStore, id: string) {
    const chat = IDS.session.parse(`ses_${id}`);
    await store.table('sessions').insert(session(chat));
    await store.table('turns').putAll([turn(`trn_${id}1`, chat), turn(`trn_${id}2`, chat)]);
    await store.table('runs').putAll([
      run(`run_${id}1`, chat, `trn_${id}1`), { ...run(`run_${id}c`, chat, `trn_${id}1`), parent: IDS.run.parse(`run_${id}1`) }, run(`run_${id}2`, chat, `trn_${id}2`, 'running'),
    ]);
    await store.table('llmInteractions').putAll([
      call(1, { id: IDS.llmInteraction.parse(`llm_${id}1`), session: chat, run: IDS.run.parse(`run_${id}1`), turn: IDS.turn.parse(`trn_${id}1`) }),
      call(2, { id: IDS.llmInteraction.parse(`llm_${id}2`), session: chat, run: IDS.run.parse(`run_${id}2`), turn: IDS.turn.parse(`trn_${id}2`) }),
    ]);
    await store.table('handlerCalls').insert({
      id: IDS.handlerCall.parse(`hcl_${id}`), run: IDS.run.parse(`run_${id}c`), handler: 'ask', args: { q: 'a question from the chat' },
      decl: { description: 'Ask.', args: { name: 'object' }, returns: { name: 'text' } },
      answerer: { user: ALICE }, status: 'answered', createdAt: 0,
    });
    await store.table('ledger').insert({ id: IDS.ledger.parse(`led_${id}`), at: 1, cost: 0.5, tokens: 10, actor: ALICE, fn: 'fs/write', run: IDS.run.parse(`run_${id}1`), session: chat });
    return chat;
  }

  it('goes when the chat does, except what a run still settling needs; the sweep finishes once it settles', async () => {
    const store = await testStore();
    const chat = await chatWithHistory(store, 'a');
    const kept = await chatWithHistory(store, 'b');
    await store.table('sessions').remove(chat);
    expect(await forgetChat(store, chat)).toEqual({ llmInteractions: 1, handlerCalls: 1, runs: 2 });
    expect(await store.table('runs').count({ session: chat })).toBe(1);
    expect(await store.table('llmInteractions').count({ session: chat })).toBe(1);
    // its turns wait for the running run: that is how the sweep finds the chat again
    expect(await store.table('turns').count({ session: chat })).toBe(2);
    expect((await sweepRetention(deps(store, 0))).chats).toBe(1);
    expect(await store.table('runs').count({ session: chat })).toBe(1);
    // the run settles: the next sweep takes the rest
    await store.table('runs').update(IDS.run.parse('run_a2'), { status: 'cancelled' });
    const swept = await sweepRetention(deps(store, 0));
    expect(swept).toMatchObject({ chats: 1, removed: { llmInteractions: 1, runs: 1, turns: 2 } });
    for (const table of ['runs', 'turns', 'llmInteractions'] as const) expect(await store.table(table).count({ session: chat })).toBe(0);
    expect(await store.table('handlerCalls').count()).toBe(1);
    // its spend stays; the other chat is untouched; nothing is left to sweep
    expect(await store.table('ledger').get(IDS.ledger.parse('led_a'))).toBeDefined();
    expect(await store.table('runs').count({ session: kept })).toBe(3);
    expect(await store.table('turns').count({ session: kept })).toBe(2);
    expect((await sweepRetention(deps(store, 0))).chats).toBe(0);
  });

  it('takes the subagent chats its runs started, with their own leftovers', async () => {
    const store = await testStore();
    const chat = await chatWithHistory(store, 'a');
    const sub = IDS.session.parse('ses_sub');
    await store.table('sessions').insert(session('ses_sub', { subagentOf: IDS.run.parse('run_a1') }));
    await store.table('turns').insert(turn('trn_sub', sub));
    await store.table('runs').insert(run('run_sub', sub, 'trn_sub'));
    await store.table('messages').insert({
      id: IDS.message.parse('msg_sub'), session: sub, turn: IDS.turn.parse('trn_sub'), author: ALICE, role: 'user', parts: [{ type: 'text', text: 'research this' }], runs: [],
      status: 'done', replyAll: false, answerers: [], createdAt: 0,
    });
    await store.table('sessions').remove(chat);
    const report = await forgetChat(store, chat);
    expect(report).toMatchObject({ sessions: 1, messages: 1, turns: 1 });
    expect(await store.table('sessions').get(sub)).toBeUndefined();
    expect(await store.table('runs').get(IDS.run.parse('run_sub'))).toBeUndefined();
  });

  it('keeps the turns a branch holds a copy of, with their runs, until the last such branch goes', async () => {
    const store = await testStore();
    const chat = await chatWithHistory(store, 'a');
    await store.table('runs').update(IDS.run.parse('run_a2'), { status: 'done' });
    // a branch copied the first turn (its cards read that turn's runs), and an A/B fork copied the second: no branch
    const branch = IDS.session.parse('ses_branch');
    await store.table('sessions').insert(session('ses_branch', { branchOf: chat }));
    await store.table('turns').insert({ ...turn('trn_copy', branch), copyOf: IDS.turn.parse('trn_a1') });
    await store.table('sessions').insert(session('ses_other'));
    await store.table('turns').insert({ ...turn('trn_other', IDS.session.parse('ses_other')), copyOf: IDS.turn.parse('trn_a2') });
    await store.table('sessions').remove(chat);
    expect(await forgetChat(store, chat)).toEqual({ llmInteractions: 1, runs: 1, turns: 1 });
    // the held turn keeps its row, its runs (the child too), the child's handler call and the model call
    expect(await store.table('turns').get(IDS.turn.parse('trn_a1'))).toBeDefined();
    expect(await store.table('turns').get(IDS.turn.parse('trn_a2'))).toBeUndefined();
    expect((await store.table('runs').find({ where: { session: chat }, limit: 10 })).items.map((r) => r.id).toSorted()).toEqual(['run_a1', 'run_ac']);
    expect(await store.table('handlerCalls').count()).toBe(1);
    expect(await store.table('llmInteractions').get(IDS.llmInteraction.parse('llm_a1'))).toBeDefined();
    // the sweep leaves it be
    expect((await sweepRetention(deps(store, 0))).chats).toBe(0);
    // the branch is deleted (its own leftovers go): now the held turn has no branch, and the sweep finishes it
    await store.table('sessions').remove(branch);
    expect(await sweepRetention(deps(store, 0))).toMatchObject({ chats: 2, removed: { runs: 2, handlerCalls: 1, llmInteractions: 1 } });
    for (const table of ['runs', 'turns', 'llmInteractions'] as const) expect(await store.table(table).count({ session: chat })).toBe(0);
  });

  it('finds chats deleted before this by their turns, a chat at a time', async () => {
    const store = await testStore();
    const old = await chatWithHistory(store, 'o');
    await store.table('runs').update(IDS.run.parse('run_o2'), { status: 'done' });
    // deleted as chats were before: only the row
    await store.table('sessions').remove(old);
    const d = deps(store, 0);
    expect(await sweepRetention(d)).toMatchObject({ pruned: 0, chats: 1, removed: { runs: 3, turns: 2, llmInteractions: 2, handlerCalls: 1 } });
    expect(d.logs.records.find((entry) => entry.msg === 'retention.swept')).toBeDefined();
    // a turn with no chat at all (a fn a person ran) is never taken for a deleted chat's
    const own = { ...turn('trn_own', old), session: undefined };
    await store.table('turns').insert(own);
    expect((await sweepRetention(d)).chats).toBe(0);
    expect(await store.table('turns').get(IDS.turn.parse('trn_own'))).toBeDefined();
  });
});
