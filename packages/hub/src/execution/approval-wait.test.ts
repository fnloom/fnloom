/**
 * Phase 1 item 7b: time waiting for a person doesn't use up a turn's time (decided: the clock pauses while a call
 * waits for approval), the wait is kept on the run and the turn apart from the time they worked, and a call stopped
 * by a time limit while it waited says so. A fake clock: a call waits 90 seconds for approval under a 400 ms turn.
 */
import { agent, fn, g, handler, system } from '@fnloom/sdk';
import { LinkSession, PolicyId, type Approval, type SensitivityFlag } from '@fnloom/core';
import { afterEach, describe, expect, it } from 'vitest';
import { linkPayload } from '../testing.ts';
import { fnError } from './errors.ts';
import { AGENT, ALICE, calls, executionRig, OPEN_LIMITS, says, SESSION, until, type ExecutionRig, type TestSystem } from './testing.ts';

const confirm = handler({ description: 'Run this command?', args: g.obj({ command: g.text() }), returns: g.bool(), required: false });
const bash = fn({ description: 'Run a command.', args: g.obj({ command: g.text() }), returns: g.text(), handlers: { confirm }, flags: true });
const files = system('fs', { description: 'Files.' }).with({ fns: { bash } });
const shell = agent({ description: 'Runs commands.', args: g.obj({}), returns: g.text(), instructions: 'Run what you are asked to.', tools: [files.fns.bash] });
const fsLink = LinkSession.parse({ system: 'fs', instance: 'main', boot: 'test-1' });
const flag: SensitivityFlag = { path: '/tmp/t.txt', kind: 'unknown-path', rule: 'outside-path', access: 'write', action: 'ask', why: 'Outside.', certain: false };

/** The turn's time: short enough that a real wait of a little longer would stop it. */
const TURN_TIME = 400;

let rig: ExecutionRig;
afterEach(async () => { await rig.module.stop(); });

async function started(): Promise<{ r: ExecutionRig; fs: TestSystem }> {
  rig = await executionRig();
  rig.catalog.add('fs', 'bash', bash);
  rig.catalog.add('tools', 'shell', shell);
  await rig.module.start();
  await rig.session();
  const fs = rig.connect('fs');
  fs.behaviour.run = () => Promise.resolve({ status: 'done', result: 'ok' });
  fs.behaviour.flags = () => ({ flags: [flag] });
  return { r: rig, fs };
}

async function agentCallsBash(r: ExecutionRig) {
  const turn = await r.turn({ session: SESSION, text: 'Run the tests.', limits: { ...OPEN_LIMITS, turn: { cost: 1, time: TURN_TIME } } });
  r.provider.script(calls([['fs__bash', { command: 'npm test > /tmp/t.txt' }]]), says('Done.'));
  const started = await r.module.agents.start({
    kind: 'hub/llm', fn: 'tools/shell', args: {}, turn: turn.id, session: SESSION, key: 'answer', actor: ALICE, caller: AGENT, priority: 'interactive', background: false, handlers: [],
  });
  return { ...started, turn: turn.id };
}

const lastApproval = (r: ExecutionRig): Approval => {
  const approval = r.bus.of('approval').at(-1)?.approval;
  if (approval === undefined) throw new Error('no approval');
  return approval;
};

const pause = (ms: number) => new Promise((resolve) => { setTimeout(resolve, ms); });

