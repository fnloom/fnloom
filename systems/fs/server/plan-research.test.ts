/**
 * A plan's research end to end: a hub started the real way (`startHub`, every real module, a SQLite file) with a
 * scripted model, and the fs system paired over a real WebSocket link with a fixture folder. An admin's plan agent
 * settings are laid over `hub/plan_agent` (a new version, and back with Reset). `hub/ctx_plan_research` waits on its
 * card; edits that change a locked arg or name a group the person can't add to are refused, and one narrowing it to
 * one fs instance, picking the model, with more minutes than the admin allows is taken (a model the hub doesn't offer is refused) (checked again, the minutes lowered). The scripted
 * plan agent then loads fs's fns, tries a write (refused: research only reads), reads the fixture file, reads again past
 * fs's one-call cap (refused), reaches for a fn outside its scope (refused), and stages what it read citing the file,
 * its lines and the read's run; the item waits as staged, with the plan's research recorded.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDefaultResourceRegistry } from '@aeye/resources/default';
import {
  ActorId, ContextPlan, Json, mintId, PLAN_AGENT_FN, PlanAgentDef, PlanResearchResult, QualifiedName, SystemName, personGroupId, type Approval, type Run, type RunId,
} from '@fnloom/core';
import {
  calls, hubModules, memoryLog, recordingPush, SCRIPTED_AS, ScriptedProvider, says, startHub, startPersonRun, testSettings, TEST_MODEL, type RunningHub,
} from '@fnloom/hub/boot/testing';
import { LinkHost, serve, type RunningSystem } from '@fnloom/sdk/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fs } from '../shared/index.ts';
import { AeyeDocuments } from './documents.ts';
import { fsEnv } from './env.ts';
import { createFsImpl } from './impl.ts';
import { DiskSnapshots, fsMigrations } from './snapshots.ts';
import { FakeChanges, FakeGit, FakeOpener, FakeRestarter, FakeShell, NO_IGNORES } from './testing.ts';

/** The uniqueness check's words to the model (an LLM check), so its calls are answered apart from the agent's. */
const CHECK_WORDS = 'You check new items of knowledge an AI agent found while researching';

/**
 * A reply for the agent that answers the uniqueness check instead when its call comes first (`no matches`): queued twice,
 * whichever call comes takes one, so the script holds whether or not the check finds candidates to ask about.
 */
function orCheck(reply: ReturnType<typeof says>): () => ReturnType<typeof says> {
  return () => (JSON.stringify(provider.requests.at(-1)?.messages ?? []).includes(CHECK_WORDS) ? says('{"items":[]}') : reply);
}

const dir = mkdtempSync(join(tmpdir(), 'fnloom-plan-research-'));
const work = join(dir, 'machine', 'work').replaceAll('\\', '/');
const ADA = ActorId.parse(mintId('actor'));
const FS = SystemName.parse('fs');
const QUESTION = QualifiedName.parse('hub/plan.q-1a2b3c4d');
const provider = new ScriptedProvider();
let running: RunningHub;
let system: RunningSystem<'fs'> | undefined;

