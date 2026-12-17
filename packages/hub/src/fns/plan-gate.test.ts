/**
 * The plan agent's chat at the fn mode gate (`fns/gate.ts`): held to reads whatever its chat allowed, its own hub tools
 * (`PLAN_AGENT_TAG`) let through, a system's call on an instance the research didn't choose refused, and a source's
 * caps (calls, US dollars) refused once used up.
 */
import { InstanceName, noFnStats, PLAN_AGENT_TAG, PlanScope, QualifiedName, RunId, SystemName, type FnMode, type FnRecord, type Session } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { ALICE } from '../execution/testing.ts';
import { PLAN_TOOL_ALLOWED, SessionModeGate, type SourceUse } from './gate.ts';

/** A fn record of a system, with its tags. */
function fnRecord(name: string, tags: readonly string[] = []): FnRecord {
  const qualified = QualifiedName.parse(name);
  const [system = 'hub', local = name] = name.split('/');
  return {
    name: qualified, system: SystemName.parse(system), version: 'v1', origin: 'contract', available: true, paused: false, disabled: false, stats: noFnStats(), updatedAt: 0,
    decl: {
      name: local, description: local, kind: 'native', args: { name: 'obj', props: {} }, returns: { name: 'any' }, deps: [], handlers: {}, progress: { type: 'none' },
      operations: { cancel: true, pause: false, undo: false, background: false }, display: 'card', limits: {}, visibility: 'both', tags: [...tags],
    },
  };
}

/** The plan agent's chat: its fn mode is read, and its research's scope. */
function planChat(plan: Partial<PlanScope> = {}, fnMode: NonNullable<Session['fnMode']> = 'read'): Session {
  return {
    id: 'ses_plan', title: 'Research', owner: ALICE, agent: 'hub/plan_agent', participants: [], systems: 'all', tools: [], context: [], status: 'running', transcript: [],
    createdAt: 0, updatedAt: 0, archived: false, fnMode,
    plan: PlanScope.parse({ plan: 'run_plan', research: 'run_research', target: 'people/act_alice', sources: { context: 'all' }, ...plan }),
  };
}

const MODES: Record<string, FnMode> = { 'fs/read': 'read', 'fs/write': 'write', 'web/fetch': 'read', 'hub/plan_stage': 'write', 'hub/remember': 'write' };

/** The gate, its modes from `MODES`, the classifier never asked, and what the research's calls have used. */
function gate(used: SourceUse = () => Promise.resolve({ calls: 0, cost: 0 })): SessionModeGate {
  return new SessionModeGate(
    () => ({ modes: (names) => Promise.resolve(new Map(names.map((n) => [n, MODES[n] ?? 'write']))), registry: (names) => Promise.resolve(new Map(names.map((n) => [n, []]))) }),
    () => ({ classify: () => Promise.reject(new Error('the classifier is never asked in a plan research')) }),
    used,
  );
}

const check = (on: SessionModeGate, session: Session, fn: FnRecord, instance?: string) => on.check({ session, fn, args: {}, run: RunId.parse('run_call'), flags: [], ...(instance === undefined ? {} : { instance: InstanceName.parse(instance) }) });

describe('the plan agent\'s chat at the gate', () => {
  it('refuses a write fn, even when its chat was set to Full access', async () => {
    const verdict = await check(gate(), planChat({}, 'full'), fnRecord('fs/write'));
    expect(verdict).toEqual({ effect: 'refuse', reason: 'Plan research may only read, and fs/write writes. Read with read fns; stage what you find with hub/plan_stage.' });
    expect(await check(gate(), planChat(), fnRecord('hub/remember'))).toMatchObject({ effect: 'refuse' });
    expect(await check(gate(), planChat(), fnRecord('fs/read'))).toMatchObject({ effect: 'pass' });
  });

  it('lets its own tools through the read ceiling without asking, and only them', async () => {
    expect(await check(gate(), planChat(), fnRecord('hub/plan_stage', [PLAN_AGENT_TAG]))).toEqual({ effect: 'allow', reason: PLAN_TOOL_ALLOWED });
    // the same tool in a chat that isn't a research is held to the chat's own mode
    const { plan: _plan, ...plain } = planChat();
    expect(await check(gate(), plain, fnRecord('hub/plan_stage', [PLAN_AGENT_TAG]))).toMatchObject({ effect: 'refuse' });
  });

  it('refuses a system\'s call on an instance the research didn\'t choose', async () => {
    const session = planChat({ instances: { [SystemName.parse('fs')]: [InstanceName.parse('laptop')] } });
    expect(await check(gate(), session, fnRecord('fs/read'), 'laptop')).toMatchObject({ effect: 'pass' });
    expect(await check(gate(), session, fnRecord('fs/read'), 'nas')).toEqual({ effect: 'refuse', reason: 'This research reads fs only on laptop, not on nas.' });
  });

  it('refuses a source past its caps: a system\'s calls, one instance\'s dollars', async () => {
    const asked: unknown[] = [];
    const used: SourceUse = (input) => { asked.push(input); return Promise.resolve(input.system === 'web' ? { calls: 40, cost: 0 } : { calls: 2, cost: 0.6 }); };
    const session = planChat({ perSource: { web: { calls: 40 }, 'fs/laptop': { cost: 0.5 } } });
    expect(await check(gate(used), session, fnRecord('web/fetch'))).toEqual({ effect: 'refuse', reason: 'web\'s 40-call cap for this research is used up; stage what you have.' });
    expect(await check(gate(used), session, fnRecord('fs/read'), 'laptop')).toEqual({ effect: 'refuse', reason: 'fs/laptop\'s $0.50 cap for this research is used up; stage what you have.' });
    // another instance has no cap of its own
    expect(await check(gate(used), session, fnRecord('fs/read'), 'nas')).toMatchObject({ effect: 'pass' });
    expect(asked).toEqual([
      { session: 'ses_plan', system: 'web', except: 'run_call' },
      { session: 'ses_plan', system: 'fs', instance: 'laptop', except: 'run_call' },
    ]);
  });
});
