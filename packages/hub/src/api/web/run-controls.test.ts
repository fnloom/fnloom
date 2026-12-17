/**
 * A run's own controls over the web API (`runControls`, `controlRun`): only the run's own person or an admin may stop,
 * pause or resume it. Someone else who can see the run (a chat shared with them) reads why not and is refused (403);
 * someone who can't see it gets 404. Stop goes to `cancelTree` (the run and what it started), and the controls say what
 * stopping would also stop, subagents counted apart. A verb the run doesn't allow now is refused with its reason.
 */
import { describe, expect, it } from 'vitest';
import { ActorId, FnKindName, mintId, QualifiedName, RunId, SessionId, SystemName, TurnId, type Run, type Session, type Tokens } from '@fnloom/core';
import { ScryptHasher } from '../hash.ts';
import { rig, severalPeople, testSettings, webRig } from '../testing/rig.ts';

const SHARED = SessionId.parse('ses_shared');

/** A run with only what the controls read. */
function run(fields: Partial<Run> & Pick<Run, 'id' | 'actor'>): Run {
  return {
    fn: QualifiedName.parse('fs/sync'), fnVersion: '1', kind: FnKindName.parse('native'), system: SystemName.parse('fs'), root: fields.id, turn: TurnId.parse('trn_1'), key: 'k',
    caller: fields.actor, args: {}, status: 'running', allowed: { cancel: true, pause: true, background: true }, cost: 0, totalCost: 0, priority: 'interactive',
    background: false, attempt: 1, errors: [], stateChanges: [], createdAt: 1, ...fields,
  };
}

async function people() {
  const runs = new Map<RunId, Run>();
  const calls: unknown[][] = [];
  const r = await rig({
    chat: { sessions: { get: (id, viewer) => Promise.resolve(id === SHARED ? partial<Session>({ id: SHARED, owner: viewer }) : undefined) } },
    execution: {
      runs: {
        get: (id) => Promise.resolve(runs.get(id)),
        activeUnder: (id) => Promise.resolve(id === RunId.parse('run_mine')
          ? [run({ id: RunId.parse('run_sub'), actor: ActorId.parse('act_x'), fn: QualifiedName.parse('hub/subagent') }), run({ id: RunId.parse('run_agent'), actor: ActorId.parse('act_x') }), run({ id: RunId.parse('run_read'), actor: ActorId.parse('act_x') })]
          : []),
        cancelTree: (id, by) => {
          calls.push(['cancelTree', id, by]);
          const found = runs.get(id);
          if (found !== undefined) { runs.set(id, { ...found, status: 'cancelled', stopped: { by, at: 5, action: 'cancel' } }); }
          return Promise.resolve({ accepted: true, children: 3 });
        },
        pause: (id, by, options) => { calls.push(['pause', id, by, options]); return Promise.resolve({ accepted: true }); },
        resume: (id, by) => { calls.push(['resume', id, by]); return Promise.resolve(); },
      },
    },
  }, testSettings(), { capabilities: severalPeople() });
  const web = await webRig(r);
  const adminTokens = await web.admin();
  const memberId = mintId('actor');
  await r.store.table('actors').insert({ id: memberId, kind: 'user', name: 'Mem', about: '', email: 'mem@example.com', role: 'member', createdAt: 1, disabled: false });
  await r.store.table('credentials').insert({ user: memberId, kind: 'password', secretHash: await new ScryptHasher(10).hash('member password'), createdAt: 1 });
  const member: Tokens = await web.client.call('signIn', { email: 'mem@example.com', password: 'member password' });
  return { web, runs, calls, admin: web.as(adminTokens), adminId: adminTokens.user.id, member: web.as(member), memberId };
}

/** A record with only the fields the code under test reads. */
function partial<T>(fields: Partial<T>): T {
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- only the given fields are read
  return fields as T;
}

