/**
 * Changing limits from where they show (`limit-changes.ts`), over an in-memory store with the turn, run, subagent and
 * notification services faked: who may change what, ceilings, carrying on, the refusals, and asking the admins for more.
 * The whole flow on a real hub is in `boot/limit-changes.test.ts`.
 */
import {
  ActorId, BudgetId, limitHit, mintId, QualifiedName, RunId, SystemName, SessionId, SUBAGENT_FN, SUBAGENT_KEY, TurnId, type Run, type Session, type SubagentResolvedLimits, type Turn,
} from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { memoryLog, testStore } from '../testing.ts';
import { AGENT_KIND } from '../execution/index.ts';
import { ALICE_INFO, OPEN_LIMITS } from '../execution/testing.ts';
import type { NotificationInput } from './index.ts';
import { LimitChanges } from './limit-changes.ts';
import { SubagentNotResumable } from './subagents.ts';

const ADA = ActorId.parse('act_ada');
const BO = ActorId.parse('act_bo');
const CY = ActorId.parse('act_cy');
const CHAT = SessionId.parse('ses_chat');
const SUB = SessionId.parse('ses_sub');
const TURN = TurnId.parse('trn_one');
const SUB_TURN = TurnId.parse('trn_sub');
const AGENT_RUN = RunId.parse('run_agent');
const CALL_RUN = RunId.parse('run_call');
const MEMBER = { id: ADA, role: 'member' as const };
const LIMITS: SubagentResolvedLimits = { maxSpend: 1, timeout: 60_000, depth: 1 };

async function rig(options: { notResumable?: boolean; agentStatus?: Run['status'] } = {}) {
  const store = await testStore();
  const session = (patch: Partial<Session>): Promise<Session> => store.table('sessions').insert({
    id: CHAT, title: 'Chat', owner: ADA, agent: 'tools/helper', participants: [{ actor: ADA, role: 'owner', notify: 'all', joinedAt: 0 }, { actor: BO, role: 'member', notify: 'all', joinedAt: 0 }, { actor: CY, role: 'viewer', notify: 'all', joinedAt: 0 }],
    systems: 'all', tools: [], context: [], status: 'idle', transcript: [], createdAt: 0, updatedAt: 0, archived: false, ...patch,
  });
  const turn = (patch: Partial<Turn>): Promise<Turn> => store.table('turns').insert({
    id: TURN, actor: ADA, user: { ...ALICE_INFO, id: ADA }, time: { now: 0, timeZone: 'UTC', local: '' }, status: 'failed', limits: OPEN_LIMITS, cost: 0, errors: 'feed-back', createdAt: 0, session: CHAT, ...patch,
  });
  const run = (patch: Partial<Run>): Promise<Run> => store.table('runs').insert({
    id: AGENT_RUN, fn: QualifiedName.parse('tools/helper'), fnVersion: 'v1', kind: AGENT_KIND, system: SystemName.parse('tools'), root: AGENT_RUN, turn: SUB_TURN, key: SUBAGENT_KEY, actor: ADA, caller: ADA, args: {},
    status: options.agentStatus ?? 'failed', allowed: { cancel: true, pause: false, background: false }, cost: 0, totalCost: 0, priority: 'interactive', background: false, attempt: 1,
    errors: [], stateChanges: [], createdAt: 0, session: SUB, ...patch,
  });
  const continued: string[] = [];
  const rearmed: string[] = [];
  const carried: Array<{ by: ActorId; maxSteps: number | undefined }> = [];
  const notified: NotificationInput[] = [];
  const changes = new LimitChanges({
    store, clock: () => 0, log: memoryLog().log,
    runs: { get: (id) => store.table('runs').get(id), rearmTurn: (id) => { rearmed.push(id); return Promise.resolve(1); } },
    turns: { continueTurn: (id, by) => { continued.push(`${id} ${by}`); return Promise.resolve({ turn: id, run: AGENT_RUN }); } },
    subagents: {
      carryOn: ({ by, limits }) => {
        if (options.notResumable === true) return Promise.reject(new SubagentNotResumable('It has nothing left to carry on.'));
        carried.push({ by, maxSteps: limits?.maxSteps });
        return Promise.resolve('started');
      },
    },
    notifications: { notify: (input) => { notified.push(input); return Promise.resolve({ ...input, id: mintId('notification'), read: false, pushed: false, createdAt: 0 }); } },
  });
  return { store, changes, session, turn, run, continued, rearmed, carried, notified };
}

