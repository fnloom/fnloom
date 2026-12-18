import { afterEach, describe, expect, it } from 'vitest';
import { ActorId, mintId, PolicyId, QualifiedName, SystemName, type ChatMessage, type Json, type Policy, type Run } from '@fnloom/core';
import { fn, g } from '@fnloom/sdk';
import { memoryLog, testStore } from '../testing.ts';
import { TestCatalog } from '../execution/testing.ts';
import type { SqliteStore } from './sqlite.ts';
import { FN_NAME_MIGRATION_STEPS, FN_RENAMES, migrateFnNames } from './migrate-fn-names.ts';
import { FN_RENAME_STEPS } from './fn-renames.ts';

const ADMIN = ActorId.parse('act_admin');
const q = (name: string) => QualifiedName.parse(name);

let store: SqliteStore | undefined;
afterEach(async () => { await store?.close(); store = undefined; });

describe('the store migration\'s renames (slice B)', () => {
  it('fills the migration\'s extension points with the prefix rule\'s renames and a step per table', () => {
    expect(FN_RENAMES.get(q('hub/load_fns'))).toBe('hub/fns_load');
    expect(FN_RENAMES.get(q('hub/load_context'))).toBe('hub/ctx_load');
    expect(FN_RENAMES.get(q('hub/fns_search'))).toBeUndefined();
    for (const step of FN_RENAME_STEPS) expect(FN_NAME_MIGRATION_STEPS).toContain(step);
  });

  it('renames old fn names in sessions, policies, rows keyed by a fn and the hub\'s item switches, once', async () => {
    store = await testStore();
    const s = store;
    const policy: Policy = {
      id: PolicyId.parse('pol_1'), description: 'Always save fns.', subject: { everyone: true }, target: { fn: 'hub/save_fn' }, decision: { effect: 'allow' },
      priority: 0, createdBy: ADMIN, createdAt: 0,
    };
    const glob: Policy = { ...policy, id: PolicyId.parse('pol_2'), target: { fn: 'hub/*' } };
    await s.table('policies').put(policy);
    await s.table('policies').put(glob);
    await s.table('fnUses').put({ fn: q('hub/load_context'), uses: q('hub/fn_get') });
    await s.table('itemSwitches').put({ system: SystemName.parse('hub'), section: 'fns', name: 'context_crawl', by: ADMIN, at: 0 });
    await s.table('itemSwitches').put({ system: SystemName.parse('fs'), section: 'fns', name: 'context_crawl', by: ADMIN, at: 0 });
    const { log } = memoryLog();

    const report = await migrateFnNames(s, log);
    expect(report).toMatchObject({ 'renames.policies': 1, 'renames.fnUses': 1, 'renames.itemSwitches': 1 });
    expect((await s.table('policies').get(policy.id))?.target).toEqual({ fn: 'hub/fns_save' });
    // a glob is a pattern, not a name: left as it is
    expect((await s.table('policies').get(glob.id))?.target).toEqual({ fn: 'hub/*' });
    // keyed by the fn: moved to its new key
    expect(await s.table('fnUses').get({ fn: q('hub/ctx_load'), uses: q('hub/fns_get') })).toEqual({ fn: 'hub/ctx_load', uses: 'hub/fns_get' });
    expect(await s.table('fnUses').get({ fn: q('hub/load_context'), uses: q('hub/fn_get') })).toBeUndefined();
    // only the hub's switch holds a hub fn's local name
    expect(await s.table('itemSwitches').get({ system: SystemName.parse('hub'), section: 'fns', name: 'ctx_crawl' })).toBeDefined();
    expect(await s.table('itemSwitches').get({ system: SystemName.parse('hub'), section: 'fns', name: 'context_crawl' })).toBeUndefined();
    expect(await s.table('itemSwitches').get({ system: SystemName.parse('fs'), section: 'fns', name: 'context_crawl' })).toBeDefined();

    // idempotent: a migrated store is left as it is
    const again = await migrateFnNames(s, log);
    expect(Object.values(again).every((n) => n === 0)).toBe(true);
  });
  it('moves a store from before the plan fns lost their ctx_: plans, their research, cards, policies and item switches', async () => {
    store = await testStore();
    const s = store;
    const turn = mintId('turn');
    const run = (id: string, fn: string, args: Json, parent?: string): Run => ({
      id: mintId('run', () => id), fn: q(fn), fnVersion: '1', kind: 'native', system: SystemName.parse('hub'), root: mintId('run', () => parent ?? id), ...(parent === undefined ? {} : { parent: mintId('run', () => parent) }),
      turn, key: id, actor: ADMIN, caller: ADMIN, args, status: 'done', outcome: { status: 'done', result: {} }, allowed: { cancel: true, pause: false, background: true },
      cost: 0, totalCost: 0, priority: 'normal', background: false, attempt: 1, errors: [], stateChanges: [], createdAt: 1,
    });
    const plan = run('plan', 'hub/ctx_plan', { description: 'A trip' });
    const research = run('research', 'hub/ctx_plan_research', { run: plan.id, sources: { context: 'all' }, systems: 'all', target: 'me' }, 'plan');
    await s.table('runs').put(plan);
    await s.table('runs').put(research);
    const message: ChatMessage = {
      id: mintId('message'), session: mintId('session'), turn, author: ADMIN, role: 'assistant', parts: [{ type: 'call', run: plan.id, fn: q('hub/ctx_plan') }], runs: [plan.id], status: 'done',
      replyAll: false, answerers: [], createdAt: 1,
    };
    await s.table('messages').put(message);
    const policy: Policy = {
      id: PolicyId.parse('pol_plan'), description: 'Always approve plans.', subject: { everyone: true }, target: { fn: 'hub/ctx_plan_approve' }, decision: { effect: 'allow' },
      priority: 0, createdBy: ADMIN, createdAt: 0,
    };
    await s.table('policies').put(policy);
    await s.table('itemSwitches').put({ system: SystemName.parse('hub'), section: 'fns', name: 'ctx_plan_knob', by: ADMIN, at: 0 });
    // a saved llm fn whose tools and deps name the old plan fns
    const saved = new TestCatalog().add('llm', 'trip_planner', fn({ description: 'Plans trips.', args: g.obj({}), returns: g.text() }));
    await s.table('fns').put({ ...saved, decl: { ...saved.decl, deps: [q('hub/ctx_plan')], payload: { instructions: 'Plan it.', fns: ['hub/ctx_plan', 'hub/ctx_plan_get', 'fs/read'] } } });
    const { log } = memoryLog();

    await migrateFnNames(s, log);
    // a plan is its run's result: found by the new name, its research too
    expect((await s.table('runs').get(plan.id))?.fn).toBe('hub/plan');
    expect((await s.table('runs').get(research.id))?.fn).toBe('hub/plan_research');
    // the chat's card is drawn by the fn's name
    expect((await s.table('messages').get(message.id))?.parts).toEqual([{ type: 'call', run: plan.id, fn: 'hub/plan' }]);
    expect((await s.table('policies').get(policy.id))?.target).toEqual({ fn: 'hub/plan_approve' });
    expect(await s.table('itemSwitches').get({ system: SystemName.parse('hub'), section: 'fns', name: 'plan_knob' })).toBeDefined();
    const llm = await s.table('fns').get(saved.name);
    expect(llm?.decl.deps).toEqual(['hub/plan']);
    expect(llm?.decl.payload).toEqual({ instructions: 'Plan it.', fns: ['hub/plan', 'hub/plan_get', 'fs/read'] });
    // the context group a research stages into is not a fn: left as it is
    expect((await s.table('runs').get(research.id))?.args).toMatchObject({ target: 'me' });
    const again = await migrateFnNames(s, log);
    expect(Object.values(again).every((n) => n === 0)).toBe(true);
  });
});
