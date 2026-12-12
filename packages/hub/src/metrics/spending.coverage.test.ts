/**
 * Spending reports read straight from stored rows: spend by person (from the ledger, with names), by chat (with the
 * chats' titles), by provider (tokens put under the provider each model's calls went to), a hidden cost for people who
 * may not see figures, and tool usage with its flags (big results, big definitions, repeated calls) and largest results.
 */
import { BIG_DEFINITION_TOKENS, BIG_RESULT_TOKENS, mintId, QualifiedName, RunId, SessionId, TurnId, type ModelCall, type ToolCostShare } from '@fnloom/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeRun } from '../chat/testing.ts';
import { actorId, ledger, user } from '../store/fixtures.ts';
import type { SqliteStore } from '../store/sqlite.ts';
import { testStore } from '../testing.ts';
import { chatToolCosts, hiddenCost, spendReport, toolUsage, withChatTitles } from './spending.ts';

const DAY = 24 * 60 * 60 * 1_000;
const NOW = 100 * DAY;

let store: SqliteStore;
beforeEach(async () => { store = await testStore(); });
afterEach(async () => { await store.close(); });

interface CallFields { cost: number; startedAt: number; session?: SessionId; provider?: string; model?: string; status?: ModelCall['status']; run?: RunId }

function call(n: number, fields: CallFields): ModelCall {
  return {
    id: mintId('modelCall', () => `c${String(n)}`), provider: 'openrouter', model: 'm-a', status: 'done', sent: 0, received: 0, queued: 0,
    modality: 'chat', units: { modality: 'chat', input: 10, output: 2 }, ...fields,
  };
}

function share(n: number, fields: Partial<ToolCostShare>): ToolCostShare {
  return {
    id: `share:${String(n)}`, modelCall: mintId('modelCall', () => `s${String(n)}`), run: RunId.parse('run_agent'), model: 'm-a', iteration: 0, part: 'args',
    inputTokens: 0, cachedTokens: 0, outputTokens: 0, cost: 0, estimate: 0, scale: 1, method: 'scaled', at: NOW - 1_000, ...fields,
  };
}

function session(id: string, title: string) {
  return {
    id: SessionId.parse(id), title, owner: actorId(1), agent: QualifiedName.parse('tools/helper'), participants: [], systems: 'all' as const, tools: [], context: [], status: 'idle' as const,
    transcript: [], createdAt: 0, updatedAt: 0, archived: false,
  };
}

