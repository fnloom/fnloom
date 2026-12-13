/**
 * One MCP tool call as a run, the endings the MCP tests don't reach: a run that never finished, was paused or
 * cancelled; a run that can't start (its turn fails); a call that runs out of time, waits too long for approval, or
 * whose client left before or while it ran; and a run that is gone when it settles.
 */
import { limiter } from '@ayepi/rate';
import type { McpCaller } from '@ayepi/mcp';
import { ActorId, HubMcp, HubMcpId, QualifiedName, RunId, TurnId, type Run, type RunSettled, type RunStatus } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { makeRun } from '../chat/testing.ts';
import type { RunService } from '../execution/index.ts';
import { OPEN_LIMITS } from '../execution/testing.ts';
import { memoryLog, testStore } from '../testing.ts';
import { McpRunner, resultOf } from './calls.ts';

const ALICE = ActorId.parse('act_alice');
const MCP = HubMcp.parse({
  id: HubMcpId.parse('mcp_one'), slug: 'one', name: 'One', instructions: '', rules: { include: {}, exclude: {} }, toolMode: 'each', user: ALICE, actor: ActorId.parse('act_mcp'),
  secretDigest: 'd', grantees: [], origins: [], enabled: true, createdBy: ALICE, createdAt: 1, updatedAt: 1,
});
const FN = QualifiedName.parse('fs/read');
const RUN = RunId.parse('run_one');
const CALLER: McpCaller = { session: 'sess-1', auth: undefined };

const run = (over: Partial<Run>): Run => makeRun({ id: RUN, fn: FN, turn: TurnId.parse('trn_1'), actor: ALICE, ...over });

/** A text an MCP result carries. */
const text = (result: { content: ReadonlyArray<{ type: string; text?: string }> }): string => result.content.map((c) => c.text ?? '').join('');

describe('a settled run as an MCP result', () => {
  it('says when the run didn\'t finish, was cancelled or paused', () => {
    expect(text(resultOf(run({})))).toBe('fs/read did not finish.');
    expect(text(resultOf(run({ outcome: { status: 'cancelled' } })))).toBe('fs/read was cancelled.');
    expect(text(resultOf(run({ outcome: { status: 'paused', resume: {} } })))).toBe('fs/read was paused; it goes on later.');
  });
});

/** A runner over fake runs: `settle` lets the run end; `status` is what `get` reads. */
async function setup(options: { start?: RunService['start']; status?: RunStatus | 'gone'; ask?: number; total?: number } = {}) {
  const store = await testStore();
  await store.table('actors').insert({ id: ALICE, kind: 'user', name: 'Alice', about: '', email: 'alice@example.com', role: 'admin', createdAt: 0, disabled: false });
  const cancelled: RunId[] = [];
  let status: RunStatus | 'gone' = options.status ?? 'running';
  let settle: () => void = () => undefined;
  let fail: (error: Error) => void = () => undefined;
  const settled = new Promise<RunSettled>((resolve, reject) => { settle = () => { resolve({ status: 'done', result: {} }); }; fail = reject; });
  const runs: Pick<RunService, 'start' | 'get' | 'cancel'> = {
    start: options.start ?? (() => Promise.resolve({ run: RUN, settled })),
    get: () => Promise.resolve(status === 'gone' ? undefined : run({ status, ...(status === 'done' ? { outcome: { status: 'done', result: { ok: true } } } : {}) })),
    cancel: (id: RunId) => { cancelled.push(id); status = 'cancelled'; return Promise.resolve({ accepted: true }); },
  };
  const log = memoryLog();
  const runner = new McpRunner({
    store, runs: () => runs, limits: () => ({ resolve: () => Promise.resolve(OPEN_LIMITS) }), clock: () => 1_000, log: log.log,
    settings: { FNLOOM_HUB_MCP_ASK_TIMEOUT: options.ask ?? 60_000, FNLOOM_HUB_MCP_RUN_TIMEOUT: options.total ?? 120_000 },
    rate: limiter({ limit: 100, window: 60_000 }),
  });
  return { store, runner, cancelled, settle, fail, log };
}

describe('an MCP tool call', () => {
  it('ends its turn as failed and says why when the run can\'t start', async () => {
    const s = await setup({ start: () => Promise.reject(new Error('fs is not connected')) });
    const result = await s.runner.call(MCP, FN, {}, CALLER, new AbortController().signal);
    expect(text(result)).toBe('fs is not connected');
    expect((await s.store.table('turns').find({ limit: 1 })).items[0]).toMatchObject({ status: 'failed' });
  });

  it('answers with the run\'s outcome once it settles, also when its settling fails', async () => {
    const s = await setup({ status: 'done' });
    const call = s.runner.call(MCP, FN, {}, CALLER, new AbortController().signal);
    await new Promise((resolve) => setTimeout(resolve, 10));
    s.fail(new Error('settle broke'));
    const result = await call;
    expect(result.isError).not.toBe(true);
    expect((await s.store.table('turns').find({ limit: 1 })).items[0]).toMatchObject({ status: 'done', root: RUN });
  });

  it('says the run is gone when it can\'t be read after it settles', async () => {
    const s = await setup({ status: 'gone' });
    const call = s.runner.call(MCP, FN, {}, CALLER, new AbortController().signal);
    await new Promise((resolve) => setTimeout(resolve, 10));
    s.settle();
    expect(text(await call)).toBe('The run of fs/read is gone.');
  });

  it('cancels the run when the client left before the call started waiting', async () => {
    const s = await setup();
    const gone = new AbortController();
    gone.abort();
    const result = await s.runner.call(MCP, FN, {}, CALLER, gone.signal);
    expect(text(result)).toBe('The call was cancelled by the client.');
    expect(s.cancelled).toEqual([RUN]);
    expect((await s.store.table('turns').find({ limit: 1 })).items[0]).toMatchObject({ status: 'cancelled' });
  });

  it('stops a call that takes too long, and one that waits for approval past its limit', async () => {
    const slow = await setup({ ask: 5, total: 20 });
    expect(text(await slow.runner.call(MCP, FN, {}, CALLER, new AbortController().signal))).toBe('The call took too long and was stopped.');
    expect(slow.cancelled).toEqual([RUN]);
    const asking = await setup({ ask: 5, total: 5_000, status: 'awaiting-approval' });
    expect(text(await asking.runner.call(MCP, FN, {}, CALLER, new AbortController().signal))).toBe('The call was not approved in time.');
    expect(asking.log.records.find((r) => r.msg === 'mcp.call.ended')).toMatchObject({ why: 'unapproved' });
  });
});
