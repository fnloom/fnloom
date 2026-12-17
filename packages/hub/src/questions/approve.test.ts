/**
 * Approving a plan (`hub/ctx_plan_approve`, without the agent): staged items written through `StagedContext` become
 * context per the person's choice (add, keep old, use new, keep both, discard), wait for a manager where the group's
 * rules say so, are checked again when staged long ago, answer the research questions they inform, and are linked to
 * the plan and its summary item; a search within the plan finds what was added and relied on, never what was dropped;
 * undoing the run puts everything back.
 */
import {
  ContextPlan, DAY_MS, InstanceName, Json, mintId, personGroupId, QualifiedName, SystemName, WELL_KNOWN_GROUPS,
  type ActorId, type ContextGroupId, type ContextRecord, type FnSearchQuery, type PlanApproveArgs, type Run, type RunId, type StageItem,
} from '@fnloom/core';
import { afterEach, describe, expect, it } from 'vitest';
import { openScope } from '../access/index.ts';
import { contextIndexItems } from '../index/indexer.ts';
import { wordsFnSearch, wordsIndex } from '../index/testing.ts';
import { ALICE, BOB, resourcesRig } from '../resources/testing.ts';
import { lineDiff, PlanApproval, planSummaryName, sourceText, type Reread } from './approve.ts';
import { PLAN_FN } from './plans.ts';
import { defaultPlanAgentDef } from './plan-agent-def.ts';
import { RuleDecider } from './testing.ts';

const q = (name: string): QualifiedName => QualifiedName.parse(name);
const signal = (): AbortSignal => new AbortController().signal;
const QUESTION = q('hub/plan.q-0000aaaa');
const RESEARCH_QUESTION = q('hub/plan.q-0000bbbb');
const DOCS = 'https://example.com/docs/reports';
const PAGE = 'At most 10,000 rows per export.';
const stops: Array<() => Promise<void>> = [];
afterEach(async () => { for (const stop of stops.splice(0)) await stop(); });

/** A finished run in the store, under `parent`. */
function runRow(fields: { readonly fn: string; readonly parent?: RunId; readonly args?: Json; readonly result?: Json; readonly system?: string; readonly instance?: string }): Run {
  const id = mintId('run');
  return {
    id, fn: q(fields.fn), fnVersion: '1', kind: 'native', system: SystemName.parse(fields.system ?? fields.fn.split('/')[0] ?? 'hub'), root: fields.parent ?? id,
    ...(fields.parent === undefined ? {} : { parent: fields.parent }), ...(fields.instance === undefined ? {} : { instance: InstanceName.parse(fields.instance) }),
    turn: mintId('turn'), key: id, actor: ALICE, caller: ALICE, args: fields.args ?? {}, status: 'done', outcome: { status: 'done', result: fields.result ?? {} },
    allowed: { cancel: true, pause: false, background: true }, cost: 0, totalCost: 0, priority: 'normal', background: false, attempt: 1, errors: [], stateChanges: [], createdAt: 1,
  };
}

/** An item already in context, in a group, owned by someone. */
function item(name: string, question: string, content: string, owner: ActorId, group: ContextGroupId = personGroupId(owner)): ContextRecord {
  const local = name.slice(name.indexOf('/') + 1);
  return {
    name: q(name), system: SystemName.parse('hub'), owner, group, origin: { type: 'memory', scope: { to: 'user', user: owner }, author: owner },
    decl: { name: local, title: question, description: question, content, question, imports: [], fns: [], suggestFns: [], suggest: 'none', visible: 'both', tags: [] },
    status: 'active', mentions: { context: [], fns: [] }, stale: false, updatedAt: 1,
  };
}

type Ratings = Readonly<Record<string, { readonly same?: number; readonly disagree?: number; readonly adds?: number }>>;

