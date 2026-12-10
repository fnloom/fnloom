/**
 * Phase 1 items 5 and 11: a chat's Full access and Auto modes, through the run service with the real mode gate. Full
 * access lets a call go ahead without a card (its sensitive files and its own "run this command?" included), while an
 * admin's policy that asks still asks; Auto mode's model answers a call's "go ahead?" too; a ceiling mode says on the
 * card that it approves nothing; and a subagent follows the mode of the chat it was started from, judged with that
 * chat's messages.
 */
import { agent, fn, g, handler, system } from '@fnloom/sdk';
import { ActorId, LinkSession, PolicyId, QualifiedName, RunId, SessionId, TurnId, type Approval, type SensitivityFlag } from '@fnloom/core';
import { afterEach, describe, expect, it } from 'vitest';
import { SessionModeGate } from '../fns/gate.ts';
import type { ClassifyInput } from '../fns/index.ts';
import { linkPayload } from '../testing.ts';
import { AGENT, ALICE, calls, executionRig, says, SESSION, until, type ExecutionRig, type TestSystem } from './testing.ts';

const confirm = handler({ description: 'Run this command?', args: g.obj({ command: g.text() }), returns: g.bool(), required: false });
const bash = fn({ description: 'Run a command.', args: g.obj({ command: g.text() }), returns: g.text(), handlers: { confirm }, flags: true });
const files = system('fs', { description: 'Files.' }).with({ fns: { bash } });
const shell = agent({ description: 'Runs commands.', args: g.obj({}), returns: g.text(), instructions: 'Run what you are asked to.', tools: [files.fns.bash] });
const fsLink = LinkSession.parse({ system: 'fs', instance: 'main', boot: 'test-1' });
const SUBAGENT_CHAT = SessionId.parse('ses_subagent');

const flag = (over: Partial<SensitivityFlag> = {}): SensitivityFlag => ({
  path: '/tmp/t.txt', kind: 'unknown-path', rule: 'outside-path', access: 'write', action: 'ask', why: 'It is outside the folders.', certain: false, ...over,
});

let rig: ExecutionRig;
afterEach(async () => { await rig.module.stop(); });

/** The rig with the real gate (every fn writes), a classifier that allows and records what it read, and fs connected. */
async function started(): Promise<{ r: ExecutionRig; fs: TestSystem; seen: ClassifyInput[]; answers: unknown[] }> {
  rig = await executionRig();
  rig.catalog.add('fs', 'bash', bash);
  rig.catalog.add('tools', 'shell', shell);
  await rig.module.start();
  await rig.session();
  const seen: ClassifyInput[] = [];
  rig.module.runs.gateWith(new SessionModeGate(
    () => ({ modes: (names) => Promise.resolve(new Map(names.map((name) => [name, 'write' as const]))), registry: () => Promise.resolve(new Map()) }),
    () => ({ classify: (input) => { seen.push(input); return Promise.resolve({ allow: true, reason: 'You asked for it.' }); } }),
  ));
  const fs = rig.connect('fs');
  const answers: unknown[] = [];
  const r = rig;
  // the command isn't on fs's safe list, so it asks "run this command?" while it runs, as fs's bash does
  fs.behaviour.run = async (request) => {
    answers.push(await r.module.linkHandlers.handle(linkPayload({ run: request.run.id, handler: 'confirm', args: { command: 'npm test > /tmp/t.txt' } }, fsLink)));
    return { status: 'done', result: 'ok' };
  };
  fs.behaviour.flags = () => ({ flags: [flag()] });
  return { r: rig, fs, seen, answers };
}

/** Start the shell agent in a chat on a turn whose model calls bash once, then answers. */
async function agentCallsBash(r: ExecutionRig, session: SessionId = SESSION, text = 'Run the tests.') {
  const turn = await r.turn({ session, text });
  r.provider.script(calls([['fs__bash', { command: 'npm test > /tmp/t.txt' }]]), says('Done.'));
  return r.module.agents.start({
    kind: 'hub/llm', fn: 'tools/shell', args: {}, turn: turn.id, session, key: `answer-${text}`, actor: ALICE, caller: AGENT, priority: 'interactive', background: false, handlers: [],
  });
}

const lastApproval = (r: ExecutionRig): Approval => {
  const approval = r.bus.of('approval').at(-1)?.approval;
  if (approval === undefined) throw new Error('no approval');
  return approval;
};

