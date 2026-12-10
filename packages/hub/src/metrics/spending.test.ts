/**
 * Spending from the model calls' recorded costs: a chat's whole cost with its subagents' chats, its turns and retries;
 * cost by tool, kept as each model call is recorded, adding up to the chat's cost exactly; and a fn run's own share
 * rolled up on it, so a tool row shows what it cost instead of $0.
 */
import { fn, g, agent, system } from '@fnloom/sdk';
import { mintId, type Turn } from '@fnloom/core';
import { afterEach, describe, expect, it } from 'vitest';
import { AGENT_KIND, type AgentKind, type RunInput } from '../execution/index.ts';
import { AGENT, ALICE, calls, executionRig, says, SESSION, type ExecutionRig } from '../execution/testing.ts';
import { sessionCost, spendReport, toolUsage } from './spending.ts';
import { backfillToolCosts, repriceToolCosts } from '../execution/tool-costs.ts';

const readDef = fn({ description: 'Read a file.', args: g.obj({ path: g.text() }), returns: g.text(), tags: ['read'] });
const files = system('fs', { description: 'Files.' }).with({ fns: { read: readDef } });
const helper = agent({ description: 'Helps.', args: g.obj({}), returns: g.text(), instructions: 'Be helpful.', tools: [files.fns.read], maxIterations: 4 });

let rig: ExecutionRig;
afterEach(async () => { await rig.module.stop(); });

function agentInput(turn: Turn): RunInput & { kind: AgentKind } {
  return { kind: AGENT_KIND, fn: 'tools/helper', args: {}, turn: turn.id, key: 'answer', actor: ALICE, caller: AGENT, priority: 'interactive', background: false, handlers: [], session: SESSION };
}