/** A subagent's chat, its turn and its agent run, under a `hub/subagent` call. */
async function subagent(r: Awaited<ReturnType<typeof rig>>) {
  await r.session({});
  await r.session({ id: SUB, title: 'Sub', subagent: { run: CALL_RUN, turn: TURN, chat: CHAT, level: 1, depthLeft: 0, limits: LIMITS } });
  await r.turn({ id: SUB_TURN, session: SUB, limits: { ...OPEN_LIMITS, turn: { cost: 1, time: 60_000 } } });
  await r.run({ id: CALL_RUN, fn: SUBAGENT_FN, kind: 'native', system: SystemName.parse('hub'), key: 'k', session: CHAT, turn: TURN, createdAt: 0 });
  await r.run({ parent: CALL_RUN, createdAt: 1 });
}

describe('a turn limit', () => {
  it('is raised for the chat from now on, and the stopped turn carries on when asked', async () => {
    const r = await rig();
    await r.session({});
    await r.turn({});
    const out = await r.changes.change({ kind: 'turn-cost', value: 2, session: CHAT, for: 'always', carryOn: true }, MEMBER);
    expect(out).toEqual({ kind: 'turn-cost', value: 2, carriedOn: 'continued', message: 'The spend per turn is now $2.00 for this chat from now on. Carrying on.' });
    expect((await r.store.table('turns').get(TURN))?.limits).toMatchObject({ turn: { cost: 2 }, turnFrom: { cost: 'raised' } });
    expect((await r.store.table('sessions').get(CHAT))?.turnLimits).toEqual({ cost: 2 });
    expect(r.continued).toEqual([`${TURN} ${ADA}`]);
  });

  it('re-arms a running turn’s deadlines when its time changes, without carrying on', async () => {
    const r = await rig();
    await r.session({});
    await r.turn({ status: 'running' });
    const out = await r.changes.change({ for: 'once', kind: 'turn-time', value: 120_000.4, turn: TURN, carryOn: true }, MEMBER);
    expect(out.value).toBe(120_000);
    expect(out.carriedOn).toBeUndefined();
    expect(r.rearmed).toEqual([TURN]);
    expect(r.continued).toEqual([]);
  });

  it('is refused for a turn or chat that is not there, someone else’s chat, or a viewer', async () => {
    const r = await rig();
    await expect(r.changes.change({ for: 'once', kind: 'turn-cost', value: 1 }, MEMBER)).rejects.toMatchObject({ code: 'not-found' });
    await expect(r.changes.change({ for: 'once', kind: 'turn-cost', value: 1, turn: TURN }, MEMBER)).rejects.toMatchObject({ code: 'not-found', message: 'No such turn.' });
    await r.turn({});
    await expect(r.changes.change({ for: 'once', kind: 'turn-cost', value: 1, turn: TURN }, MEMBER)).rejects.toMatchObject({ code: 'not-found', message: 'No such chat.' });
    await r.session({});
    await expect(r.changes.change({ for: 'once', kind: 'turn-cost', value: 1, turn: TURN }, { id: BO, role: 'member' })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(r.changes.change({ for: 'once', kind: 'turn-cost', value: 1, turn: TURN }, { id: CY, role: 'member' })).rejects.toMatchObject({ code: 'forbidden', message: /to read/ });
    // an admin in the chat may
    await expect(r.changes.change({ for: 'once', kind: 'turn-cost', value: 1, turn: TURN }, { id: BO, role: 'admin' })).resolves.toMatchObject({ value: 1 });
  });
});

describe('a limit changed elsewhere', () => {
  it('carries on when that is its action, and is refused otherwise', async () => {
    const r = await rig();
    await r.session({});
    await r.turn({});
    expect(await r.changes.change({ for: 'once', kind: 'tool-failures', value: 3, turn: TURN, carryOn: true }, MEMBER)).toEqual({ kind: 'tool-failures', value: 3, carriedOn: 'continued', message: 'Carrying on.' });
    expect(r.continued).toEqual([`${TURN} ${ADA}`]);
    await expect(r.changes.change({ for: 'once', kind: 'tool-failures', value: 3, carryOn: true }, MEMBER)).rejects.toMatchObject({ code: 'not-found' });
    await expect(r.changes.change({ for: 'once', kind: 'budget', value: 3, turn: TURN }, MEMBER)).rejects.toMatchObject({ code: 'forbidden', message: 'The budget is changed by an admin, not here.' });
    await expect(r.changes.change({ for: 'once', kind: 'context-window', value: 3, turn: TURN }, MEMBER)).rejects.toMatchObject({ message: 'The context window is changed elsewhere, not here.' });
  });
});

describe('a subagent limit', () => {
  it('raises a stopped subagent’s steps through its call, and carries it on', async () => {
    const r = await rig();
    await subagent(r);
    const out = await r.changes.change({ for: 'once', kind: 'subagent-steps', value: 40, run: CALL_RUN, carryOn: true }, MEMBER);
    expect(out).toMatchObject({ kind: 'subagent-steps', value: 40, carriedOn: 'resumed', message: 'The subagent steps is now 40 steps. The subagent is carrying on.' });
    const sub = await r.store.table('sessions').get(SUB);
    expect(sub?.subagent).toMatchObject({ maxSteps: 40, limits: { maxSteps: 40, from: { steps: 'raised' } } });
    expect(r.carried).toEqual([{ by: ADA, maxSteps: 40 }]);
  });

  it('sets a working subagent’s time on its turn too, re-arming it', async () => {
    const r = await rig({ agentStatus: 'running' });
    await subagent(r);
    await r.changes.change({ for: 'once', kind: 'subagent-time', value: 90_000, run: AGENT_RUN, carryOn: true }, MEMBER);
    expect((await r.store.table('turns').get(SUB_TURN))?.limits.turn.time).toBe(90_000);
    expect(r.rearmed).toEqual([SUB_TURN]);
    expect(r.carried).toEqual([]);
    await r.changes.change({ for: 'once', kind: 'subagent-tokens', value: 5000, run: AGENT_RUN }, MEMBER);
    await r.changes.change({ for: 'once', kind: 'subagent-calls', value: 9, run: AGENT_RUN }, MEMBER);
    await r.changes.change({ for: 'once', kind: 'subagent-cost', value: 3, run: AGENT_RUN }, MEMBER);
    expect((await r.store.table('sessions').get(SUB))?.subagent?.limits).toMatchObject({ timeout: 90_000, maxTokens: 5000, maxCalls: 9, maxSpend: 3 });
  });

  it('is refused when it is not there, not the person’s, or has nothing to carry on', async () => {
    const r = await rig({ notResumable: true });
    await expect(r.changes.change({ for: 'once', kind: 'subagent-steps', value: 4 }, MEMBER)).rejects.toMatchObject({ code: 'not-found', message: 'No such subagent.' });
    await expect(r.changes.change({ for: 'once', kind: 'subagent-steps', value: 4, run: AGENT_RUN }, MEMBER)).rejects.toMatchObject({ code: 'not-found' });
    await subagent(r);
    await expect(r.changes.change({ for: 'once', kind: 'subagent-steps', value: 4, run: AGENT_RUN }, { id: BO, role: 'member' })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(r.changes.change({ for: 'once', kind: 'subagent-steps', value: 4, run: AGENT_RUN, carryOn: true }, MEMBER)).rejects.toMatchObject({ code: 'not-found', message: 'It has nothing left to carry on.' });
    await r.store.table('turns').remove(SUB_TURN);
    await expect(r.changes.change({ for: 'once', kind: 'subagent-steps', value: 4, run: AGENT_RUN }, MEMBER)).rejects.toMatchObject({ code: 'not-found' });
  });
});

describe('asking for more room', () => {
  it('tells every active admin, linking to what the limit was hit on', async () => {
    const r = await rig();
    for (const [id, role, disabled] of [[ADA, 'admin', false], [BO, 'admin', true], [CY, 'member', false]] as const) {
      await r.store.table('actors').insert({ id, kind: 'user', name: id, about: '', email: `${id}@example.com`, role, createdAt: 1, disabled });
    }
    const asker = { id: CY, name: 'Cy' };
    expect(await r.changes.request(limitHit('budget', 5, { where: { place: 'admin-limits', budget: BudgetId.parse('bgt_team') } }), 'for the report', asker)).toBe(1);
    expect(r.notified).toEqual([{ user: ADA, reason: 'spend-limit', title: 'More room asked: budget ($5.00)', body: 'Cy asks for more room on the budget ($5.00): for the report', link: { budget: 'bgt_team' } }]);
    await r.changes.request(limitHit('turn-tokens', 0, { where: { place: 'admin-limits', run: AGENT_RUN } }), '', asker);
    await r.changes.request(limitHit('turn-tokens', 0, { where: { place: 'admin-limits', session: CHAT } }), undefined, asker);
    await r.changes.request(limitHit('subagent-depth', 2), undefined, asker);
    expect(r.notified.slice(1).map((n) => [n.body, n.link])).toEqual([
      ['Cy asks for more room on the tokens per turn.', { run: AGENT_RUN }],
      ['Cy asks for more room on the tokens per turn.', { session: CHAT }],
      ['Cy asks for more room on the subagent nesting (2 levels).', { budget: 'limits' }],
    ]);
  });
});
