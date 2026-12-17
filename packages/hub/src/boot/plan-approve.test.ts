/**
 * Approving a plan end to end: a hub started the real way (`startHub`, every real module, a SQLite file), a plan and a
 * research run in its store, context staged through `StagedContext` directly (no agent, no model: the uniqueness check
 * is a stand-in that finds nothing), then the person approving over the web API as their own run (`startRun` of
 * `hub/ctx_plan_approve`, the Staged tab's way). The items become active, a person's search within the plan finds them
 * with the plan's summary item, and undoing the run's turn stages them again.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { client } from '@ayepi/core';
import {
  ContextPlan, hubWebSpec, Json, mintId, personGroupId, PlanApproveResult, QualifiedName, SystemName, type ActorId, type HubWebSpec, type Run, type RunId,
} from '@fnloom/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SETUP_FILE } from '../api/auth.ts';
import { recordingPush, testSettings } from '../api/testing/rig.ts';
import { PLAN_FN } from '../questions/plans.ts';
import { StagedContext } from '../questions/staging.ts';
import { defaultPlanAgentDef } from '../questions/plan-agent-def.ts';
import { memoryLog } from '../testing.ts';
import type { RunningHub } from './index.ts';
import { hubModules } from './modules.ts';
import { startHub } from './start.ts';

const dir = mkdtempSync(join(tmpdir(), 'fnloom-plan-approve-'));
let running: RunningHub;
let headers: { authorization: string };
let me: ActorId;
const q = (name: string): QualifiedName => QualifiedName.parse(name);
const QUESTION = q('hub/plan.q-0000cccc');
const DOCS = 'https://example.com/docs/reports';

async function until(check: () => Promise<boolean> | boolean, what: string, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) { return; }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`timed out waiting for ${what}`);
}

const api = () => client<HubWebSpec>({ baseUrl: `${running.url}/api`, manifest: hubWebSpec, validate: hubWebSpec });

/** A finished run in the store. */
function runRow(fields: { readonly fn: string; readonly parent?: RunId; readonly args?: Json; readonly result?: Json }): Run {
  const id = mintId('run');
  return {
    id, fn: q(fields.fn), fnVersion: '1', kind: 'native', system: SystemName.parse(fields.fn.split('/')[0] ?? 'hub'), root: fields.parent ?? id, ...(fields.parent === undefined ? {} : { parent: fields.parent }),
    turn: mintId('turn'), key: id, actor: me, caller: me, args: fields.args ?? {}, status: 'done', outcome: { status: 'done', result: fields.result ?? {} },
    allowed: { cancel: true, pause: false, background: true }, cost: 0, totalCost: 0, priority: 'normal', background: false, attempt: 1, errors: [], stateChanges: [], createdAt: 1,
  };
}

beforeAll(async () => {
  const base = testSettings();
  running = await startHub({
    port: 0, log: memoryLog().log, pushSender: recordingPush(), signals: false,
    keyMaker: { secret: () => 'k'.repeat(48), vapid: () => ({ publicKey: 'pub', privateKey: 'priv' }) },
    settings: {
      ...base,
      hubEnv: { ...base.hubEnv, FNLOOM_DATA: dir, FNLOOM_DB_FILE: join(dir, 'hub.db'), FNLOOM_KEYS_FILE: join(dir, 'keys.json'), FNLOOM_FILES_DIR: join(dir, 'files'), FNLOOM_SYSTEMS_DIR: join(dir, 'systems') },
      logEnv: { ...base.logEnv, FNLOOM_LOG_FILES: false },
      authEnv: { ...base.authEnv, FNLOOM_ADMIN_EMAIL: undefined, FNLOOM_ADMIN_PASSWORD: undefined },
    },
    modules: hubModules({ llm: () => ({ providers: {}, models: [] }) }),
  });
  const tokens = await api().call('createAdmin', { email: 'ada@example.com', name: 'Ada', password: 'correct horse battery', setup: readFileSync(join(dir, SETUP_FILE), 'utf8') });
  headers = { authorization: `Bearer ${tokens.access}` };
  me = tokens.user.id;
}, 120_000);

afterAll(async () => {
  await running.stop();
  rmSync(dir, { recursive: true, force: true });
});

