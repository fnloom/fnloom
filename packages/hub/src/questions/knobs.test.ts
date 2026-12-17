/**
 * The plan viewer's knobs (`hub/ctx_plan_knob`), with a scripted Plan model: each knob's change to the question and its
 * item, the knob use kept with the question as it was, undo from it, a broken-up question's parts settling the tree,
 * a parked question out of the decisions to make now, the refusals; and the model a plan may ask for by name.
 */
import { Json, QualifiedName, RunId, type ContextPlan, type PlanKnobArgs, type PlanQuestion } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { ALICE, PICKED_PLAN_MODEL, resourcesRig } from '../resources/testing.ts';
import { normalized } from './planner.ts';
import { PLAN_FN } from './plans.ts';
import { RuleDecider } from './testing.ts';

const signal = (): AbortSignal => new AbortController().signal;
const KNOB_RUN = RunId.parse('run_knob');

/** The tree the scripted Plan model writes: a first question with two options, the first raising one question. */
const OPTIONS: Readonly<Record<string, ReadonlyArray<{ readonly label: string; readonly raises?: readonly string[] }>>> = {
  'Which database and host should it use?': [{ label: 'Postgres', raises: ['How will backups be taken?'] }, { label: 'SQLite' }, { label: 'Postgres on a managed host', raises: ['How will backups be taken?'] }],
  'Who will use it?': [{ label: 'Only the team' }, { label: 'Everyone' }],
  'How will backups be taken?': [{ label: 'Nightly dumps' }, { label: 'Continuous' }],
  'Which database should it use?': [{ label: 'Postgres' }, { label: 'SQLite' }],
  'Where should it be hosted?': [{ label: 'Managed' }, { label: 'Our own server' }],
};

/** The question an options prompt asks about. */
function askedAbout(prompt: string): string {
  const at = prompt.lastIndexOf('The question to write options for:\n');
  return prompt.slice(at + 'The question to write options for:\n'.length).trim();
}

/** What the scripted model answers each knob (`knob`), else the planner's own calls. */
interface KnobScript {
  more?: string;
  condense?: string;
  breakUp?: string;
  reword?: string;
  recommend?: string;
}

async function rig(knob: KnobScript = {}) {
  const r = await resourcesRig();
  r.planModel.model = { model: 'plan-model', provider: 'test' };
  r.planModel.embedder = true;
  r.decisions.decider = new RuleDecider((instructions) => {
    const asked = /New question: (.*)\n/.exec(instructions)?.[1] ?? '';
    const existing = /Question it answers: (.*)\n/.exec(instructions)?.[1] ?? '';
    return normalized(asked) === normalized(existing) ? 0.9 : 0.1;
  });
  const answer = (prompt: string): string => {
    if (prompt.includes('write more options for the question')) return knob.more ?? '{"options":[]}';
    if (prompt.includes('condense the question')) return knob.condense ?? '{"question":"","options":[]}';
    if (prompt.includes('Break it up into')) return knob.breakUp ?? '{"questions":[]}';
    if (prompt.includes('reword the question in simpler')) return knob.reword ?? '{"question":"","options":[]}';
    if (prompt.includes('recommend which of the question')) return knob.recommend ?? '{"options":[],"reasons":[]}';
    if (prompt.includes('list every question')) return JSON.stringify({ questions: ['Which database and host should it use?', 'Who will use it?'].map((question) => ({ question, askedBy: 'person' })) });
    const options = OPTIONS[askedAbout(prompt)] ?? [];
    return JSON.stringify({ options: options.map((option) => ({ label: option.label, detail: `Choose ${option.label}.`, raises: (option.raises ?? []).map((question) => ({ question, askedBy: 'system' })) })) });
  };
  for (let i = 0; i < 200; i += 1) r.chat.answer(answer);
  const plans = r.questions.plans;
  const knobs = r.questions.knobs;
  const run = r.planRuns.add(PLAN_FN, { description: 'Build a tracker.' });
  const made = await plans.plan({ description: 'Build a tracker.' }, { actor: ALICE }, { run: run.id, signal: signal() });
  r.planRuns.runs.set(run.id, { ...run, status: 'done', outcome: { status: 'done', result: Json.parse(made) } });
  const read = async (): Promise<ContextPlan> => (await plans.read(run.id)).plan;
  const by = (plan: ContextPlan, words: string): PlanQuestion => {
    const found = plan.questions.find((question) => question.question === words);
    if (found === undefined) throw new Error(`no question "${words}"`);
    return found;
  };
  const use = (question: string, args: Omit<PlanKnobArgs, 'run' | 'question'>) => knobs.use({ run: run.id, question: QualifiedName.parse(question), ...args }, { actor: ALICE }, { run: KNOB_RUN, signal: signal() });
  return { ...r, plans, knobs, run: run.id, read, by, use };
}

