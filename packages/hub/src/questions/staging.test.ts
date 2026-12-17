/**
 * Staged context and the uniqueness check (a plan's research, without the agent): staging writes cited items with
 * status `staged` into the target group, verifies every cited run, names items so staging again is the same item,
 * checks each against context (by the decision model or an LLM) and records it in the plan, its links and its notes;
 * withdrawing hides it. The plan agent's tools find their plan through the chat they are called in (`Session.plan`).
 */
import {
  ContextPlan, InstanceName, Json, mintId, personGroupId, PlanScope, QualifiedName, SessionId, SystemName, type ActorId, type ContextRecord, type Provenance, type Run, type RunId, type StageItem,
} from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { ALICE, BOB, resourcesRig } from '../resources/testing.ts';
import { PLAN_FN } from './plans.ts';
import { planStaged } from './planner.ts';
import { STAGED_TAG, UNTRUSTED_SOURCE_TAG, WITHDRAWN_REASON } from './staging.ts';
import { RuleDecider } from './testing.ts';
import { STAGED_MATCH_STATUSES } from './uniqueness.ts';

const q = (name: string): QualifiedName => QualifiedName.parse(name);
/** Matchers typed as the values they stand for, so they sit in expected objects. */
const containing = (text: string): unknown => expect.stringContaining(text);
const withFields = (fields: Record<string, unknown>): unknown => expect.objectContaining(fields);
const signal = (): AbortSignal => new AbortController().signal;
const QUESTION = q('hub/plan.q-0000aaaa');
const DOCS = 'https://example.com/docs/reports';

/** A finished (or not) run in the store, under `parent`. */
function runRow(fields: { readonly fn: string; readonly parent?: RunId; readonly args?: Json; readonly result?: Json; readonly status?: Run['status']; readonly system?: string; readonly instance?: string; readonly actor?: ActorId }): Run {
  const id = mintId('run');
  const status = fields.status ?? 'done';
  return {
    id, fn: q(fields.fn), fnVersion: '1', kind: 'native', system: SystemName.parse(fields.system ?? fields.fn.split('/')[0] ?? 'hub'), root: fields.parent ?? id,
    ...(fields.parent === undefined ? {} : { parent: fields.parent }), ...(fields.instance === undefined ? {} : { instance: InstanceName.parse(fields.instance) }),
    turn: mintId('turn'), key: id, actor: fields.actor ?? ALICE, caller: fields.actor ?? ALICE, args: fields.args ?? {}, status,
    ...(status === 'done' ? { outcome: { status: 'done' as const, result: fields.result ?? {} } } : {}),
    allowed: { cancel: true, pause: false, background: true }, cost: 0, totalCost: 0, priority: 'normal', background: false, attempt: 1, errors: [], stateChanges: [], createdAt: 1,
  };
}

/** An item already in context. */
function item(name: string, question: string, content: string, owner: ActorId, extra: Partial<ContextRecord> = {}): ContextRecord {
  const local = name.slice(name.indexOf('/') + 1);
  return {
    name: q(name), system: SystemName.parse('hub'), owner, group: personGroupId(owner), origin: { type: 'memory', scope: { to: 'user', user: owner }, author: owner },
    decl: { name: local, title: question, description: question, content, question, imports: [], fns: [], suggestFns: [], suggest: 'none', visible: 'both', tags: [] },
    status: 'active', mentions: { context: [], fns: [] }, stale: false, updatedAt: 1, ...extra,
  };
}

/** The decision model's answers by the existing item's question: same, disagree, adds. */
type Ratings = Readonly<Record<string, { readonly same?: number; readonly disagree?: number; readonly adds?: number }>>;