describe('Full access (Phase 1 item 5)', () => {
  it('lets a call that touches sensitive files go ahead with no card, and answers its own "run this command?"', async () => {
    const { r, fs, seen, answers } = await started();
    await r.store.table('sessions').update(SESSION, { fnMode: 'full' });
    const { run } = await agentCallsBash(r);
    expect(await r.module.runs.wait(run)).toEqual({ status: 'done', result: 'Done.' });
    expect(r.bus.of('approval')).toHaveLength(0);
    expect(fs.requests).toHaveLength(1);
    expect(answers).toEqual([{ ok: true, value: true }]);
    // the question is recorded as answered, never shown as waiting, and no model was asked
    expect(r.bus.of('handler').map((e) => e.call.status)).toEqual(['answered']);
    expect(seen).toHaveLength(0);
  });

  it('still asks where an admin\'s policy says to ask', async () => {
    const { r } = await started();
    await r.store.table('sessions').update(SESSION, { fnMode: 'full' });
    await r.store.table('policies').insert({
      id: PolicyId.parse('pol_ask_bash'), description: 'ask about bash', priority: 10, createdBy: ALICE, createdAt: 0,
      subject: { everyone: true }, target: { fn: 'fs/bash' }, decision: { effect: 'ask', approver: { by: 'turn-user' } },
    });
    await agentCallsBash(r);
    await until(() => r.bus.of('approval').length > 0, 'the approval');
  });
});

describe('Auto and the ceiling modes on the card (Phase 1 item 5)', () => {
  it('in Auto, a call that touches sensitive files asks, and the card says auto mode leaves those to the person', async () => {
    const { r, seen } = await started();
    await r.store.table('sessions').update(SESSION, { fnMode: 'auto' });
    await agentCallsBash(r);
    await until(() => r.bus.of('approval').length > 0, 'the approval');
    expect(seen).toHaveLength(0);
    expect(lastApproval(r).preview?.parts).toEqual([
      { type: 'flags', flags: [flag()] },
      { type: 'text', text: 'Auto mode doesn\'t decide calls that touch sensitive files: you do. With Full access they go ahead without asking.' },
    ]);
  });

  it('in Auto, a call the model allows runs without a card, and its "run this command?" is answered by that', async () => {
    const { r, fs, seen, answers } = await started();
    fs.behaviour.flags = () => ({ flags: [] });
    await r.store.table('sessions').update(SESSION, { fnMode: 'auto' });
    const { run } = await agentCallsBash(r);
    expect(await r.module.runs.wait(run)).toEqual({ status: 'done', result: 'Done.' });
    expect(seen.map((input) => input.fn.name)).toEqual(['fs/bash']);
    expect(r.bus.of('approval')).toHaveLength(0);
    expect(answers).toEqual([{ ok: true, value: true }]);
  });

  it('in Up to delete, the card says the mode is a limit, not an approval', async () => {
    const { r } = await started();
    await r.store.table('sessions').update(SESSION, { fnMode: 'delete' });
    await agentCallsBash(r);
    await until(() => r.bus.of('approval').length > 0, 'the approval');
    expect(lastApproval(r).preview?.parts.at(-1)).toEqual({ type: 'text', text: 'This chat is set to Up to delete: a limit on what the agent may run, not an approval. With Full access calls like this go ahead without asking.' });
  });
});

describe('"Run again" is the approval (Phase 1 item 4)', () => {
  /** The person runs bash themselves (`!fs/bash`, or a card's Run again of `rerunOf`). */
  async function personRuns(r: ExecutionRig, command: string, rerunOf?: RunId) {
    const turn = await r.turn({ session: SESSION });
    return r.module.runs.start({
      fn: 'fs/bash', args: { command }, turn: turn.id, session: SESSION, key: `invoke-${command}-${rerunOf ?? ''}`, actor: ALICE, caller: ALICE, priority: 'interactive', background: false, handlers: [],
      ...(rerunOf === undefined ? {} : { rerunOf }),
    });
  }

  it('runs an unchanged call the person approved again without a card, and asks with what changed otherwise', async () => {
    const { r, answers } = await started();
    const first = await personRuns(r, 'npm test > /tmp/t.txt');
    await until(() => r.bus.of('approval').length > 0, 'the first approval');
    await r.module.policies.answer(lastApproval(r).id, { by: ALICE, approve: true, remember: 'once' });
    expect(await r.module.runs.wait(first.run)).toEqual({ status: 'done', result: 'ok' });

    const again = await personRuns(r, 'npm test > /tmp/t.txt', first.run);
    expect(await r.module.runs.wait(again.run)).toEqual({ status: 'done', result: 'ok' });
    expect(r.bus.of('approval').filter((e) => e.approval.status === 'pending')).toHaveLength(1);
    // its own "run this command?" was answered by pressing Run again too
    expect(answers.at(-1)).toEqual({ ok: true, value: true });

    await personRuns(r, 'npm test -- --watch > /tmp/t.txt', first.run);
    await until(() => r.bus.of('approval').filter((e) => e.approval.status === 'pending').length > 1, 'the changed rerun\'s approval');
    expect(lastApproval(r).preview?.parts.at(-1)).toEqual({ type: 'text', text: 'Run again: the same as the call you approved before, except that its args are different.' });
  });

  it('asks again when the earlier call was approved by someone else, was another fn or fn version, touched other files, or a policy asks', async () => {
    const { r, fs } = await started();
    const pending = () => r.bus.of('approval').filter((e) => e.approval.status === 'pending').length;
    const first = await personRuns(r, 'npm test > /tmp/t.txt');
    await until(() => pending() > 0, 'the first approval');
    const approval = lastApproval(r);
    await r.module.policies.answer(approval.id, { by: ALICE, approve: true, remember: 'once' });
    await r.module.runs.wait(first.run);
    const asksAgain = async (what: string, change: () => Promise<void>, undo: () => Promise<void>) => {
      const before = pending();
      await change();
      await personRuns(r, 'npm test > /tmp/t.txt', first.run);
      await until(() => pending() > before, what);
      await undo();
    };
    const row = await r.store.table('approvals').get(approval.id);
    if (row === undefined) throw new Error('no approval row');
    await asksAgain('another person\'s approval', () => r.store.table('approvals').update(approval.id, { decisions: row.decisions.map((d) => ({ ...d, by: ActorId.parse('act_bob') })) }).then(() => undefined), () => r.store.table('approvals').update(approval.id, { decisions: row.decisions }).then(() => undefined));
    await asksAgain('another fn', () => r.store.table('runs').update(first.run, { fn: QualifiedName.parse('fs/other') }).then(() => undefined), () => r.store.table('runs').update(first.run, { fn: QualifiedName.parse('fs/bash') }).then(() => undefined));
    const version = (await r.store.table('runs').get(first.run))?.fnVersion ?? '1';
    await asksAgain('another fn version', () => r.store.table('runs').update(first.run, { fnVersion: 'older' }).then(() => undefined), () => r.store.table('runs').update(first.run, { fnVersion: version }).then(() => undefined));
    await asksAgain('other files', () => { fs.behaviour.flags = () => ({ flags: [flag({ path: '/tmp/other.txt' })] }); return Promise.resolve(); }, () => { fs.behaviour.flags = () => ({ flags: [flag()] }); return Promise.resolve(); });
    await asksAgain('an admin\'s policy that asks', () => r.store.table('policies').insert({
      id: PolicyId.parse('pol_ask_rerun'), description: 'admins approve bash', priority: 10, createdBy: ALICE, createdAt: 0,
      subject: { everyone: true }, target: { fn: 'fs/bash' }, decision: { effect: 'ask', approver: { by: 'admins' } },
    }).then(() => undefined), () => Promise.resolve());
  });
});