/** A plan with a question for the person and one for research, a research run staging into `target`, and approval over it. */
async function rig(options: { readonly ratings?: Ratings; readonly target?: ContextGroupId } = {}) {
  const r = await resourcesRig({ owners: true });
  const ratings: { value: Ratings } = { value: options.ratings ?? {} };
  r.decisions.decider = new RuleDecider((instructions, input) => {
    // the paging item is about something else: never the same as anything
    if (input.includes('Paging?')) return 0;
    const other = /Question it answers: (.*)\n/.exec(instructions)?.[1] ?? '';
    const rated = ratings.value[other] ?? {};
    if (instructions.includes('answer the same question')) return rated.same ?? 0;
    if (instructions.includes('disagree')) return rated.disagree ?? 0;
    if (instructions.includes('add to item B')) return rated.adds ?? 0;
    return 0;
  });
  const plan = ContextPlan.parse({
    description: 'Move the weekly report into an app', limits: { openQuestions: 60, depth: 6, minutes: 10, cost: 2 }, stop: 'complete', cost: 0, time: 5, startedAt: 1, updatedAt: 2,
    roots: [QUESTION, RESEARCH_QUESTION], counts: { questions: 2, answered: 0, open: 2, ruledOut: 0, decide: 2 }, revision: 0,
    questions: [
      { name: QUESTION, question: 'Which export format?', askedBy: 'person', depth: 1, parents: [], options: [{ id: 'o1', label: 'CSV', raises: [] }, { id: 'o2', label: 'JSON', raises: [] }], planned: true, picked: ['o1'], answeredBy: ALICE, answeredAt: 2, status: 'active' },
      { name: RESEARCH_QUESTION, question: 'How many rows can the API export?', askedBy: 'research', depth: 1, parents: [], options: [], planned: true, picked: [], status: 'pending_plan' },
    ],
  });
  const planRun = r.planRuns.add(PLAN_FN, { description: plan.description }, Json.parse(plan));
  // the questions' own items, as the planner writes them
  for (const question of plan.questions) {
    const { owner: _owner, group: _group, origin: _origin, ...rest } = item(question.name, question.question, question.picked.length > 0 ? 'Picked: CSV' : '', ALICE);
    await r.store.table('context').put({ ...rest, status: question.status });
  }
  const target = options.target ?? personGroupId(ALICE);
  const research = runRow({ fn: 'hub/ctx_plan_research', args: { run: planRun.id, sources: { context: 'all' }, systems: 'all', target } });
  const web = runRow({ fn: 'web/fetch', parent: research.id, args: { url: DOCS }, result: { text: PAGE } });
  const tool = runRow({ fn: 'hub/plan_stage', parent: research.id });
  for (const run of [research, web, tool]) await r.store.table('runs').put(run);
  await r.store.table('fnFacts').put({ fn: q('web/fetch'), system: SystemName.parse('web'), kind: 'native', mode: 'read', reads: [], writes: [], uses: [], free: true, registry: [], updatedAt: 1 });
  const staging = r.questions.staging;
  if (staging === undefined) throw new Error('staging needs context owners');
  // the plan agent's own chat would hold this scope (`Session.plan`)
  const scope = { plan: planRun.id, research: research.id, target };
  const fromWeb = (title: string, text: string, extra: Partial<StageItem> = {}): StageItem => ({
    title, question: `${title}?`, when: `When ${title.toLowerCase()}.`, text, sources: [{ type: 'url', url: DOCS, title: 'Reports API', fetchedAt: 1, run: web.id }], ...extra,
  });
  const stage = async (items: readonly StageItem[]) => staging.stage(scope, items, { actor: ALICE, run: tool.id }, { signal: signal() });
  const approval = new PlanApproval({
    store: r.store, clock: r.clock, log: r.log, owners: () => r.owners, plans: () => r.questions.plans, uniqueness: () => r.questions.uniqueness,
    def: () => Promise.resolve(defaultPlanAgentDef()),
  });
  const reads: { page: string; count: number } = { page: PAGE, count: 0 };
  const reread: Reread = () => { reads.count += 1; return Promise.resolve({ text: reads.page }); };
  const approveRun = mintId('run');
  /** Approve as Alice's own call (no run in her rights), filed under one run. */
  const approve = (args: Omit<PlanApproveArgs, 'run'>, who: { readonly run?: RunId } = {}) => approval.approve({ run: planRun.id, ...args }, { actor: ALICE, ...who }, { run: approveRun, signal: signal(), reread });
  const planNow = async () => (await r.questions.plans.read(planRun.id)).plan;
  const status = async (name: QualifiedName) => (await r.store.table('context').get(name))?.status;
  const role = async (name: QualifiedName) => (await r.store.table('planLinks').get({ plan: planRun.id, item: name }))?.role;
  /** A person's search within the plan (`{ plan }`), by name. */
  const searchPlan = async (query: Omit<FnSearchQuery, 'items' | 'plan'> = {}) => {
    const rows = await r.store.table('context').find({ limit: 500 });
    await wordsIndex(r.store, rows.items.flatMap((record) => contextIndexItems(record.name, record.decl, record.system)));
    const words = wordsFnSearch(r.store, { fn: () => Promise.resolve(undefined), context: (name) => r.store.table('context').get(name) });
    stops.push(words.stop);
    const page = await words.search.search({ ...query, items: ['context'], plan: planRun.id }, { actor: ALICE, access: openScope(ALICE) });
    return page.items.map((hit) => hit.name).sort();
  };
  return { ...r, ratings, plan: planRun.id, research, web, target, fromWeb, stage, approval, approve, approveRun, reads, planNow, status, role, searchPlan };
}