/** A plan with one question, a research run under it, a web read and a file read under that, and staging over them. */
async function rig(ratings: Ratings = {}) {
  const r = await resourcesRig({ owners: true });
  const ratingsNow: { value: Ratings } = { value: ratings };
  r.decisions.decider = new RuleDecider((instructions) => {
    const other = /Question it answers: (.*)\n/.exec(instructions)?.[1] ?? '';
    const rated = ratingsNow.value[other] ?? {};
    if (instructions.includes('answer the same question')) return rated.same ?? 0;
    if (instructions.includes('disagree')) return rated.disagree ?? 0;
    if (instructions.includes('add to item B')) return rated.adds ?? 0;
    return 0;
  });
  const plan = ContextPlan.parse({
    description: 'Move the weekly report into an app', limits: { openQuestions: 60, depth: 6, minutes: 10, cost: 2 }, stop: 'complete', cost: 0, time: 5, startedAt: 1, updatedAt: 2,
    roots: [QUESTION], counts: { questions: 1, answered: 0, open: 1, ruledOut: 0, decide: 1 }, revision: 0,
    questions: [{ name: QUESTION, question: 'Which export format?', depth: 1, parents: [], options: [{ id: 'o1', label: 'CSV', raises: [] }, { id: 'o2', label: 'JSON', raises: [] }], planned: true, picked: [], status: 'pending_plan' }],
  });
  const planRun = r.planRuns.add(PLAN_FN, { description: plan.description }, Json.parse(plan));
  const target = personGroupId(ALICE);
  const research = runRow({ fn: 'hub/ctx_plan_research', args: { run: planRun.id, sources: { context: 'all' }, systems: 'all', target } });
  const web = runRow({ fn: 'web/fetch', parent: research.id, args: { url: DOCS }, result: { text: 'At most 10,000 rows per export.' } });
  const file = runRow({ fn: 'fs/read', parent: research.id, args: { path: 'docs/limits.md' }, system: 'fs', instance: 'laptop' });
  const tool = runRow({ fn: 'hub/plan_stage', parent: research.id });
  for (const run of [research, web, file, tool]) await r.store.table('runs').put(run);
  for (const fn of ['web/fetch', 'fs/read']) {
    await r.store.table('fnFacts').put({ fn: q(fn), system: SystemName.parse(fn.split('/')[0] ?? ''), kind: 'native', mode: 'read', reads: [], writes: [], uses: [], free: true, registry: [], updatedAt: 1 });
  }
  const staging = r.questions.staging;
  if (staging === undefined) throw new Error('staging needs context owners');
  // the plan agent's own chat names its plan (`Session.plan`)
  const agentChat = mintId('session');
  await r.store.table('sessions').insert({
    id: agentChat, title: 'Research', owner: ALICE, agent: q('hub/plan_agent'), participants: [{ actor: ALICE, role: 'owner', notify: 'none', joinedAt: 1 }], fnMode: 'read',
    systems: 'all', tools: [], context: [], status: 'running', transcript: [], createdAt: 1, updatedAt: 1, archived: false,
    plan: PlanScope.parse({ plan: planRun.id, research: research.id, target, sources: { context: 'all' } }),
  });
  const scope = await staging.scopeOf(agentChat);
  const who = { actor: ALICE, run: tool.id };
  const fromWeb = (title: string, text: string, extra: Partial<StageItem> = {}): StageItem => ({
    title, question: `${title}?`, when: `When ${title.toLowerCase()}.`, text, sources: [{ type: 'url', url: DOCS, title: 'Reports API', fetchedAt: 1, run: web.id }], ...extra,
  });
  const stage = (items: readonly StageItem[]) => staging.stage(scope, items, who, { signal: signal() });
  const planNow = async () => (await r.questions.plans.read(planRun.id)).plan;
  return { ...r, ratings: ratingsNow, plan: planRun.id, research, web, file, tool, staging, scope, who, fromWeb, stage, planNow, target, agentChat };
}