describe('a subagent follows the chat it was started from (Phase 1 item 11)', () => {
  /** A subagent's own chat, started from the rig's chat, with no mode of its own. */
  async function subagentChat(r: ExecutionRig): Promise<void> {
    await r.store.table('sessions').insert({
      id: SUBAGENT_CHAT, title: 'Research the parser', owner: ALICE, agent: 'tools/shell', participants: [], systems: 'all', tools: [], context: [], status: 'running', transcript: [],
      createdAt: 0, updatedAt: 0, archived: false, subagentOf: RunId.parse('run_subagent'),
      subagent: { run: RunId.parse('run_subagent'), turn: TurnId.parse('trn_parent'), chat: SESSION, state: SESSION, level: 1, depthLeft: 0, maxSteps: 64, limits: { maxSpend: 1, timeout: 600_000, maxSteps: 64, depth: 0 } },
    });
  }

  it('in a Full access chat, a subagent\'s call that touches sensitive files gets no card', async () => {
    const { r, answers } = await started();
    await r.store.table('sessions').update(SESSION, { fnMode: 'full' });
    await subagentChat(r);
    const { run } = await agentCallsBash(r, SUBAGENT_CHAT, 'Find where the parser lives.');
    expect(await r.module.runs.wait(run)).toEqual({ status: 'done', result: 'Done.' });
    expect(r.bus.of('approval')).toHaveLength(0);
    expect(answers).toEqual([{ ok: true, value: true }]);
  });

  it('a subagent\'s call that does reach the person says which subagent asks, in the chat it came from', async () => {
    const { r } = await started();
    await r.store.table('sessions').update(SESSION, { fnMode: 'delete' });
    await subagentChat(r);
    await agentCallsBash(r, SUBAGENT_CHAT, 'Find where the parser lives.');
    await until(() => r.bus.of('approval').length > 0, 'the approval');
    expect(lastApproval(r).subagent).toEqual({ session: SUBAGENT_CHAT, title: 'Research the parser', run: 'run_subagent' });
    expect(r.bus.of('approval').at(-1)?.session).toBe(SESSION);
  });

  it('in an Auto chat, a subagent\'s call is judged with that chat\'s messages and what the subagent was asked', async () => {
    const { r, fs, seen } = await started();
    fs.behaviour.flags = () => ({ flags: [] });
    await r.store.table('sessions').update(SESSION, { fnMode: 'auto' });
    await subagentChat(r);
    const { run } = await agentCallsBash(r, SUBAGENT_CHAT, 'Find where the parser lives.');
    expect(await r.module.runs.wait(run)).toEqual({ status: 'done', result: 'Done.' });
    expect(r.bus.of('approval')).toHaveLength(0);
    expect(seen.map((input) => [input.session.id, input.session.fnMode, input.chat?.id])).toEqual([[SUBAGENT_CHAT, 'auto', SESSION]]);
  });
});