describe('spending', () => {
  it('splits a chat’s cost by tool so the parts add up to it exactly, and puts each fn run’s own share on it', async () => {
    rig = await executionRig();
    rig.catalog.add('fs', 'read', readDef);
    rig.catalog.add('tools', 'helper', helper);
    await rig.module.start();
    const fs = rig.connect('fs');
    // a large result: it costs on every later call that carries it
    fs.behaviour.run = () => Promise.resolve({ status: 'done', result: 'x'.repeat(20_000) });
    await rig.session();
    const turn = await rig.turn({ session: SESSION, text: 'What is in a.txt?' });
    rig.provider.script(calls([['fs__read', { path: 'a.txt' }]], 0.002), [{ content: 'All x.' }, { finishReason: 'stop', usage: { text: { input: 5_200, output: 4 }, cost: 0.0052 } }]);
    const { run } = await rig.module.agents.start(agentInput(turn));
    expect((await rig.module.runs.wait(run)).status).toBe('done');

    const modelCalls = (await rig.store.table('modelCalls').find({ where: { session: SESSION }, limit: 10 })).items;
    const chatCost = modelCalls.reduce((sum, call) => sum + call.cost, 0);
    expect(chatCost).toBeCloseTo(0.0072, 10);
    const shares = (await rig.store.table('toolCostShares').find({ where: { session: SESSION }, limit: 100 })).items;
    // by tool, plus reasoning, text, the system prompt and the rest of the conversation: the chat's cost, exactly
    expect(shares.reduce((sum, share) => sum + share.cost, 0)).toBeCloseTo(chatCost, 12);
    expect(new Set(shares.map((share) => share.method))).toEqual(new Set(['scaled']));

    // the read's own cost: its args, and its large result in the call that carried it, scaled to actual
    const read = (await rig.store.table('runs').find({ where: { parent: run }, limit: 5 })).items.find((one) => one.fn === 'fs/read');
    expect(read?.toolCost?.cost).toBeGreaterThan(0.004);
    expect(read?.toolCost).toMatchObject({ calls: 1, method: 'scaled' });
    expect(read?.toolCost?.resultTokens).toBeGreaterThan(4_000);

    // the chat's whole cost, with the read as its costliest tool
    const cost = await sessionCost(rig.store, SESSION);
    expect(cost.total).toBeCloseTo(chatCost, 12);
    expect(cost.thisTurn).toBeCloseTo(chatCost, 12);
    expect(cost.byTool[0]).toMatchObject({ fn: 'fs/read', calls: 1, estimated: false });

    // Admin's tool usage: the same figures, the read flagged for its large result
    const usage = await toolUsage(rig.store, { period: 'all' }, rig.time.now);
    expect(usage.total).toBeCloseTo(chatCost, 12);
    const row = usage.rows.find((one) => one.fn === 'fs/read');
    expect(row?.flags).toContain('big-result');
    expect(row?.resultReads).toBe(1);
    expect((row?.cost ?? 0) + (usage.rows.filter((one) => one.fn !== 'fs/read').reduce((sum, one) => sum + one.cost, 0)) + usage.other.system + usage.other.history + usage.other.reasoning + usage.other.text).toBeCloseTo(chatCost, 12);
    expect(usage.biggest[0]).toMatchObject({ fn: 'fs/read', run: read?.id });

    // the one-off backfill makes the same shares for calls recorded before they were kept
    await rig.store.table('toolCostShares').removeWhere({ session: SESSION });
    expect(await backfillToolCosts(rig.store, rig.log, () => ({ input: 1, output: 2 }))).toBe(2);
    const again = (await rig.store.table('toolCostShares').find({ where: { session: SESSION }, limit: 100 })).items;
    expect(again.reduce((sum, share) => sum + share.cost, 0)).toBeCloseTo(chatCost, 12);
    expect(await backfillToolCosts(rig.store, rig.log, () => undefined)).toBe(0);

    // shares kept at a dollar a token (a free model's call, before the fix) are split again to the calls' real cost,
    // and the read's own cost rolled up again; shares that already fit are left alone
    const readCost = (await rig.store.table('runs').get(read?.id ?? run))?.toolCost?.cost ?? 0;
    for (const share of again) await rig.store.table('toolCostShares').update(share.id, { cost: share.inputTokens + share.cachedTokens * 0.1 + share.outputTokens * 4 });
    await rig.store.table('runs').update(read?.id ?? run, { toolCost: { cost: 15_138.7, inputTokens: 0, cachedTokens: 0, outputTokens: 0, calls: 4, resultTokens: 0, method: 'estimated' } });
    expect(await repriceToolCosts(rig.store, rig.log, () => ({ input: 1, output: 2 }))).toBe(2);
    const repriced = (await rig.store.table('toolCostShares').find({ where: { session: SESSION }, limit: 100 })).items;
    expect(repriced.reduce((sum, share) => sum + share.cost, 0)).toBeCloseTo(chatCost, 12);
    expect((await rig.store.table('runs').get(read?.id ?? run))?.toolCost).toMatchObject({ calls: 1, method: 'scaled' });
    expect((await rig.store.table('runs').get(read?.id ?? run))?.toolCost?.cost).toBeCloseTo(readCost, 12);
    expect(await repriceToolCosts(rig.store, rig.log, () => undefined)).toBe(0);
  });

  it('estimates a known result size at the model’s price when the provider reports no usage, and marks it estimated', async () => {
    rig = await executionRig();
    rig.catalog.add('fs', 'read', readDef);
    rig.catalog.add('tools', 'helper', helper);
    await rig.module.start();
    const fs = rig.connect('fs');
    // 20,000 characters: 5,000 tokens at about four characters a token
    fs.behaviour.run = () => Promise.resolve({ status: 'done', result: 'x'.repeat(20_000) });
    await rig.session();
    const turn = await rig.turn({ session: SESSION, text: 'Read a.txt' });
    // the second call reports no usage: its parts stand as estimated, at the test model's $1 per million input tokens
    rig.provider.script(calls([['fs__read', { path: 'a.txt' }]], 0.002), [{ content: 'Done.' }, { finishReason: 'stop' }]);
    const { run } = await rig.module.agents.start(agentInput(turn));
    expect((await rig.module.runs.wait(run)).status).toBe('done');
    const results = (await rig.store.table('toolCostShares').find({ where: { run, part: 'result' }, limit: 5 })).items;
    expect(results).toHaveLength(1);
    // the tool reply carries the result as the model reads it: its 20,000 characters and nothing much else
    expect(results[0]?.estimate).toBeGreaterThanOrEqual(5_000);
    expect(results[0]?.estimate).toBeLessThan(5_020);
    expect(results[0]).toMatchObject({ method: 'estimated', scale: 1, fn: 'fs/read' });
    expect(results[0]?.inputTokens).toBe(results[0]?.estimate);
    expect(results[0]?.cost).toBeCloseTo((results[0]?.estimate ?? 0) * 1e-6, 12);
    const read = (await rig.store.table('runs').find({ where: { parent: run }, limit: 5 })).items.find((one) => one.fn === 'fs/read');
    expect(read?.toolCost?.method).toBe('estimated');
    expect(read?.toolCost?.resultTokens).toBe(results[0]?.estimate);
  });

  it('adds a subagent’s chat to its parent chat’s total, and reports spend by model and provider from the same calls', async () => {
    rig = await executionRig();
    rig.catalog.add('tools', 'helper', helper);
    await rig.module.start();
    await rig.session();
    const sub = mintId('session', () => 'sub');
    await rig.store.table('sessions').insert({
      id: sub, title: 'Sub', owner: ALICE, agent: 'tools/helper', participants: [], systems: 'all', tools: [], context: [], status: 'idle', transcript: [], createdAt: 0, updatedAt: 0, archived: false,
      subagent: { chat: SESSION, run: mintId('run', () => 'parent'), turn: mintId('turn', () => 'parent'), level: 1, depthLeft: 0, limits: { maxSpend: 1, timeout: 60_000, depth: 0 } },
    });
    const turn = await rig.turn({ session: SESSION, text: 'Hi' });
    rig.provider.script(says('Hello.', 0.001));
    const { run } = await rig.module.agents.start(agentInput(turn));
    await rig.module.runs.wait(run);
    const subTurn = await rig.turn({ session: sub, text: 'Hi' });
    rig.provider.script(says('Hi there.', 0.002));
    const subRun = await rig.module.agents.start({ ...agentInput(subTurn), session: sub });
    await rig.module.runs.wait(subRun.run);

    // the subagent's chat summarized once (the hub's own work, no run)
    await rig.store.table('modelCalls').insert({
      id: mintId('modelCall', () => 'summary'), provider: 'openrouter', model: 'test-model', session: sub, purpose: 'compaction', cost: 0.0005, status: 'done',
      sent: 0, received: 0, queued: 0, startedAt: rig.time.now, modality: 'chat', units: { modality: 'chat', input: 100, output: 20 },
    });
    const cost = await sessionCost(rig.store, SESSION);
    expect(cost.total).toBeCloseTo(0.0035, 12);
    expect(cost.subagents).toBeCloseTo(0.002, 12);
    expect(cost.chat).toBeCloseTo(0.001, 12);
    expect(cost.summaries).toBeCloseTo(0.0005, 12);
    // a partition: each call counted once, so the rows add up to the total
    expect(cost.chat + cost.subagents + cost.summaries + cost.background).toBeCloseTo(cost.total, 12);
    // by tool and by part add up to it too: the summary is the part not split
    expect(cost.byTool.reduce((sum, tool) => sum + tool.cost, 0) + cost.rest.system + cost.rest.history + cost.rest.reasoning + cost.rest.text + cost.rest.unsplit).toBeCloseTo(cost.total, 12);
    expect(cost.rest.unsplit).toBeCloseTo(0.0005, 12);
    const byModel = await spendReport(rig.store, { by: 'model', period: 'all', now: rig.time.now });
    expect(byModel.total).toBeCloseTo(0.0035, 12);
    expect(byModel.lines[0]).toMatchObject({ key: 'test-model', calls: 3 });
    const byProvider = await spendReport(rig.store, { by: 'provider', period: 'week', now: rig.time.now + 1 });
    expect(byProvider.lines.map((line) => line.cost.toFixed(4))).toEqual(['0.0035']);
    expect(byProvider.lines[0]?.trend).toHaveLength(7);
    expect(byProvider.lines[0]?.trend.reduce((a, b) => a + b, 0)).toBeCloseTo(0.0035, 12);
  });
});