const OLD_QUESTION = 'How many rows can a report export?';

describe('approving a plan', () => {
  it('adds new items, links everything to the plan and writes its summary item', async () => {
    const r = await rig();
    const staged = await r.stage([r.fromWeb('Export limit', 'The reports API exports at most 10,000 rows per request.')]);
    const name = staged.staged[0]?.name ?? q('hub/none');
    const { result } = await r.approve({ all: 'new' });
    expect(result.applied).toEqual([expect.objectContaining({ name, choice: 'add', state: 'added' })]);
    const record = await r.store.table('context').get(name);
    expect(record?.status).toBe('active');
    expect(record?.decl.tags).not.toContain('staged');
    expect((await r.owners.historyPage({ name }, { actor: ALICE })).items[0]).toMatchObject({ run: r.approveRun });
    // the plan item: the plan's markdown, linked to and offering every item of the plan
    const summary = await r.store.table('context').get(result.planItem);
    expect(result.planItem).toBe(planSummaryName(r.plan));
    expect(summary).toMatchObject({ status: 'active', group: r.target, owner: ALICE, decl: { title: 'Plan: Move the weekly report into an app' } });
    expect(summary?.decl.content).toContain('## Context found');
    expect(summary?.decl.links?.map((link) => (link.to.kind === 'context' ? link.to.name : '')).sort()).toEqual([QUESTION, name].sort());
    expect(summary?.decl.choices?.map((choice) => choice.to).sort()).toEqual([QUESTION, name].sort());
    expect(await r.role(name)).toBe('added');
    expect(await r.role(QUESTION)).toBe('question');
    expect(await r.role(result.planItem)).toBe('summary');
    const plan = await r.planNow();
    expect(plan.staged[0]).toMatchObject({ name, state: 'added' });
    expect(plan.approved).toMatchObject({ by: ALICE, item: result.planItem });
    expect(plan.counts.staged).toEqual({ new: 0, updates: 0, conflicts: 0, duplicate: 0 });
  });

  it('answers the research questions an added item informs', async () => {
    const r = await rig();
    const staged = await r.stage([r.fromWeb('Export limit', 'At most 10,000 rows.', { informs: [RESEARCH_QUESTION] })]);
    const { result } = await r.approve({ all: 'new' });
    expect(result.answered).toEqual([RESEARCH_QUESTION]);
    const question = (await r.planNow()).questions.find((one) => one.name === RESEARCH_QUESTION);
    expect(question?.text).toBe(`Found: Export limit (${staged.staged[0]?.name ?? ''})`);
    expect(await r.status(RESEARCH_QUESTION)).toBe('active');
    expect(await r.role(RESEARCH_QUESTION)).toBe('question');
  });

  describe('an item that updates an existing one', () => {
    const setup = async () => {
      const r = await rig({ ratings: { [OLD_QUESTION]: { same: 0.9, adds: 0.8 } } });
      const old = item('memory/rows-1', OLD_QUESTION, 'Up to 5,000 rows.', ALICE);
      await r.store.table('context').put(old);
      const staged = await r.stage([r.fromWeb('Export limit', 'At most 10,000 rows.')]);
      expect(staged.staged[0]?.class).toBe('updates');
      return { r, old: old.name, name: staged.staged[0]?.name ?? q('hub/none') };
    };

    it('keeps the old item by default', async () => {
      const { r, old, name } = await setup();
      const { result } = await r.approve({ all: 'all' });
      expect(result.applied[0]).toMatchObject({ choice: 'keep_old', state: 'kept_old' });
      expect(await r.status(name)).toBe('hidden');
      expect(await r.status(old)).toBe('active');
      expect(await r.role(name)).toBe('discarded');
      expect(await r.role(old)).toBe('existing');
    });

    it('uses the new one: the old item is hidden and linked as replaced', async () => {
      const { r, old, name } = await setup();
      const { result } = await r.approve({ items: [{ name, choice: 'use_new' }] });
      expect(result.applied[0]).toMatchObject({ choice: 'use_new', state: 'replaced_old', replaced: old });
      expect(await r.status(name)).toBe('active');
      expect(await r.status(old)).toBe('hidden');
      expect((await r.store.table('context').get(old))?.statusReason).toContain('Replaced by Export limit');
      expect(await r.role(old)).toBe('replaced');
    });

    it('keeps both, linked as related', async () => {
      const { r, old, name } = await setup();
      const { result } = await r.approve({ items: [{ name, choice: 'keep_both' }] });
      expect(result.applied[0]).toMatchObject({ state: 'kept_both' });
      expect(await r.status(old)).toBe('active');
      const record = await r.store.table('context').get(name);
      expect(record?.status).toBe('active');
      expect(record?.decl.links).toEqual([{ to: { kind: 'context', name: old }, relation: 'related', weight: 0.5 }]);
      expect(await r.role(old)).toBe('existing');
    });

    it('discards it', async () => {
      const { r, name } = await setup();
      const { result } = await r.approve({ items: [{ name, choice: 'discard' }] });
      expect(result.applied[0]).toMatchObject({ state: 'discarded' });
      expect(await r.status(name)).toBe('hidden');
    });
  });

  it('discards a duplicate by default and skips what was decided already', async () => {
    const r = await rig({ ratings: { [OLD_QUESTION]: { same: 0.9 } } });
    await r.store.table('context').put(item('memory/rows-1', OLD_QUESTION, 'Up to 10,000 rows.', ALICE));
    const staged = await r.stage([r.fromWeb('Export limit', 'At most 10,000 rows.')]);
    const name = staged.staged[0]?.name ?? q('hub/none');
    expect((await r.approve({ all: 'all' })).result.applied[0]).toMatchObject({ choice: 'discard', state: 'discarded' });
    const again = await r.approve({ items: [{ name, choice: 'add' }] });
    expect(again.result.skipped).toEqual([{ name, reason: 'it was decided already (discarded)' }]);
  });

  it('makes a model\'s add outside the person\'s own groups wait for a manager, who is told', async () => {
    const r = await rig({ target: WELL_KNOWN_GROUPS.shared });
    await r.store.table('actors').put({ id: BOB, kind: 'user', name: 'Bob', email: 'bob@example.test', role: 'admin', about: '', createdAt: 0, disabled: false });
    const staged = await r.stage([r.fromWeb('Export limit', 'At most 10,000 rows.')]);
    const name = staged.staged[0]?.name ?? q('hub/none');
    const { result } = await r.approve({ all: 'new' }, { run: mintId('run') });
    expect(result.pending).toContain(name);
    expect(await r.status(name)).toBe('pending_approval');
    expect((await r.planNow()).staged[0]?.state).toBe('pending_group');
    expect(r.notices).toEqual(expect.arrayContaining([expect.objectContaining({ user: BOB, title: 'Context waits for your approval' })]));
  });

  it('proposes hiding an old item the person may not hide, instead of hiding it', async () => {
    const r = await rig({ ratings: { [OLD_QUESTION]: { same: 0.9, disagree: 0.9 } }, target: WELL_KNOWN_GROUPS.shared });
    const old = { ...item('memory/bobs-rows', OLD_QUESTION, 'Up to 5,000 rows.', BOB, WELL_KNOWN_GROUPS.shared), origin: { type: 'memory' as const, scope: { to: 'everyone' as const }, author: BOB } };
    await r.store.table('context').put(old);
    const staged = await r.stage([r.fromWeb('Export limit', 'At most 10,000 rows.')]);
    const name = staged.staged[0]?.name ?? q('hub/none');
    expect(staged.staged[0]?.class).toBe('conflicts');
    const { result } = await r.approve({ items: [{ name, choice: 'use_new' }] });
    expect(result.applied[0]?.state).toBe('replaced_old');
    expect(result.applied[0]?.proposal).toBeDefined();
    expect(result.applied[0]?.replaced).toBeUndefined();
    expect(await r.status(old.name)).toBe('active');
    expect(await r.role(old.name)).toBe('existing');
    const proposals = await r.store.table('contextProposals').find({ limit: 10 });
    expect(proposals.items).toEqual([expect.objectContaining({ status: 'open', run: r.approveRun, items: [old.name] })]);
  });

  describe('an item staged long ago', () => {
    const setup = async () => {
      const r = await rig();
      const staged = await r.stage([r.fromWeb('Export limit', 'At most 10,000 rows.')]);
      r.time.now += 8 * DAY_MS;
      return { r, name: staged.staged[0]?.name ?? q('hub/none') };
    };

    it('reads its source again and goes ahead when nothing changed', async () => {
      const { r, name } = await setup();
      const { result } = await r.approve({ all: 'new' });
      expect(r.reads.count).toBe(1);
      expect(result.rechecked).toEqual([{ name, changed: false, applied: true }]);
      expect(await r.status(name)).toBe('active');
    });

    it('waits when its source changed, with the diff, until the person confirms it', async () => {
      const { r, name } = await setup();
      r.reads.page = 'At most 20,000 rows per export.';
      const first = await r.approve({ all: 'new' });
      expect(first.result.applied).toEqual([]);
      expect(first.result.rechecked).toEqual([expect.objectContaining({ name, changed: true, applied: false })]);
      expect(first.result.rechecked[0]?.diff).toContain('- At most 10,000 rows per export.');
      expect(first.result.rechecked[0]?.diff).toContain('+ At most 20,000 rows per export.');
      expect(await r.status(name)).toBe('staged');
      expect((await r.planNow()).staged[0]).toMatchObject({ state: 'staged', recheck: { changed: true } });
      expect((await r.store.table('contextNotes').get(name))?.notes.staged?.recheck).toMatchObject({ changed: true });
      const confirmed = await r.approve({ items: [{ name }], confirm: [name] });
      expect(confirmed.result.applied).toEqual([expect.objectContaining({ name, state: 'added' })]);
      expect(r.reads.count).toBe(1);
    });
  });

  it('is undone whole: items staged again, the old item back, the plan and its links as they were', async () => {
    const r = await rig({ ratings: { [OLD_QUESTION]: { same: 0.9, adds: 0.8 } } });
    const old = item('memory/rows-1', OLD_QUESTION, 'Up to 5,000 rows.', ALICE);
    await r.store.table('context').put(old);
    const staged = await r.stage([r.fromWeb('Export limit', 'At most 10,000 rows.', { informs: [RESEARCH_QUESTION] }), r.fromWeb('Paging', 'Larger exports are paged.')]);
    const [updating, fresh] = staged.staged.map((one) => one.name);
    if (updating === undefined || fresh === undefined) throw new Error('two staged');
    const { result, undo } = await r.approve({ items: [{ name: updating, choice: 'use_new' }, { name: fresh }] });
    expect(result.answered).toEqual([RESEARCH_QUESTION]);
    await r.owners.undoRun(r.approveRun, ALICE);
    await r.approval.undo(undo, ALICE);
    expect(await r.status(updating)).toBe('staged');
    expect(await r.status(fresh)).toBe('staged');
    expect(await r.status(old.name)).toBe('active');
    expect(await r.status(result.planItem)).toBe('hidden');
    expect(await r.role(updating)).toBe('staged');
    expect(await r.role(old.name)).toBeUndefined();
    expect(await r.role(result.planItem)).toBeUndefined();
    const plan = await r.planNow();
    expect(plan.staged.map((one) => one.state)).toEqual(['staged', 'staged']);
    expect(plan.approved).toBeUndefined();
    expect(plan.questions.find((one) => one.name === RESEARCH_QUESTION)?.text).toBeUndefined();
    expect(await r.status(RESEARCH_QUESTION)).toBe('pending_plan');
    // and it can be approved again
    expect((await r.approve({ all: 'new' })).result.applied.map((one) => one.name)).toEqual([fresh]);
  });

  it('is searched within: what was added, relied on and asked, never what was discarded or replaced', async () => {
    const r = await rig({ ratings: { [OLD_QUESTION]: { same: 0.9, adds: 0.8 }, 'Rows of the old export?': { same: 0.9 } } });
    await r.store.table('context').put(item('memory/rows-1', OLD_QUESTION, 'Up to 5,000 rows.', ALICE));
    const staged = await r.stage([r.fromWeb('Export limit', 'At most 10,000 rows.'), r.fromWeb('Paging', 'Larger exports are paged.')]);
    const [updating, fresh] = staged.staged.map((one) => one.name);
    if (updating === undefined || fresh === undefined) throw new Error('two staged');
    // before approval: the staged items are the plan's context
    expect(await r.searchPlan()).toEqual([fresh, updating].sort());
    const { result } = await r.approve({ items: [{ name: updating, choice: 'keep_old' }, { name: fresh }] });
    expect(await r.searchPlan()).toEqual([QUESTION, fresh, 'memory/rows-1', result.planItem].sort());
    const found = await r.searchPlan({ text: 'larger exports paged' });
    expect(found).toContain(fresh);
    expect(found).not.toContain(updating);
  });
});

describe('the re-check\'s text', () => {
  it('reads a result\'s text, a file\'s cited lines, and the lines that changed', () => {
    expect(sourceText({ text: 'a\nb\nc\nd' }, [2, 3])).toBe('b\nc');
    expect(sourceText('plain')).toBe('plain');
    expect(sourceText({ rows: [1] })).toBe('{"rows":[1]}');
    expect(lineDiff('a\nb\nc', 'a\nB\nc\nd')).toBe('+ B\n- b\n+ d');
  });
});