/** A plan with one research question, a research run under it with a web read, and two items staged from that read. */
async function stagedPlan(): Promise<{ readonly plan: RunId; readonly names: QualifiedName[] }> {
  const { store, clock, log, resources } = running.services;
  const plan = ContextPlan.parse({
    description: 'Move the weekly report into an app', limits: { openQuestions: 60, depth: 6, minutes: 10, cost: 2 }, stop: 'complete', cost: 0, time: 5, startedAt: 1, updatedAt: 2,
    roots: [QUESTION], counts: { questions: 1, answered: 0, open: 1, ruledOut: 0, decide: 1 }, revision: 0,
    questions: [{ name: QUESTION, question: 'How many rows can the API export?', askedBy: 'research', depth: 1, parents: [], options: [], planned: true, picked: [], status: 'pending_plan' }],
  });
  const planRun = { ...runRow({ fn: PLAN_FN, args: { description: plan.description }, result: Json.parse(plan) }) };
  await store.table('context').put({
    name: QUESTION, system: SystemName.parse('hub'), declaredBy: 'runtime', status: 'pending_plan', askedBy: 'research', mentions: { context: [], fns: [] }, stale: false, updatedAt: 1,
    decl: { name: 'plan.q-0000cccc', title: 'How many rows can the API export?', description: 'How many rows can the API export?', content: '', question: 'How many rows can the API export?', imports: [], fns: [], suggestFns: [], suggest: 'none', visible: 'both', tags: ['plan'] },
  });
  const research = runRow({ fn: 'hub/ctx_plan_research', args: { run: planRun.id, sources: { context: 'all' }, systems: 'all', target: personGroupId(me) } });
  const web = runRow({ fn: 'web/fetch', parent: research.id, args: { url: DOCS }, result: { text: 'At most 10,000 rows per export; larger ones are paged.' } });
  const tool = runRow({ fn: 'hub/plan_stage', parent: research.id });
  for (const run of [planRun, research, web, tool]) await store.table('runs').put(run);
  await store.table('fnFacts').put({ fn: q('web/fetch'), system: SystemName.parse('web'), kind: 'native', mode: 'read', reads: [], writes: [], uses: [], free: true, registry: [], updatedAt: 1 });
  const staging = new StagedContext({
    store, clock: () => clock(), log, owners: () => resources.owners, plans: () => resources.questions.plans,
    // no decision model here: nothing in context is like them
    uniqueness: () => ({ check: () => Promise.resolve(new Map()) }), def: () => Promise.resolve(defaultPlanAgentDef()),
  });
  // the plan agent's own chat would hold this scope (`Session.plan`)
  const scope = { plan: planRun.id, research: research.id, target: personGroupId(me) };
  const source = { type: 'url' as const, url: DOCS, title: 'Reports API', fetchedAt: 1, run: web.id };
  const staged = await staging.stage(scope, [
    { title: 'Export limit', question: 'How many rows can the reports API export at once?', when: 'When exporting reports.', text: 'The reports API exports at most 10,000 rows per request.', sources: [source], informs: [QUESTION] },
    { title: 'Paging exports', question: 'How are larger report exports done?', when: 'When an export is larger than one request.', text: 'Exports larger than 10,000 rows are paged.', sources: [source] },
  ], { actor: me, run: tool.id }, { signal: new AbortController().signal });
  expect(staged.refused).toEqual([]);
  return { plan: planRun.id, names: staged.staged.map((one) => one.name) };
}

/** The person's search within the plan, by name. */
async function searchPlan(plan: RunId): Promise<string[]> {
  return (await api().call('searchFns', { items: ['context'], plan }, { headers })).items.map((hit) => hit.name).sort();
}

describe('approving a plan on a running hub', () => {
  it('adds the staged items as the person\'s own run, finds them within the plan, and undoes the whole approval with its turn', async () => {
    const { plan, names } = await stagedPlan();
    expect(await searchPlan(plan)).toEqual([...names].sort());
    // the person's own call: no approval card, it just runs
    const started = await api().call('startRun', { fn: q('hub/ctx_plan_approve'), args: { run: plan, all: 'new' } }, { headers });
    await until(async () => (await api().call('run', { run: started.run }, { headers })).status === 'done', 'the approval to finish');
    const run = await api().call('run', { run: started.run }, { headers });
    const result = PlanApproveResult.parse(run.outcome?.status === 'done' ? run.outcome.result : null);
    expect(result.applied.map((one) => one.state)).toEqual(['added', 'added']);
    expect(result.answered).toEqual([QUESTION]);
    for (const name of names) expect((await running.services.store.table('context').get(name))?.status).toBe('active');
    expect(await searchPlan(plan)).toEqual([QUESTION, ...names, result.planItem].sort());
    const view = await api().call('contextPlan', { run: plan }, { headers });
    expect(view.plan.approved).toMatchObject({ by: me, item: result.planItem });
    expect(view.plan.staged.map((one) => one.state)).toEqual(['added', 'added']);

    const report = await api().call('undoTurn', { turn: started.turn }, { headers });
    expect(report.failed).toEqual([]);
    expect(report.undone.map((one) => one.fn)).toContain('hub/ctx_plan_approve');
    for (const name of names) expect((await running.services.store.table('context').get(name))?.status).toBe('staged');
    expect((await running.services.store.table('context').get(result.planItem))?.status).toBe('hidden');
    const after = await api().call('contextPlan', { run: plan }, { headers });
    expect(after.plan.approved).toBeUndefined();
    expect(after.plan.staged.map((one) => one.state)).toEqual(['staged', 'staged']);
    expect(after.plan.questions[0]?.status).toBe('pending_plan');
    expect(await searchPlan(plan)).toEqual([...names].sort());
  });
});