describe('waiting for approval (Phase 1 item 7b)', () => {
  it('pauses the turn\'s clock while a call waits 90 s for approval, and keeps the wait on the run and the turn', async () => {
    const { r } = await started();
    const { run, turn } = await agentCallsBash(r);
    await until(() => r.bus.of('approval').length > 0, 'the approval');
    // the card says how much time the turn has left, paused while it waits
    expect(lastApproval(r).timeLeft).toBe(TURN_TIME);
    // 90 s on the hub's clock, and longer than the turn's whole time in real time
    r.time.now += 90_000;
    await pause(TURN_TIME + 300);
    expect((await r.store.table('runs').get(run))?.status).toBe('waiting');
    await r.module.policies.answer(lastApproval(r).id, { by: ALICE, approve: true, remember: 'once' });
    expect(await r.module.runs.wait(run)).toEqual({ status: 'done', result: 'Done.' });
    const bashRun = (await r.store.table('runs').find({ where: { parent: run }, limit: 1 })).items[0];
    expect(bashRun?.waited).toBe(90_000);
    expect((await r.store.table('turns').get(turn))?.waited).toBe(90_000);
  });

  it('holds a system run\'s own deadline while its "run this command?" waits for the person, then moves it on by the wait (review 6)', async () => {
    const { r, fs } = await started();
    fs.behaviour.flags = () => ({ flags: [] });
    await r.store.table('policies').insert({
      id: PolicyId.parse('pol_bash'), description: 'Always allow fs/bash', priority: 0, createdBy: ALICE, createdAt: 0,
      subject: { actor: ALICE }, target: { fn: 'fs/bash' }, decision: { effect: 'allow' },
    });
    let answered: unknown;
    fs.behaviour.run = async (request) => {
      answered = await r.module.linkHandlers.handle(linkPayload({ run: request.run.id, handler: 'confirm', args: { command: 'npm test' } }, fsLink));
      return { status: 'done', result: 'ok' };
    };
    const { run } = await agentCallsBash(r);
    await until(() => r.bus.of('handler').some((e) => e.call.status === 'pending'), 'the question');
    const bash = fs.requests[0];
    if (bash === undefined) throw new Error('no bash request');
    // the system is told to hold the run's deadline while the person decides
    await until(() => fs.deadlines.length > 0, 'the hold');
    expect(fs.deadlines).toEqual([{ run: bash.run.id, at: null }]);
    r.time.now += 24 * 60_000;
    await pause(TURN_TIME + 200);
    const call = r.bus.of('handler').find((e) => e.call.status === 'pending')?.call;
    if (call === undefined) throw new Error('no question');
    await r.module.handlers.answer(call.id, true, ALICE);
    expect(await r.module.runs.wait(run)).toEqual({ status: 'done', result: 'Done.' });
    expect(answered).toEqual({ ok: true, value: true });
    // then set again, later by the 24 minutes it waited
    expect(fs.deadlines.at(-1)).toEqual({ run: bash.run.id, at: bash.deadline + 24 * 60_000 });
  });

  it('says a call stopped by a time limit was waiting for approval, and for how long, with the turn time limit', async () => {
    const { r, fs } = await started();
    fs.behaviour.flags = () => ({ flags: [] });
    // the person allowed bash with "Always" before, so the hub doesn't ask
    await r.store.table('policies').insert({
      id: PolicyId.parse('pol_bash'), description: 'Always allow fs/bash', priority: 0, createdBy: ALICE, createdAt: 0,
      subject: { actor: ALICE }, target: { fn: 'fs/bash' }, decision: { effect: 'allow' },
    });
    // the command isn't safe, so fs asks "run this command?" while it runs, and nobody answers
    let asked: unknown;
    fs.behaviour.run = (request) => { asked = r.module.linkHandlers.handle(linkPayload({ run: request.run.id, handler: 'confirm', args: { command: 'npm test' } }, fsLink)); return new Promise(() => undefined); };
    const { run } = await agentCallsBash(r);
    await until(() => r.bus.of('handler').some((e) => e.call.status === 'pending'), 'the question');
    expect(asked).toBeDefined();
    const bashRun = (await r.store.table('runs').find({ where: { parent: run }, limit: 1 })).items[0];
    if (bashRun === undefined) throw new Error('no bash run');
    r.time.now += 24 * 60_000;
    // the system's own deadline stops it while its question waits
    await r.module.runs.settle(bashRun.id, { status: 'failed', error: fnError('retry', 'The run passed its deadline.', 'timeout') });
    const settled = await r.store.table('runs').get(bashRun.id);
    expect(settled?.outcome).toMatchObject({ status: 'failed', error: { message: 'The run passed its deadline. It was stopped by the time limit while fs/bash waited for approval for 24m.' } });
    // the system's stop didn't say which limit: it carries the turn's time limit, so the chat offers to change it
    expect(settled?.outcome).toMatchObject({ error: { limit: { kind: 'turn-time', fn: 'fs/bash', where: { place: 'turn', run: bashRun.id } } } });
    expect(settled?.waited).toBe(24 * 60_000);
  });
});