describe('spending reports', () => {
  it('hides every figure of a chat cost for someone who may not see spending', () => {
    const hidden = hiddenCost();
    expect(hidden.hidden).toBe(true);
    expect([hidden.total, hidden.chat, hidden.subagents, hidden.calls, hidden.retries, hidden.rest.unsplit]).toEqual([0, 0, 0, 0, 0, 0]);
    expect(hidden.byTool).toEqual([]);
  });

  it('reports spend by person from the ledger, named where the person is known, costliest first with a daily trend', async () => {
    await store.table('actors').insert(user(1, { name: 'Alice' }));
    await store.table('ledger').putAll([
      ledger(1, { actor: actorId(1), at: NOW - 2 * DAY + 10, cost: 0.5, tokens: 100 }),
      ledger(2, { actor: actorId(1), at: NOW - 1 * DAY + 10, cost: 0.25, tokens: 50 }),
      ledger(3, { actor: actorId(2), at: NOW - 1 * DAY + 20, cost: 2, tokens: 7 }),
      // before the week: left out
      ledger(4, { actor: actorId(1), at: NOW - 30 * DAY, cost: 9, tokens: 1 }),
    ]);
    const report = await spendReport(store, { by: 'person', period: 'week', now: NOW });
    expect(report.by).toBe('person');
    expect(report.buckets).toHaveLength(7);
    expect(report.lines.map((line) => [line.key, line.label, line.cost, line.calls, line.tokens, line.failed])).toEqual([
      [actorId(2), undefined, 2, 1, 7, 0],
      [actorId(1), 'Alice', 0.75, 2, 150, 0],
    ]);
    expect(report.total).toBeCloseTo(2.75, 12);
    expect(report.calls).toBe(3);
    const alice = report.lines[1];
    expect(alice?.trend.reduce((a, b) => a + b, 0)).toBeCloseTo(0.75, 12);
    expect(alice?.trend.filter((cost) => cost > 0)).toHaveLength(2);
  });

  it('reports spend by chat with failed calls counted and the chats titled; other reports keep their keys', async () => {
    const one = SessionId.parse('ses_one');
    const two = SessionId.parse('ses_two');
    await store.table('sessions').insert(session('ses_one', 'Trip planning'));
    await store.table('modelCalls').insert(call(1, { session: one, cost: 0.4, startedAt: NOW - 1_000 }));
    await store.table('modelCalls').insert(call(2, { session: one, cost: 0.1, startedAt: NOW - 500, status: 'failed' }));
    await store.table('modelCalls').insert(call(3, { session: two, cost: 0.2, startedAt: NOW - 200 }));
    await store.table('ledger').putAll([ledger(1, { session: one, at: NOW - 900, tokens: 40 }), ledger(2, { session: two, at: NOW - 100, tokens: 5 })]);
    const report = await spendReport(store, { by: 'chat', period: 'all', now: NOW });
    expect(report.lines.map((line) => [line.key, line.calls, line.failed, line.tokens])).toEqual([[one, 2, 1, 40], [two, 1, 0, 5]]);
    expect(report.lines[0]?.cost).toBeCloseTo(0.5, 12);
    const titled = await withChatTitles(store, report);
    expect(titled.lines.map((line) => line.label)).toEqual(['Trip planning', undefined]);
    // a report by model isn't touched
    const byModel = await spendReport(store, { by: 'model', period: 'all', now: NOW });
    expect(await withChatTitles(store, byModel)).toBe(byModel);
  });

  it('puts tokens under the provider each model went to, a model no call names counted under none of them, and narrows to a person’s runs', async () => {
    await store.table('modelCalls').insert(call(1, { provider: 'openai', model: 'gpt', cost: 1, startedAt: NOW + 1_000, run: RunId.parse('run_mine') }));
    await store.table('modelCalls').insert(call(2, { provider: 'anthropic', model: 'claude', cost: 3, startedAt: NOW + 1_000, run: RunId.parse('run_theirs') }));
    await store.table('ledger').putAll([
      ledger(1, { model: 'gpt', tokens: 10, at: NOW + 1_000, actor: actorId(1) }),
      ledger(2, { model: 'claude', tokens: 20, at: NOW + 1_000, actor: actorId(2) }),
      ledger(3, { model: 'ghost', tokens: 5, at: NOW + 1_000, actor: actorId(1) }),
    ]);
    await store.table('runs').insert(makeRun({ id: RunId.parse('run_mine'), fn: QualifiedName.parse('hub/chat'), turn: TurnId.parse('trn_1'), actor: actorId(1) }));
    await store.table('runs').insert(makeRun({ id: RunId.parse('run_theirs'), fn: QualifiedName.parse('hub/chat'), turn: TurnId.parse('trn_1'), actor: actorId(2) }));
    const all = await spendReport(store, { by: 'provider', period: 'today', now: NOW + 5 * 60 * 60 * 1_000 });
    expect(all.lines.map((line) => [line.key, line.cost, line.tokens])).toEqual([['anthropic', 3, 20], ['openai', 1, 10]]);
    const mine = await spendReport(store, { by: 'provider', period: 'month', now: NOW + 5 * 60 * 60 * 1_000, actor: actorId(1) });
    expect(mine.lines.map((line) => line.key)).toEqual(['openai']);
    expect(mine.lines[0]?.tokens).toBe(10);
    expect(mine.buckets).toHaveLength(30);
  });

  it('sums each fn’s cost in a chat with its calls, and marks fns whose figures were estimated', async () => {
    const chat = SessionId.parse('ses_chat');
    await store.table('toolCostShares').putAll([
      share(1, { session: chat, fn: 'fs/read', cost: 0.3, method: 'estimated' }),
      share(2, { session: chat, fn: 'fs/write', cost: 0.5 }),
      share(3, { session: chat, cost: 0.9, part: 'system' }),
    ]);
    await store.table('runs').insert(makeRun({ id: RunId.parse('run_r1'), fn: QualifiedName.parse('fs/read'), turn: TurnId.parse('trn_1'), actor: actorId(1), session: chat }));
    await store.table('runs').insert(makeRun({ id: RunId.parse('run_r2'), fn: QualifiedName.parse('fs/read'), turn: TurnId.parse('trn_1'), actor: actorId(1), session: chat }));
    expect(await chatToolCosts(store, [chat])).toEqual([
      { fn: 'fs/write', cost: 0.5, calls: 0, estimated: false },
      { fn: 'fs/read', cost: 0.3, calls: 2, estimated: true },
    ]);
  });

  it('flags big results, big definitions and repeated calls, and lists each largest result once', async () => {
    const run = RunId.parse('run_agent');
    await store.table('toolCostShares').putAll([
      share(1, { fn: 'fs/read', part: 'definition', cost: 0.01, estimate: BIG_DEFINITION_TOKENS + 1, inputTokens: 5 }),
      share(2, { fn: 'fs/read', part: 'args', cost: 0.02, outputTokens: 3 }),
      share(3, { fn: 'fs/read', part: 'result', cost: 0.5, estimate: BIG_RESULT_TOKENS + 10, toolCall: 'tc1', fnRun: RunId.parse('run_read'), session: SessionId.parse('ses_a'), cachedTokens: 7 }),
      // the same result carried by a later call: listed once
      share(4, { fn: 'fs/read', part: 'result', cost: 0.4, estimate: BIG_RESULT_TOKENS + 10, toolCall: 'tc1', iteration: 1 }),
      share(5, { fn: 'web/get', part: 'result', cost: 0.07, estimate: 30, toolCall: 'tc2', method: 'unpriced' }),
      share(6, { part: 'history', cost: 1 }),
    ]);
    for (const id of ['run_x1', 'run_x2', 'run_x3']) {
      await store.table('runs').insert(makeRun({ id: RunId.parse(id), fn: QualifiedName.parse('web/get'), turn: TurnId.parse('trn_1'), actor: actorId(1), parent: run, root: run, args: { url: 'a' }, createdAt: NOW - 50 }));
    }
    const report = await toolUsage(store, { period: 'all' }, NOW);
    expect(report.total).toBeCloseTo(2, 12);
    expect(report.other.history).toBe(1);
    const read = report.rows.find((row) => row.fn === 'fs/read');
    expect(read).toMatchObject({ calls: 1, resultReads: 2, definitionTokens: BIG_DEFINITION_TOKENS + 1, largestResult: BIG_RESULT_TOKENS + 10, inputTokens: 5, outputTokens: 3, cachedTokens: 7, estimated: false });
    expect(read?.flags).toEqual(['big-result', 'big-definition']);
    expect(read?.cost).toBeCloseTo(0.93, 12);
    expect(read?.share).toBeCloseTo(0.465, 12);
    const get = report.rows.find((row) => row.fn === 'web/get');
    expect(get).toMatchObject({ estimated: true, flags: ['repeated'] });
    expect(report.rows[0]?.fn).toBe('fs/read');
    expect(report.biggest.map((one) => [one.fn, one.run, one.session])).toEqual([['fs/read', RunId.parse('run_read'), SessionId.parse('ses_a')], ['web/get', undefined, undefined]]);

    // one system's fns only, for one model and person
    const web = await toolUsage(store, { period: 'all', system: 'web', model: 'm-a' }, NOW);
    expect(web.rows.map((row) => row.fn)).toEqual(['web/get']);
    const nobody = await toolUsage(store, { period: 'today', person: actorId(9) }, NOW);
    expect(nobody.rows).toEqual([]);
    expect(nobody.total).toBe(0);
    expect(nobody.since).toBeDefined();
  });
});