describe('staging', () => {
  it('writes a cited item as staged in the target group, checks it, and records it in the plan, its links and its notes', async () => {
    const r = await rig();
    const result = await r.stage([r.fromWeb('Export limit', 'The reports API exports at most 10,000 rows per request.', { informs: [QUESTION], quotes: ['At most 10,000 rows per export.'] })]);
    expect(result.refused).toEqual([]);
    const [staged] = result.staged;
    expect(staged).toMatchObject({ class: 'new', matches: [], restaged: false });
    const name = staged?.name ?? q('hub/none');
    expect(planStaged(name)).toBe(true);
    const record = await r.store.table('context').get(name);
    expect(record).toMatchObject({
      status: 'staged', group: r.target, owner: ALICE, askedBy: 'research', origin: { type: 'plan', plan: r.plan, research: r.research.id, sources: [{ type: 'url', url: DOCS }] },
      decl: { question: 'Export limit?', content: 'The reports API exports at most 10,000 rows per request.' },
    });
    expect(record?.decl.tags).toEqual(expect.arrayContaining([STAGED_TAG, UNTRUSTED_SOURCE_TAG]));
    expect(await r.store.table('planLinks').get({ plan: r.plan, item: name })).toMatchObject({ role: 'staged', by: ALICE });
    expect((await r.store.table('contextNotes').get(name))?.notes.staged).toMatchObject({ quotes: ['At most 10,000 rows per export.'], check: { class: 'new', by: 'decide', model: 'decide-model' } });
    const plan = await r.planNow();
    expect(plan.target).toBe(r.target);
    expect(plan.staged).toEqual([expect.objectContaining({ name, class: 'new', state: 'staged', informs: [QUESTION], research: r.research.id })]);
    expect(plan.counts.staged).toEqual({ new: 1, updates: 0, conflicts: 0, duplicate: 0 });
    // the change is the research run's, so undoing the research takes it back
    expect((await r.owners.historyPage({ name }, { actor: ALICE })).items[0]).toMatchObject({ action: 'create', run: r.research.id });
  });

  it('stages the same words again as the same item', async () => {
    const r = await rig();
    const one = r.fromWeb('Export limit', 'At most 10,000 rows.');
    const first = await r.stage([one]);
    const again = await r.stage([one]);
    expect(again.staged[0]).toMatchObject({ name: first.staged[0]?.name, restaged: true });
    expect((await r.planNow()).staged).toHaveLength(1);
  });

  it.each([
    { what: 'a duplicate', rated: { same: 0.9 }, want: 'duplicate' },
    { what: 'an update', rated: { same: 0.9, adds: 0.8 }, want: 'updates' },
    { what: 'a conflict', rated: { same: 0.9, disagree: 0.8 }, want: 'conflicts' },
    { what: 'something new', rated: { same: 0.2 }, want: 'new' },
  ])('classes $what by the decision model', async ({ rated, want }) => {
    const r = await rig({ 'How many rows can a report export?': rated });
    await r.store.table('context').put(item('memory/rows-1', 'How many rows can a report export?', 'Up to 5,000 rows.', ALICE));
    const result = await r.stage([r.fromWeb('Export limit', 'At most 10,000 rows.')]);
    expect(result.staged[0]?.class).toBe(want);
    expect(result.staged[0]?.matches.map((match) => match.name)).toEqual(want === 'new' ? [] : ['memory/rows-1']);
  });

  it('never compares with an item the person can\'t see, and says when a match is another plan\'s staged item', async () => {
    const r = await rig({ 'How many rows can a report export?': { same: 0.9 } });
    await r.store.table('context').put(item('memory/bobs-rows', 'How many rows can a report export?', 'Bob\'s own note.', BOB));
    expect((await r.stage([r.fromWeb('Export limit', 'At most 10,000 rows.')])).staged[0]).toMatchObject({ class: 'new', matches: [] });
    const other = mintId('run');
    await r.store.table('context').put(item('hub/plan.s-ffffffff', 'How many rows can a report export?', 'Another plan found this.', ALICE, {
      status: 'staged', origin: { type: 'plan', plan: other, research: mintId('run'), sources: [{ type: 'person', by: ALICE, at: 1 }] },
    }));
    const found = await r.stage([r.fromWeb('Row limit', 'Ten thousand rows at most.')]);
    expect(found.staged[0]?.matches).toEqual([expect.objectContaining({ name: 'hub/plan.s-ffffffff', class: 'duplicate', reason: `staged in plan ${other}` })]);
    expect(STAGED_MATCH_STATUSES).toContain('staged');
  });

  it('never compares an item with the plan\'s own staged items', async () => {
    const r = await rig({ 'Export limit?': { same: 0.9 } });
    await r.stage([r.fromWeb('Export limit', 'At most 10,000 rows.')]);
    expect((await r.stage([r.fromWeb('Row cap', 'Ten thousand rows.')])).staged[0]).toMatchObject({ class: 'new', matches: [] });
  });

  it.each([
    { what: 'a run that does not exist', source: (): Provenance => ({ type: 'fn', fn: q('web/fetch'), run: mintId('run') }), reason: 'does not exist' },
    { what: 'a read outside this research', source: (): Provenance => ({ type: 'fn', fn: q('web/fetch'), run: mintId('run') }), reason: 'not a read of this research', outside: true },
    { what: 'a write', source: (): Provenance => ({ type: 'fn', fn: q('notes/save'), run: mintId('run') }), reason: 'which is not a read', write: true },
    { what: 'a URL the read never fetched', source: (r: Awaited<ReturnType<typeof rig>>): Provenance => ({ type: 'url', url: 'https://example.com/other', fetchedAt: 1, run: r.web.id }), reason: 'did not read https://example.com/other' },
    { what: 'a file of another instance', source: (r: Awaited<ReturnType<typeof rig>>): Provenance => ({ type: 'file', system: SystemName.parse('fs'), instance: InstanceName.parse('desktop'), path: 'docs/limits.md', run: r.file.id }), reason: 'not of fs on desktop' },
    { what: 'another person', source: (): Provenance => ({ type: 'person', by: BOB, at: 1 }), reason: 'the plan\'s own person' },
  ])('refuses an item citing $what, with the reason', async ({ source, reason, outside, write }) => {
    const r = await rig();
    let cited = source(r);
    if (outside === true) {
      const elsewhere = runRow({ fn: 'web/fetch', args: { url: DOCS } });
      await r.store.table('runs').put(elsewhere);
      cited = { type: 'fn', fn: q('web/fetch'), run: elsewhere.id };
    }
    if (write === true) {
      const saved = runRow({ fn: 'notes/save', parent: r.research.id });
      await r.store.table('runs').put(saved);
      await r.store.table('fnFacts').put({ fn: q('notes/save'), system: SystemName.parse('notes'), kind: 'native', mode: 'write', reads: [], writes: [], uses: [], free: true, registry: [], updatedAt: 1 });
      cited = { type: 'fn', fn: q('notes/save'), run: saved.id };
    }
    const result = await r.stage([r.fromWeb('Export limit', 'At most 10,000 rows.', { sources: [cited] })]);
    expect(result.staged).toEqual([]);
    expect(result.refused).toEqual([{ index: 0, title: 'Export limit', reason: containing(reason) }]);
    expect((await r.planNow()).staged).toEqual([]);
  });

  it('takes a file read of the right system and instance, and refuses questions the plan doesn\'t have', async () => {
    const r = await rig();
    const file: Provenance = { type: 'file', system: SystemName.parse('fs'), instance: InstanceName.parse('laptop'), path: 'docs/limits.md', lines: [3, 8], run: r.file.id };
    expect((await r.stage([r.fromWeb('Limits file', 'Exports stop at 10,000 rows.', { sources: [file] })])).refused).toEqual([]);
    const wrong = await r.stage([r.fromWeb('Other', 'Something else.', { informs: [q('hub/plan.q-99999999')] })]);
    expect(wrong.refused[0]?.reason).toContain('not a question of this plan');
  });

  it('refuses a target group the person can\'t add to, and more items in one call than the settings allow', async () => {
    const r = await rig();
    await expect(r.staging.stage({ ...r.scope, target: personGroupId(BOB) }, [r.fromWeb('Export limit', 'At most 10,000 rows.')], r.who, { signal: signal() })).rejects.toThrow();
    const many = Array.from({ length: 11 }, (_, i) => r.fromWeb(`Fact ${i}`, `Fact number ${i}.`));
    await expect(r.stage(many)).rejects.toThrow('at most 10');
  });

  it('keeps to the research\'s staged limit', async () => {
    const r = await rig();
    const result = await r.staging.stage(r.scope, [r.fromWeb('One', 'First fact.'), r.fromWeb('Two', 'Second fact.')], r.who, { signal: signal(), most: 1 });
    expect(result.staged).toHaveLength(1);
    expect(result.refused[0]?.reason).toContain('limits allow');
  });
});

