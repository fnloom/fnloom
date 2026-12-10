/**
 * A model call that fails for a passing reason (a rate limit, a dropped stream) is tried again as the same step, after
 * a wait, and the run tree shows the step as one model call with its tries: why each failed, and every try's billed
 * cost together. A refused request is not tried again as it was. Retries never use up the agent's steps.
 */
import { agent, fn, g } from '@fnloom/sdk';
import type { Chunk } from '@aeye/core';
import type { Turn } from '@fnloom/core';
import { afterEach, describe, expect, it } from 'vitest';
import { stepCalls } from '../api/web/runs.ts';
import { AGENT_KIND, type AgentKind, type RunInput } from './index.ts';
import { stateOf } from './agent.ts';
import { AGENT, ALICE, executionRig, says, SESSION, testSettings, type ExecutionRig } from './testing.ts';

const helper = agent({ description: 'Helps.', args: g.obj({}), returns: g.text(), instructions: 'Be helpful.', tools: [], maxIterations: 1 });
const readDef = fn({ description: 'Read a file.', args: g.obj({ path: g.text() }), returns: g.text(), tags: ['read'] });

let rig: ExecutionRig;
afterEach(async () => { await rig.module.stop(); });

async function started(): Promise<ExecutionRig> {
  rig = await executionRig({ settings: testSettings({}, { FNLOOM_LLM_RETRY_WAIT: 5, FNLOOM_LLM_STEP_RETRIES: 3 }) });
  rig.catalog.add('fs', 'read', readDef);
  rig.catalog.add('tools', 'helper', helper);
  await rig.module.start();
  return rig;
}

function agentInput(turn: Turn): RunInput & { kind: AgentKind } {
  return {
    kind: AGENT_KIND, fn: 'tools/helper', args: {}, turn: turn.id, key: 'answer', actor: ALICE, caller: AGENT, priority: 'interactive', background: false, handlers: [],
    session: SESSION,
  };
}

/** A provider's 429, as aeye's providers throw it once their own tries are spent: it asks for a short wait. */
function rateLimited(): Error {
  return Object.assign(new Error('[anthropic] Rate limit exceeded'), { name: 'RateLimitError', retryAfter: 0.01, cause: Object.assign(new Error('429 {"type":"error","error":{"type":"rate_limit_error","message":"Number of request tokens has exceeded your per-minute rate limit"}}'), { status: 429 }) });
}

/** A stream that drops part way, after the provider billed the prompt it read. */
function dropped(): Array<Chunk | Error> {
  return [{ content: 'Half an ans', usage: { text: { input: 1_000 }, cost: 0.0012 } }, Object.assign(new Error('terminated'), { name: 'APIConnectionError' })];
}

describe('a model call that fails for a passing reason', () => {
  it('is tried again as the same step: one model call in the tree with its tries, why each failed, and what was billed', async () => {
    const r = await started();
    await r.session();
    const turn = await r.turn({ session: SESSION, text: 'Hello?' });
    // the rig's clock moves on between tries, as time does
    const later = <T,>(reply: T) => (): T => { r.time.now += 1_000; return reply; };
    r.provider.script(later(rateLimited()), later(dropped()), later(says('Hello there.', 0.003)));

    const { run } = await r.module.agents.start(agentInput(turn));
    const settled = await r.module.runs.wait(run);
    expect(settled).toEqual({ status: 'done', result: 'Hello there.' });

    // the tries, each its own record, all of step 0
    const records = (await r.store.table('modelCalls').find({ where: { run }, order: [['startedAt', 'asc']], limit: 10 })).items;
    expect(records.map((call) => [call.status, call.iteration, call.failure?.kind, call.failure?.status])).toEqual([
      ['failed', 0, 'rate-limit', 429], ['failed', 0, 'connection', undefined], ['done', 0, undefined, undefined],
    ]);
    // the provider's words, not aeye's "Chat streaming failed"
    expect(records[0]?.error).toContain('rate limit');
    expect(records[1]?.error).toBe('terminated');
    // each failed try said when the step would be tried again
    expect(records[0]?.failure?.retryIn).toBe(10);
    expect(records[1]?.failure?.retryIn).toBe(20);
    // the dropped stream was billed for what it read, and its record says so
    expect(records[1]?.cost).toBeCloseTo(0.0012, 6);
    expect(records[1]?.units).toMatchObject({ modality: 'chat', input: 1_000 });

    // the tree: one model call for the step, three tries, two failed, every try's cost together
    const interactions = (await r.store.table('llmInteractions').find({ where: { run }, order: [['queuedAt', 'asc']], limit: 10 })).items;
    const rows = stepCalls(interactions);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'done', iteration: 0 });
    expect(rows[0]?.attempts?.map((one) => [one.status, one.failure?.kind])).toEqual([['failed', 'rate-limit'], ['failed', 'connection']]);
    expect(rows[0]?.attempts?.[0]?.error).toContain('rate limit');
    expect(rows[0]?.cost).toBeCloseTo(0.0012 + 0.003, 6);
    // the run's cost is what was billed: the dropped stream's prompt and the answer
    expect((await r.module.runs.get(run))?.cost).toBeCloseTo(0.0042, 6);

    // the retries used no step: the agent answered in its one allowed step
    const row = await r.module.runs.get(run);
    expect(row === undefined ? undefined : stateOf(row).iteration).toBe(0);
  });

  it('fails the run with the provider’s words once its tries are spent, or at once for a refused request', async () => {
    const r = await started();
    await r.session();
    const turn = await r.turn({ session: SESSION, text: 'Hello?' });
    r.provider.script(rateLimited(), rateLimited(), rateLimited(), rateLimited());
    const { run } = await r.module.agents.start(agentInput(turn));
    const settled = await r.module.runs.wait(run);
    expect(settled.status).toBe('failed');
    expect((await r.store.table('modelCalls').find({ where: { run }, limit: 10 })).items).toHaveLength(4);

    const next = await r.turn({ session: SESSION, text: 'Again?' });
    r.provider.script(Object.assign(new Error('400 tools.3.custom: Invalid schema'), { status: 400 }));
    const refused = await r.module.agents.start({ ...agentInput(next), key: 'again' });
    expect((await r.module.runs.wait(refused.run)).status).toBe('failed');
    const tries = (await r.store.table('modelCalls').find({ where: { run: refused.run }, limit: 10 })).items;
    expect(tries.map((call) => [call.status, call.failure?.kind, call.failure?.status])).toEqual([['failed', 'refused', 400]]);
  });
});