describe('the knobs', () => {
  it('more options: appended after the last, what they raise kept for later; undo takes them back', async () => {
    const r = await rig({ more: JSON.stringify({ options: [{ label: 'MySQL', detail: 'A common server.', raises: [{ question: 'Which MySQL version?', askedBy: 'system' }] }, { label: 'SQLite', detail: 'Again.', raises: [] }] }) });
    const db = r.by(await r.read(), 'Which database and host should it use?');
    const result = await r.use(db.name, { knob: 'more_options', text: 'Other servers.' });
    const after = r.by(result.plan, 'Which database and host should it use?');
    // the option it already had is not added again
    expect(after.options.map((option) => [option.id, option.label])).toEqual([['o1', 'Postgres'], ['o2', 'SQLite'], ['o3', 'Postgres on a managed host'], ['o4', 'MySQL']]);
    expect(after.options[3]).toMatchObject({ raises: [], later: ['Which MySQL version?'] });
    expect(result.notes.knobs).toHaveLength(1);
    expect(result.notes.knobs[0]).toMatchObject({ knob: 'more_options', by: ALICE, model: 'meta-model', before: { question: 'Which database and host should it use?' } });
    expect(result.notes.knobs[0]?.before.options).toHaveLength(3);
    // its call was the plan model's, on the knob's run, with what the person asked
    expect(r.chat.asked.at(-1)).toContain('The person asks: Other servers.');
    expect((await r.store.table('context').get(db.name))?.decl.content).toContain('- MySQL');
    const undone = await r.use(db.name, { knob: 'undo' });
    expect(r.by(undone.plan, 'Which database and host should it use?').options.map((option) => option.label)).toEqual(['Postgres', 'SQLite', 'Postgres on a managed host']);
    expect(undone.notes.knobs).toEqual([]);
    expect(undone.message).toBe('Undid more options.');
    expect((await r.store.table('context').get(db.name))?.decl.content).not.toContain('MySQL');
  });

  it('condense: new words on the question and its item, alike options merged, what they raised moved over; undo puts all back', async () => {
    const r = await rig({ condense: JSON.stringify({ question: 'Which database?', options: [{ label: 'Postgres', detail: 'Self-run or managed.', from: ['o1', 'o3'] }, { label: 'SQLite', detail: 'One file.', from: ['o2'] }] }) });
    const db = r.by(await r.read(), 'Which database and host should it use?');
    const backups = r.by(await r.read(), 'How will backups be taken?');
    expect(backups.parents).toEqual([{ question: db.name, option: 'o1' }, { question: db.name, option: 'o3' }]);
    const result = await r.use(db.name, { knob: 'condense' });
    const after = result.plan.questions.find((question) => question.name === db.name);
    expect(after?.question).toBe('Which database?');
    expect(after?.options.map((option) => [option.id, option.label, option.raises])).toEqual([['o1', 'Postgres', [backups.name]], ['o2', 'SQLite', []]]);
    expect(result.plan.questions.find((question) => question.name === backups.name)?.parents).toEqual([{ question: db.name, option: 'o1' }]);
    // the item keeps its name, with the new words
    const item = await r.store.table('context').get(db.name);
    expect(item?.decl).toMatchObject({ question: 'Which database?', title: 'Which database?' });
    expect(item?.decl.content).toBe('Options:\n- Postgres: Self-run or managed.\n- SQLite: One file.');
    const undone = await r.use(db.name, { knob: 'undo' });
    const back = undone.plan.questions.find((question) => question.name === db.name);
    expect(back?.question).toBe('Which database and host should it use?');
    expect(back?.options.map((option) => option.label)).toEqual(['Postgres', 'SQLite', 'Postgres on a managed host']);
    expect(undone.plan.questions.find((question) => question.name === backups.name)?.parents).toEqual([{ question: db.name, option: 'o1' }, { question: db.name, option: 'o3' }]);
    expect((await r.store.table('context').get(db.name))?.decl.question).toBe('Which database and host should it use?');
  });

  it('break it up: its parts take its place in the tree, it and what only it raised are ruled out; undo settles it back', async () => {
    const r = await rig({ breakUp: JSON.stringify({ questions: [{ question: 'Which database should it use?', askedBy: 'person' }, { question: 'Where should it be hosted?', askedBy: 'person' }] }) });
    const start = await r.read();
    const db = r.by(start, 'Which database and host should it use?');
    expect(start.counts).toMatchObject({ open: 3, decide: 2 });
    const result = await r.use(db.name, { knob: 'break_up' });
    const plan = result.plan;
    const parts = [r.by(plan, 'Which database should it use?'), r.by(plan, 'Where should it be hosted?')];
    // first questions as it was, each with its options written
    expect(parts.every((part) => plan.roots.includes(part.name) && part.planned && part.options.length === 2)).toBe(true);
    const old = plan.questions.find((question) => question.name === db.name);
    expect(old?.brokenInto).toEqual(parts.map((part) => part.name));
    expect(old).toMatchObject({ status: 'not_applicable', statusReason: 'Broken up into: \'Which database should it use?\', \'Where should it be hosted?\'' });
    expect(r.by(plan, 'How will backups be taken?').status).toBe('not_applicable');
    expect((await r.store.table('context').get(db.name))?.status).toBe('not_applicable');
    // the counts: the parts and "Who will use it?" to decide; the old one and its backups ruled out
    expect(plan.counts).toMatchObject({ questions: 5, open: 3, ruledOut: 2, decide: 3 });
    expect(result.changed).toEqual([db.name, ...parts.map((part) => part.name)]);
    expect(result.notes.knobs[0]?.parts).toEqual(parts.map((part) => ({ name: part.name, existed: false, edges: [], root: true })));
    // knobs refuse a broken-up question; undo puts it back and takes the parts out
    await expect(r.use(db.name, { knob: 'reword' })).rejects.toThrow(/broken up/);
    const undone = await r.use(db.name, { knob: 'undo' });
    expect(undone.plan.questions.map((question) => question.question).sort()).toEqual(['How will backups be taken?', 'Which database and host should it use?', 'Who will use it?']);
    expect(undone.plan.roots).toEqual(start.roots);
    expect(undone.plan.counts).toMatchObject({ open: 3, ruledOut: 0, decide: 2 });
    expect((await r.store.table('context').get(db.name))?.status).toBe('pending_plan');
  });

  it('reword: simpler words, the options too when asked', async () => {
    const r = await rig({ reword: JSON.stringify({ question: 'Who is it for?', options: [{ id: 'o1', label: 'Just us', detail: 'Our team only.' }, { id: 'o9', label: 'Nobody', detail: '' }] }) });
    const who = r.by(await r.read(), 'Who will use it?');
    const result = await r.use(who.name, { knob: 'reword', options: true });
    const after = result.plan.questions.find((question) => question.name === who.name);
    expect(after?.question).toBe('Who is it for?');
    expect(after?.options.map((option) => option.label)).toEqual(['Just us', 'Everyone']);
    expect(r.chat.asked.at(-1)).toContain('Reword the options too.');
    expect(result.message).toBe('Reworded, with its options.');
  });

  it('park: open, out of the decisions to make now, who and why in the notes; undo or `none` takes it back', async () => {
    const r = await rig();
    const who = r.by(await r.read(), 'Who will use it?');
    const parked = await r.use(who.name, { knob: 'park', park: 'dont_know', text: 'Ask the team first.' });
    expect(parked.plan.counts).toMatchObject({ open: 3, decide: 1, parked: 1 });
    expect(parked.plan.questions.find((question) => question.name === who.name)).toMatchObject({ parked: 'dont_know', status: 'pending_plan' });
    expect(parked.notes.parked).toMatchObject({ kind: 'dont_know', by: ALICE, note: 'Ask the team first.' });
    expect(parked.cost).toBe(0);
    const back = await r.use(who.name, { knob: 'undo' });
    expect(back.plan.counts).toMatchObject({ decide: 2 });
    expect(back.plan.counts.parked).toBeUndefined();
    expect(back.notes.parked).toBeUndefined();
    await r.use(who.name, { knob: 'park' });
    const cleared = await r.use(who.name, { knob: 'park', park: 'none' });
    expect(cleared.plan.questions.find((question) => question.name === who.name)?.parked).toBeUndefined();
    expect(cleared.notes.knobs.map((use) => use.knob)).toEqual(['park', 'park']);
  });

  it('recommend: options and reasons into the notes from the options\' pros and cons; nothing is picked', async () => {
    const r = await rig({ recommend: JSON.stringify({ options: ['o2', 'o7'], reasons: ['One file is enough for a team tracker.'] }) });
    const db = r.by(await r.read(), 'Which database and host should it use?');
    await r.store.table('contextNotes').put({ name: db.name, plan: r.run, notes: { v: 1, question: { repercussions: [], attachments: [], compares: [], knobs: [], options: [{ option: 'o2', pros: ['Nothing to run'], cons: [], repercussions: [], attachments: [] }] }, updatedAt: 1, by: ALICE }, updatedAt: 1 });
    const result = await r.use(db.name, { knob: 'recommend' });
    expect(result.notes.recommendation).toMatchObject({ options: ['o2'], reasons: ['One file is enough for a team tracker.'], model: 'meta-model' });
    expect(result.message).toBe('Recommended: SQLite.');
    expect(r.chat.asked.at(-1)).toContain('pros: Nothing to run');
    expect(r.by(result.plan, 'Which database and host should it use?').picked).toEqual([]);
    // the option notes it read are kept
    expect(result.notes.options[0]?.pros).toEqual(['Nothing to run']);
    const undone = await r.use(db.name, { knob: 'undo' });
    expect(undone.notes.recommendation).toBeUndefined();
    expect(undone.notes.options[0]?.pros).toEqual(['Nothing to run']);
  });

  it('research: gives the plan\'s last research focused on the question, changing nothing', async () => {
    const r = await rig();
    const who = r.by(await r.read(), 'Who will use it?');
    const none = await r.use(who.name, { knob: 'research' });
    expect(none.research).toBeUndefined();
    const research = r.planRuns.add(QualifiedName.parse('hub/ctx_plan_research'), { run: r.run, sources: { context: 'all' }, systems: [{ system: 'web' }], target: 'shared', guidance: 'Check prices.', focus: 'hub/plan.q-other' }, {});
    await r.plans.updatePlan(r.run, ALICE, (plan) => ({ ...plan, research: [{ run: research.id, status: 'done', cost: 0, time: 0, questions: [] }] }));
    const result = await r.use(who.name, { knob: 'research' });
    expect(result.research).toEqual({ run: r.run, sources: { context: 'all' }, systems: [{ system: 'web' }], target: 'shared', guidance: 'Check prices.', focus: who.name });
    expect(result.notes.knobs).toEqual([]);
  });

  it('refuses an answered question, one not in the plan, and undo with nothing to undo', async () => {
    const r = await rig();
    const who = r.by(await r.read(), 'Who will use it?');
    await expect(r.use(who.name, { knob: 'undo' })).rejects.toThrow(/no knob/);
    await r.plans.answer({ run: r.run, answers: [{ question: who.name, picked: ['o1'] }] }, { actor: ALICE });
    await expect(r.use(who.name, { knob: 'park' })).rejects.toThrow(/answered/);
    await expect(r.use('hub/plan.q-nothere', { knob: 'park' })).rejects.toThrow(/not a question of this plan/);
    // a ruled-out question: "Who will use it?" answered, nothing under it; the database's backups ruled out by a pick
    const db = r.by(await r.read(), 'Which database and host should it use?');
    await r.plans.answer({ run: r.run, answers: [{ question: db.name, picked: ['o2'] }] }, { actor: ALICE });
    await expect(r.use(r.by(await r.read(), 'How will backups be taken?').name, { knob: 'recommend' })).rejects.toThrow(/ruled out/);
  });
});

describe('the model a plan asks for', () => {
  it('is used when the hub offers it, and refused with why when it doesn\'t', async () => {
    const r = await rig();
    expect(await r.plans.model(PICKED_PLAN_MODEL.model)).toEqual(PICKED_PLAN_MODEL);
    expect(await r.plans.checkModel(undefined)).toEqual([]);
    expect(await r.plans.checkModel(PICKED_PLAN_MODEL.model)).toEqual([]);
    expect(await r.plans.checkModel('nope')).toEqual([{ path: 'model', message: 'the hub has no model or model category nope' }]);
    const run = r.planRuns.add(PLAN_FN, { description: 'Paint the shed.', model: 'nope' });
    await expect(r.plans.plan({ description: 'Paint the shed.', model: 'nope' }, { actor: ALICE }, { run: run.id, signal: signal() })).rejects.toThrow(/model asked for can't plan/);
    await expect(r.plans.expand({ run: r.run, model: 'nope' }, { actor: ALICE }, { run: run.id, signal: signal() })).rejects.toThrow(/model asked for can't plan/);
  });
});