describe('the LLM check', () => {
  it('rates in one call per batch and drops matches that weren\'t candidates', async () => {
    const r = await rig();
    r.planModel.model = { model: 'plan-model', provider: 'test' };
    await r.store.table('context').put(item('memory/rows-1', 'How many rows can a report export?', 'Up to 5,000 rows.', ALICE));
    await r.stage([r.fromWeb('Export limit', 'At most 10,000 rows.')]);
    const staged = (await r.planNow()).staged[0];
    const record = staged === undefined ? undefined : await r.store.table('context').get(staged.name);
    if (record === undefined) throw new Error('nothing staged');
    r.chat.answer(JSON.stringify({ items: [{ staged: 1, matches: [{ candidate: 1, class: 'conflicts', reason: 'It says 5,000.' }, { candidate: 7, class: 'duplicate', reason: 'Not a candidate.' }] }] }));
    const checks = await r.questions.uniqueness.check([record], r.who, { check: { by: 'llm' }, nearest: 8, signal: signal(), run: r.research.id });
    expect(checks.get(record.name)).toMatchObject({ class: 'conflicts', by: 'llm', model: 'plan-model', matches: [{ name: 'memory/rows-1', class: 'conflicts', reason: 'It says 5,000.' }] });
    expect(r.chat.asked).toHaveLength(1);
  });
});