describe('a run’s own controls', () => {
  it('let the run’s own person stop it with what it started, and say what that is first', async () => {
    const { web, runs, calls, member, memberId } = await people();
    const mine = RunId.parse('run_mine');
    runs.set(mine, run({ id: mine, actor: memberId }));
    expect(await web.client.call('runControls', { run: mine }, member)).toEqual({
      run: mine, status: 'running', may: true, cancel: true, pause: true, resume: false, children: { runs: 3, subagents: 1 },
    });
    const answer = await web.client.call('controlRun', { run: mine, action: 'cancel' }, member);
    expect(answer).toMatchObject({ accepted: true, stoppedChildren: 3, controls: { status: 'cancelled', cancel: false, pause: false, stopped: { by: memberId, action: 'cancel' } } });
    expect(calls).toEqual([['cancelTree', mine, memberId]]);
  });

  it('let an admin stop, pause and resume anyone’s run', async () => {
    const { web, runs, calls, admin, adminId, memberId } = await people();
    const theirs = RunId.parse('run_theirs');
    runs.set(theirs, run({ id: theirs, actor: memberId }));
    expect(await web.client.call('runControls', { run: theirs }, admin)).toMatchObject({ may: true, cancel: true, pause: true });
    expect(await web.client.call('controlRun', { run: theirs, action: 'pause' }, admin)).toMatchObject({ accepted: true, stoppedChildren: 0 });
    runs.set(theirs, run({ id: theirs, actor: memberId, status: 'paused' }));
    expect(await web.client.call('runControls', { run: theirs }, admin)).toMatchObject({ may: true, cancel: true, pause: false, resume: true });
    expect(await web.client.call('controlRun', { run: theirs, action: 'resume' }, admin)).toMatchObject({ accepted: true });
    expect(await web.client.call('controlRun', { run: theirs, action: 'cancel' }, admin)).toMatchObject({ accepted: true });
    expect(calls).toEqual([['pause', theirs, adminId, { person: true }], ['resume', theirs, adminId], ['cancelTree', theirs, adminId]]);
  });

  it('refuse someone else who can see the run (403), and hide it from someone who can’t (404)', async () => {
    const { web, runs, calls, member, adminId } = await people();
    const inShared = RunId.parse('run_shared');
    const hidden = RunId.parse('run_hidden');
    runs.set(inShared, run({ id: inShared, actor: adminId, session: SHARED }));
    runs.set(hidden, run({ id: hidden, actor: adminId }));
    expect(await web.client.call('runControls', { run: inShared }, member)).toEqual({
      run: inShared, status: 'running', may: false, cancel: false, pause: false, resume: false, children: { runs: 0, subagents: 0 },
      reason: 'Only the person who started it, or an admin, can stop or pause it.',
    });
    for (const action of ['cancel', 'pause', 'resume'] as const) {
      await expect(web.client.call('controlRun', { run: inShared, action }, member)).rejects.toMatchObject({ status: 403 });
    }
    await expect(web.client.call('runControls', { run: hidden }, member)).rejects.toMatchObject({ status: 404 });
    await expect(web.client.call('controlRun', { run: hidden, action: 'cancel' }, member)).rejects.toMatchObject({ status: 404 });
    expect(calls).toEqual([]);
  });

  it('refuse a verb the run doesn’t allow now, with the reason', async () => {
    const { web, runs, calls, member, memberId } = await people();
    const fixed = RunId.parse('run_fixed');
    runs.set(fixed, run({ id: fixed, actor: memberId, allowed: { cancel: false, pause: false, background: false } }));
    expect(await web.client.call('runControls', { run: fixed }, member)).toMatchObject({ may: true, cancel: false, pause: false, reason: "Its fn can't be stopped part way: it will finish on its own." });
    expect(await web.client.call('controlRun', { run: fixed, action: 'pause' }, member)).toMatchObject({ accepted: false, reason: "This run can't be paused now." });
    expect(await web.client.call('controlRun', { run: fixed, action: 'resume' }, member)).toMatchObject({ accepted: false, reason: "It isn't paused." });
    const done = RunId.parse('run_done');
    runs.set(done, run({ id: done, actor: memberId, status: 'done' }));
    expect(await web.client.call('runControls', { run: done }, member)).toMatchObject({ may: true, cancel: false, reason: 'It has already finished.' });
    expect(calls).toEqual([]);
  });
});