/** Wait until `check` holds. */
async function until(check: () => Promise<boolean> | boolean, what: string, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** A matcher, typed as the value it stands for is not. */
const containing = (text: string): unknown => expect.stringContaining(text);

beforeAll(async () => {
  mkdirSync(join(work, 'docs'), { recursive: true });
  writeFileSync(join(work, 'docs', 'launch.md'), '# Launch\n\nThe launch is on Thursday the 14th, in room B.\n');
  const base = testSettings();
  running = await startHub({
    port: 0, log: memoryLog().log, pushSender: recordingPush(), signals: false,
    keyMaker: { secret: () => 'k'.repeat(48), vapid: () => ({ publicKey: 'pub', privateKey: 'priv' }) },
    settings: {
      ...base,
      hubEnv: { ...base.hubEnv, FNLOOM_DATA: dir, FNLOOM_DB_FILE: join(dir, 'hub.db'), FNLOOM_KEYS_FILE: join(dir, 'keys.json'), FNLOOM_FILES_DIR: join(dir, 'files'), FNLOOM_SYSTEMS_DIR: join(dir, 'systems') },
      logEnv: { ...base.logEnv, FNLOOM_LOG_FILES: false },
    },
    modules: hubModules({ llm: () => ({ providers: { [SCRIPTED_AS]: provider }, models: [TEST_MODEL] }) }),
  });
  const { store, models } = running.services;
  await store.table('actors').insert({ id: ADA, kind: 'user', name: 'Ada', about: '', email: 'ada@example.com', role: 'admin', createdAt: 1, disabled: false });
  await models.roles.set({ role: 'chat', model: { model: TEST_MODEL.id } }, ADA);
  await models.roles.set({ role: 'plan', model: { model: TEST_MODEL.id } }, ADA);
  const { token } = await running.services.link.pairing.createToken({ name: FS, expiresIn: 60_000, by: ADA });
  const server = createFsImpl({
    settings: { ...fsEnv.parse(), FS_COMMAND_TIMEOUT: 1_000 }, shell: new FakeShell(() => ({ exitCode: 0, stdout: '', stderr: '', ended: 'exit' })), git: new FakeGit(new Map()), opener: new FakeOpener(),
    snapshots: new DiskSnapshots(join(dir, 'fs-state', 'snapshots')), documents: new AeyeDocuments(createDefaultResourceRegistry()), restarter: new FakeRestarter(),
    watch: () => () => undefined, changes: new FakeChanges(), ignores: NO_IGNORES, now: () => Date.now(), baseEnv: process.env,
  });
  system = await serve(fs, server.impl, { hub: `${running.url.replace(/^http/, 'ws')}/link`, state: join(dir, 'fs-state'), version: '0.0.0', pairingToken: token, store: { migrations: fsMigrations } },
    new LinkHost({ process: { restart: () => new Promise<never>(() => undefined), exit: () => new Promise<never>(() => undefined) } }));
  await until(async () => (await store.table('instances').find({ where: { system: FS }, limit: 1 })).items.length > 0, 'fs to pair');
  await until(async () => 'version' in await running.services.link.config.set(FS, { roots: [{ path: work, name: 'work', writable: true, index: 'none' }] }, ADA), 'fs config');
  await until(async () => (await running.services.catalog.fn(QualifiedName.parse('fs/read')))?.available === true && running.services.link.connections.connection(FS) !== undefined, 'fs/read');
}, 120_000);

afterAll(async () => {
  await system?.stop();
  await running.stop();
  rmSync(dir, { recursive: true, force: true });
});

/** A finished plan (`hub/ctx_plan`'s run and its result) with one open question. */
async function planRun(): Promise<RunId> {
  const now = Date.now();
  const plan = ContextPlan.parse({
    description: 'Plan the product launch.', limits: { openQuestions: 60, depth: 6, minutes: 10, cost: 2 }, stop: 'complete', cost: 0, time: 1, startedAt: now, updatedAt: now,
    roots: [QUESTION], counts: { questions: 1, answered: 0, open: 1, ruledOut: 0, decide: 1 }, revision: 0,
    questions: [{ name: QUESTION, question: 'When and where is the launch?', askedBy: 'research', depth: 1, parents: [], options: [], planned: true, picked: [], status: 'pending_plan' }],
  });
  const id = mintId('run');
  const run: Run = {
    id, fn: QualifiedName.parse('hub/ctx_plan'), fnVersion: '1', kind: 'native', system: SystemName.parse('hub'), root: id, turn: mintId('turn'), key: id, actor: ADA, caller: ADA,
    args: { description: plan.description }, status: 'done', outcome: { status: 'done', result: Json.parse(plan) }, allowed: { cancel: true, pause: false, background: true },
    cost: 0, totalCost: 0, priority: 'normal', background: false, attempt: 1, errors: [], stateChanges: [], createdAt: now,
  };
  await running.services.store.table('runs').put(run);
  return id;
}

/** The pending card of a run. */
async function cardOf(run: RunId): Promise<Approval> {
  let found: Approval | undefined;
  await until(async () => {
    found = (await running.services.store.table('approvals').find({ where: { run, status: 'pending' }, limit: 1 })).items[0];
    return found !== undefined;
  }, 'the research card');
  if (found === undefined) throw new Error('no card');
  return found;
}

/** The runs of a fn, oldest first. */
async function runsOf(fn: string): Promise<Run[]> {
  return (await running.services.store.table('runs').find({ where: { fn: QualifiedName.parse(fn) }, order: [['createdAt', 'asc']], limit: 20 })).items;
}

describe('the plan agent\'s settings', () => {
  it('are laid over hub/plan_agent as a new version, and Reset puts the defaults back', async () => {
    const { catalog, store, resources } = running.services;
    const versions = async () => (await store.table('itemVersions').find({ where: { system: SystemName.parse('hub'), section: 'fns' }, limit: 500 })).items.filter((row) => row.name === 'plan_agent' || row.name === PLAN_AGENT_FN).length;
    const payload = async () => (await catalog.fn(QualifiedName.parse(PLAN_AGENT_FN)))?.decl.payload;
    const before = await versions();
    const view = await resources.questions.planAgent.set({ def: PlanAgentDef.parse({ instructions: 'Research the launch carefully.', maxIterations: 12, check: { by: 'llm' } }) }, ADA);
    expect(view).toMatchObject({ stored: true, def: { maxIterations: 12, check: { by: 'llm' } } });
    expect(await payload()).toMatchObject({ instructions: 'Research the launch carefully.', maxIterations: 12 });
    expect(await versions()).toBe(before + 1);
    await resources.questions.planAgent.set({ reset: true }, ADA);
    expect(await payload()).toMatchObject({ maxIterations: 40, instructions: containing('You are the plan agent') });
    expect(await versions()).toBe(before + 2);
    // the research below checks staged items with an LLM (the scripted model), within one fs call
    await resources.questions.planAgent.set({ def: PlanAgentDef.parse({ check: { by: 'llm' } }) }, ADA);
  });
});

describe('a plan\'s research on a running hub', () => {
  it('re-checks edited args on its card, holds the agent to reads, its instance and its caps, and stages a cited file', async () => {
    const { store, execution } = running.services;
    const plan = await planRun();
    const target = personGroupId(ADA);
    const args = { run: plan, sources: { context: 'all' }, systems: [{ system: 'fs' }], target, limits: { perSource: { fs: { calls: 1 } } } };
    const started = await startPersonRun(running.services, { id: ADA, kind: 'user', name: 'Ada', email: 'ada@example.com', role: 'admin' }, { fn: QualifiedName.parse('hub/ctx_plan_research'), args: Json.parse(args) });
    const card = await cardOf(started.run);
    // the card may be edited, all but the plan and its question (the app is served that with the card)
    expect((await running.services.catalog.fn(QualifiedName.parse('hub/ctx_plan_research')))?.decl.editable).toEqual({ lock: ['run', 'focus'] });
    expect(card.preview?.parts.map((part) => (part.type === 'text' ? part.text : '')).join('\n')).toContain('Reads with: fs');

    // an edit may not change the plan, nor stage where the person can't add
    await expect(execution.policies.answer(card.id, { by: ADA, approve: true, remember: 'once', args: Json.parse({ ...args, run: await planRun() }) })).rejects.toMatchObject({ status: 422 });
    await expect(execution.policies.answer(card.id, { by: ADA, approve: true, remember: 'once', args: Json.parse({ ...args, target: 'nowhere/at-all' }) })).rejects.toThrow();
    // nor pick a model the hub doesn't offer
    await expect(execution.policies.answer(card.id, { by: ADA, approve: true, remember: 'once', args: Json.parse({ ...args, model: 'no-such-model' }) })).rejects.toThrow(/no model or model category no-such-model/);
    expect((await store.table('approvals').get(card.id))?.status).toBe('pending');

    // the plan agent: load fs's fns, try a write, read the file, read again past the cap and reach outside its scope, stage
    provider.script(
      calls([['hub__fns_load', { fns: ['fs/read', 'fs/write'] }]]),
      calls([['fs__write', { path: 'work/docs/launch.md', text: 'overwritten' }]]),
      calls([['fs__read', { path: 'work/docs/launch.md' }]]),
      calls([['fs__read', { path: 'work/docs/launch.md', offset: 1 }]]),
      calls([['hub__fns_load', { fns: ['hub/remember'] }]]),
      async () => {
        const [read] = (await runsOf('fs/read')).filter((run) => run.status === 'done');
        return calls([['hub__plan_stage', {
          items: [{
            title: 'Launch day and room', question: 'When and where is the launch?', when: 'When planning the launch.', text: 'The launch is on Thursday the 14th, in room B.',
            sources: [{ type: 'file', system: 'fs', instance: 'main', path: 'work/docs/launch.md', lines: [3, 3], run: read?.id ?? 'run_none' }], informs: [QUESTION],
          }],
        }]]);
      },
      orCheck(says('Staged the launch day and room from the launch notes; nothing else is open.')),
      orCheck(says('Staged the launch day and room from the launch notes; nothing else is open.')),
    );
    // narrowed to fs's one instance, with more minutes than the ceiling: checked again, and taken
    const answered = await execution.policies.answer(card.id, {
      by: ADA, approve: true, remember: 'once', args: Json.parse({ ...args, model: TEST_MODEL.id, systems: [{ system: 'fs', instances: ['main'] }], limits: { minutes: 90, perSource: { fs: { calls: 1 } } } }),
    });
    expect(answered).toMatchObject({ status: 'approved', edited: { before: Json.parse(args) } });
    const card2 = answered.preview?.parts.map((part) => (part.type === 'text' ? part.text : '')).join('\n') ?? '';
    expect(card2).toContain('on main');
    expect(card2).toContain(`Model: ${TEST_MODEL.id}.`);

    await until(async () => (await store.table('runs').get(started.run))?.status === 'done', 'the research to finish', 60_000);
    const research = await store.table('runs').get(started.run);
    const result = PlanResearchResult.parse(research?.outcome?.status === 'done' ? research.outcome.result : null);
    expect(result).toMatchObject({ stop: 'done', staged: { new: 1, updates: 0, conflicts: 0, duplicate: 0 }, summary: containing('Staged the launch day') });
    expect(result.notes).toEqual([containing('the admin\'s ceiling for research is 60 minutes')]);

    // a write is never offered (research only reads: the gate's ceiling is tested on its own) and never ran; a read
    // past fs's cap is refused; a fn outside its scope never runs; the plan agent's own tools were offered
    expect((await runsOf('fs/write')).filter((run) => run.status === 'done')).toEqual([]);
    expect(readFileSync(join(work, 'docs', 'launch.md'), 'utf8')).toContain('Thursday the 14th');
    const offered = provider.requests.at(-1)?.tools?.map((tool) => tool.name) ?? [];
    expect(offered).toEqual(expect.arrayContaining(['hub__plan_read', 'hub__plan_stage', 'hub__plan_annotate', 'hub__plan_unstage', 'fs__read']));
    expect(offered).not.toContain('fs__write');
    const reads = await runsOf('fs/read');
    expect(reads.map((run) => run.status)).toEqual(['done', 'failed']);
    expect(reads[1]?.outcome).toMatchObject({ status: 'failed', error: { message: containing('1-call cap for this research is used up') } });
    expect(await runsOf('hub/remember')).toEqual([]);
    expect(offered).not.toContain('hub__remember');

    // the item waits as staged, citing the file, its lines and the read's run; the plan records the research
    const staged = (await store.table('context').find({ where: { status: 'staged' }, limit: 10 })).items;
    expect(staged).toHaveLength(1);
    expect(staged[0]).toMatchObject({ group: target, origin: { type: 'plan', plan, research: started.run, sources: [{ type: 'file', path: 'work/docs/launch.md', lines: [3, 3], run: reads[0]?.id }] } });
    const { plan: after } = await running.services.resources.questions.plans.read(plan);
    expect(after.research).toEqual([expect.objectContaining({ run: started.run, status: 'done' })]);
    expect(after.staged).toEqual([expect.objectContaining({ class: 'new', informs: [QUESTION], state: 'staged' })]);
    // the agent ran in a chat of its own that only reads, holding its plan
    const agent = (await store.table('sessions').find({ where: { subagentOf: started.run }, limit: 1 })).items[0];
    expect(agent).toMatchObject({ agent: PLAN_AGENT_FN, fnMode: 'read', model: { model: TEST_MODEL.id }, plan: { plan, research: started.run, target, instances: { fs: ['main'] }, perSource: { fs: { calls: 1 } } } });
  }, 120_000);
});