describe('withdrawing and the agent\'s tools', () => {
  it('hides a withdrawn item, marks it discarded, and never lets it be restored by hand', async () => {
    const r = await rig();
    const name = (await r.stage([r.fromWeb('Export limit', 'At most 10,000 rows.')])).staged[0]?.name ?? q('hub/none');
    expect(await r.staging.unstage(r.scope, { names: [name, q('memory/other')], reason: 'A duplicate.' }, r.who)).toEqual({ withdrawn: [name], skipped: [{ name: 'memory/other', reason: 'it is not context this plan staged' }] });
    expect(await r.store.table('context').get(name)).toMatchObject({ status: 'hidden', statusReason: `${WITHDRAWN_REASON}: A duplicate.` });
    expect(await r.store.table('planLinks').get({ plan: r.plan, item: name })).toMatchObject({ role: 'discarded' });
    expect((await r.planNow()).staged[0]).toMatchObject({ state: 'discarded' });
    const restored = await r.questions.review.setStatus({ names: [name], action: 'restore' }, { actor: ALICE, admin: true });
    expect(restored.skipped).toEqual([{ name, reason: 'it was staged by a plan: approve it in the plan instead' }]);
  });

  it('reads the plan with its notes and staged items, and annotates only the plan\'s questions with cited or hub links', async () => {
    const r = await rig();
    await r.stage([r.fromWeb('Export limit', 'At most 10,000 rows.', { informs: [QUESTION] })]);
    await r.staging.annotate(r.scope, { question: QUESTION, notes: { why: 'It decides who can open the file.', options: [{ option: 'o1', pros: ['Opens in a spreadsheet'], cons: [], repercussions: [], attachments: [] }], attachments: [{ kind: 'link', uri: DOCS, title: 'Reports API' }] } }, r.who);
    const read = await r.staging.read(r.scope, { focus: QUESTION });
    expect(read.notes).toEqual([{ question: QUESTION, notes: withFields({ why: 'It decides who can open the file.', knobs: [] }) }]);
    expect(read.staged).toEqual([withFields({ title: 'Export limit', text: 'At most 10,000 rows.', notes: withFields({ check: withFields({ class: 'new' }) }) })]);
    await expect(r.staging.annotate(r.scope, { question: QUESTION, notes: { attachments: [{ kind: 'link', uri: 'https://elsewhere.example.com/', title: 'Elsewhere' }] } }, r.who)).rejects.toThrow('cites');
    await expect(r.staging.annotate(r.scope, { question: QUESTION, notes: { options: [{ option: 'o9', pros: [], cons: [], repercussions: [], attachments: [] }] } }, r.who)).rejects.toThrow('no option o9');
    await expect(r.staging.annotate(r.scope, { question: q('hub/plan.q-99999999'), notes: { why: 'x' } }, r.who)).rejects.toThrow('not a question');
    // a later note keeps what it doesn't replace
    await r.staging.annotate(r.scope, { question: QUESTION, notes: { repercussions: ['Old exports stay CSV.'] } }, r.who);
    expect((await r.store.table('contextNotes').get(QUESTION))?.notes.question).toMatchObject({ why: 'It decides who can open the file.', repercussions: ['Old exports stay CSV.'] });
  });

  it('finds its plan only in the plan agent\'s own chat', async () => {
    const r = await rig();
    expect(r.scope).toMatchObject({ plan: r.plan, research: r.research.id, target: r.target });
    // any other chat, or none, is refused: the plan is the hub's to say, never the model's
    await expect(r.staging.scopeOf(undefined)).rejects.toThrow('only inside a plan\'s research');
    await expect(r.staging.scopeOf(SessionId.parse('ses_elsewhere'))).rejects.toThrow('only inside a plan\'s research');
  });
});

describe('removing a staged item', () => {
  it('removes its notes and plan links with it', async () => {
    const r = await rig();
    const name = (await r.stage([r.fromWeb('Export limit', 'At most 10,000 rows.', { quotes: ['10,000'] })])).staged[0]?.name ?? q('hub/none');
    const record = await r.store.table('context').get(name);
    if (record === undefined) throw new Error('nothing staged');
    await r.store.table('context').put({ ...record, status: 'pending_removal' });
    await r.questions.review.setStatus({ names: [name], action: 'confirm_removal' }, { actor: ALICE, admin: true });
    expect(await r.store.table('context').get(name)).toBeUndefined();
    expect(await r.store.table('contextNotes').get(name)).toBeUndefined();
    expect(await r.store.table('planLinks').count({ item: name })).toBe(0);
  });
});

describe('the agent\'s questions', () => {
  it('adds first questions and questions under an option, each with its options written, and skips an option the plan lacks', async () => {
    const r = await rig();
    r.planModel.model = { model: 'plan-model', provider: 'test' };
    r.planModel.embedder = true;
    for (let i = 0; i < 10; i += 1) r.chat.answer(JSON.stringify({ options: [{ label: 'Yes', detail: 'Do it.', raises: [{ question: 'How soon?', askedBy: 'person' }] }, { label: 'No', detail: 'Skip it.', raises: [] }] }));
    const result = await r.questions.plans.addQuestions({
      run: r.plan,
      add: [
        { question: 'Which regions must it run in?', askedBy: 'person' },
        { question: 'Who signs off on the format?', askedBy: 'person', under: { question: QUESTION, option: 'o1' } },
        { question: 'Lost question?', askedBy: 'person', under: { question: QUESTION, option: 'o9' } },
      ],
    }, { actor: ALICE }, { run: r.research.id, signal: signal() });
    expect(result.added).toHaveLength(2);
    expect(result.skipped).toEqual([{ question: 'Lost question?', reason: `${QUESTION} has no option o9 in this plan` }]);
    const plan = await r.planNow();
    const [root, under] = result.added;
    expect(plan.roots).toEqual([QUESTION, root]);
    expect(plan.questions.find((one) => one.name === QUESTION)?.options[0]?.raises).toEqual([under]);
    for (const name of result.added) {
      const question = plan.questions.find((one) => one.name === name);
      expect(question).toMatchObject({ planned: true, status: 'pending_plan' });
      expect(question?.options.map((option) => option.label)).toEqual(['Yes', 'No']);
      // their options' own questions wait for planning deeper
      expect(question?.options[0]?.later).toEqual(['How soon?']);
    }
    expect(plan.staged).toEqual([]);
  });
});

describe('staging again', () => {
  it('brings back an item the agent withdrew, never one a person hid', async () => {
    const r = await rig();
    const one = r.fromWeb('Export limit', 'At most 10,000 rows.');
    const name = (await r.stage([one])).staged[0]?.name ?? q('hub/none');
    await r.staging.unstage(r.scope, { names: [name] }, r.who);
    expect((await r.stage([one])).staged[0]).toMatchObject({ name, restaged: true });
    expect(await r.store.table('context').get(name)).toMatchObject({ status: 'staged' });
    await r.questions.review.setStatus({ names: [name], action: 'hide', reason: 'Not useful.' }, { actor: ALICE, admin: true });
    expect((await r.stage([one])).refused[0]?.reason).toContain('a person hid');
  });
});

describe('a check that can\'t run', () => {
  it('stages nothing when there is no decision model', async () => {
    const r = await rig();
    r.decisions.decider = new RuleDecider(() => 0, 'none');
    await expect(r.stage([r.fromWeb('Export limit', 'At most 10,000 rows.')])).rejects.toThrow('decision model');
    expect(await r.store.table('context').count({ system: SystemName.parse('hub') })).toBe(0);
    expect((await r.planNow()).staged).toEqual([]);
  });
});
