/**
 * `hub/plan`'s planner and plans, with a scripted plan model and decision model: the
 * loop and each of its limits, questions reused across branches and plans, the DAG it builds, what it costs; answering
 * (one and several options, the person's words, re-answering) and what that rules out or brings back; planning deeper
 * and re-planning; and the markdown export.
 */
import { ContextPlan, type ContextPlanView, Json, planMarkdown, QualifiedName, settlePlan, SystemName, type ContextRecord, type PlanQuestion } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { ALICE, BOB, resourcesRig } from '../resources/testing.ts';
import { OPTIONS_INSTRUCTIONS, QUESTIONS_INSTRUCTIONS } from './plan-prompts.ts';
import { normalized, planItemName } from './planner.ts';
import { PLAN_FN, PlanNotReady } from './plans.ts';
import { RuleDecider } from './testing.ts';

const q = (name: string) => QualifiedName.parse(name);
const signal = (): AbortSignal => new AbortController().signal;
const PLAN_MODEL = { model: 'plan-model', provider: 'test' };

/** What the scripted plan model answers: the first questions, and each question's options with what they raise. */
interface Script {
  readonly roots: readonly string[];
  readonly options: Readonly<Record<string, ReadonlyArray<{ readonly label: string; readonly raises?: readonly string[] }>>>;
}

/** The question an options prompt asks about. */
function askedAbout(prompt: string): string {
  const at = prompt.lastIndexOf('The question to write options for:\n');
  return prompt.slice(at + 'The question to write options for:\n'.length).trim();
}

/** A rig with a plan model that answers from `script` and a decision model that says two questions are the same when `same` does. */
async function rig(script: Script, same: (a: string, b: string) => boolean = (a, b) => normalized(a) === normalized(b)) {
  const r = await resourcesRig();
  r.planModel.model = PLAN_MODEL;
  r.planModel.embedder = true;
  r.decisions.decider = new RuleDecider((instructions) => {
    const asked = /New question: (.*)\n/.exec(instructions)?.[1] ?? '';
    const existing = /Question it answers: (.*)\n/.exec(instructions)?.[1] ?? '';
    return same(asked, existing) ? 0.9 : 0.1;
  });
  const answer = (prompt: string): string => {
    if (prompt.includes('list every question')) return JSON.stringify({ questions: script.roots.map((question) => ({ question, askedBy: 'person' })) });
    const options = script.options[askedAbout(prompt)] ?? [];
    return JSON.stringify({ options: options.map((option) => ({ label: option.label, detail: `Choose ${option.label}.`, raises: (option.raises ?? []).map((question) => ({ question, askedBy: 'system' })) })) });
  };
  for (let i = 0; i < 400; i += 1) r.chat.answer(answer);
  const plans = r.questions.plans;
  /** Make a plan as a run of hub/plan would, keeping it as the run's result. */
  const make = async (description: string, limits?: Parameters<typeof plans.plan>[0]['limits'], controller = new AbortController()) => {
    const run = r.planRuns.add(PLAN_FN, { description });
    const plan = await plans.plan({ description, ...(limits === undefined ? {} : { limits }) }, { actor: ALICE }, { run: run.id, signal: controller.signal });
    r.planRuns.runs.set(run.id, { ...run, status: 'done', outcome: { status: 'done', result: Json.parse(plan) } });
    return { run: run.id, plan };
  };
  return { ...r, plans, make };
}

const TREE: Script = {
  roots: ['Which database should it use?', 'Who will use it?'],
  options: {
    'Which database should it use?': [{ label: 'Postgres', raises: ['How will backups be taken?', 'Which Postgres host?'] }, { label: 'SQLite', raises: ['How will backups be taken?', 'Where will the file live?'] }],
    'Who will use it?': [{ label: 'Only the team' }, { label: 'Everyone', raises: ['How do people sign in?'] }],
    'How will backups be taken?': [{ label: 'Nightly dumps' }, { label: 'Continuous' }],
    'Which Postgres host?': [{ label: 'Managed' }, { label: 'Our own server' }],
    'Where will the file live?': [{ label: 'On the server' }],
    'How do people sign in?': [{ label: 'Work accounts' }, { label: 'Email links' }],
  },
};

/** One question of a plan by its words. */
function by(plan: { readonly questions: readonly PlanQuestion[] }, words: string): PlanQuestion {
  const found = plan.questions.find((question) => question.question === words);
  if (found === undefined) throw new Error(`no question "${words}"`);
  return found;
}

describe('the plan prompts', () => {
  it('explain the harness, fns, who answers and what happens next, and stay general', () => {
    for (const text of [QUESTIONS_INSTRUCTIONS, OPTIONS_INSTRUCTIONS]) {
      for (const word of ['fns', 'decision tree', 'person', 'system', 'research', 'context']) expect(text).toContain(word);
      expect(text).not.toMatch(/grocer|shopping|tool/i);
    }
    expect(QUESTIONS_INSTRUCTIONS).toContain('the next step looks for an existing answer');
    expect(OPTIONS_INSTRUCTIONS).toContain('options');
  });
});

describe('making a plan', () => {
  it('gives the plan so far, live, while its run writes it, to watch it grow; the plan itself once it is done', async () => {
    const r = await rig(TREE);
    const description = 'Build a tracker for the team.';
    const run = r.planRuns.add(PLAN_FN, { description });
    const seen: Array<Promise<ContextPlanView>> = [];
    const plan = await r.plans.plan({ description }, { actor: ALICE }, { run: run.id, signal: signal(), progress: () => { seen.push(r.plans.get({ run: run.id }, { actor: ALICE })); } });
    const views = await Promise.all(seen);
    expect(views.length).toBeGreaterThan(2);
    expect(views.every((view) => view.live === true && view.run === run.id && view.plan.description === description)).toBe(true);
    // it grows: nothing at first, every question by the last report
    expect(views[0]?.plan.questions).toEqual([]);
    expect(views.at(-1)?.plan.questions.map((question) => question.name).sort()).toEqual(plan.questions.map((question) => question.name).sort());
    expect(views.map((view) => view.plan.counts.questions)).toEqual([...views.map((view) => view.plan.counts.questions)].sort((a, b) => a - b));
    r.planRuns.runs.set(run.id, { ...run, status: 'done', outcome: { status: 'done', result: Json.parse(plan) } });
    const done = await r.plans.get({ run: run.id }, { actor: ALICE });
    expect(done.live).toBeUndefined();
    expect(done.plan.questions).toHaveLength(plan.questions.length);
  });

  it('refuses a plan run that is going without a draft (another hub, or before it started) as still being made', async () => {
    const r = await rig(TREE);
    const run = r.planRuns.add(PLAN_FN, { description: 'A trip' });
    await expect(r.plans.get({ run: run.id }, { actor: ALICE })).rejects.toThrow(/still being made/);
  });

  it('refuses with what is missing while the models it needs are not set', async () => {
    const r = await rig(TREE);
    r.planModel.model = undefined;
    r.planModel.embedder = false;
    await expect(r.make('Build a tracker.')).rejects.toThrow(PlanNotReady);
    await expect(r.plans.model()).rejects.toThrow(/an embedder.*a decision model.*a plan model|an embedder.*a plan model/);
  });

  it('says an embedder comes from a system (ollama, set up from Search meaning), never from a provider under Models', async () => {
    const r = await rig(TREE);
    r.planModel.embedder = false;
    const refused = await r.plans.model().then(() => '', (error: unknown) => (error instanceof Error ? error.message : String(error)));
    expect(refused).toContain('embedders come only from systems, not from the providers under Models');
    expect(refused).toContain('Set up local search');
    expect(refused).toContain('ollama');
    expect(refused).not.toContain('connects one under Models');
  });

  it('builds the DAG breadth first: first questions, options, the questions each option raises, a shared question once', async () => {
    const r = await rig(TREE);
    const { plan } = await r.make('Build a tracker for the team.');
    expect(plan.stop).toBe('complete');
    expect(plan.roots.map((name) => by(plan, 'Which database should it use?').name === name || by(plan, 'Who will use it?').name === name)).toEqual([true, true]);
    const db = by(plan, 'Which database should it use?');
    expect(db.options.map((option) => option.label)).toEqual(['Postgres', 'SQLite']);
    const backups = by(plan, 'How will backups be taken?');
    // raised by both options, kept once, under both
    expect(plan.questions.filter((question) => question.question === 'How will backups be taken?')).toHaveLength(1);
    expect(backups.parents).toEqual([{ question: db.name, option: 'o1' }, { question: db.name, option: 'o2' }]);
    expect(db.options[0]?.raises).toContain(backups.name);
    expect(db.options[1]?.raises).toContain(backups.name);
    expect(backups.depth).toBe(2);
    expect(plan.questions).toHaveLength(6);
    expect(plan.questions.every((question) => question.planned && question.status === 'pending_plan')).toBe(true);
    expect(plan.counts).toEqual({ questions: 6, answered: 0, open: 6, ruledOut: 0, decide: 2 });
    // every question is an open plan item with its options as its content, seen only by plans
    const item = await r.store.table('context').get(db.name);
    expect(item).toMatchObject({ status: 'pending_plan', system: 'hub', decl: { question: 'Which database should it use?' } });
    expect(item?.decl.content).toContain('- Postgres');
    // the options prompt carried the request and the questions above
    const asked = r.chat.asked.find((prompt) => prompt.includes('The question to write options for:\nWhich Postgres host?'));
    expect(asked).toContain('Build a tracker for the team.');
    expect(asked).toContain('Which database should it use? — not answered yet; options: Postgres / SQLite; this branch is for "Postgres"');
    // no sampling settings: a plan model that takes no temperature (Claude Haiku 5.5) would find no endpoint on OpenRouter
    expect(r.chat.requests.length).toBeGreaterThan(0);
    expect(r.chat.requests.every((request) => request.temperature === undefined)).toBe(true);
  });

  it('reuses a question the decision model says is the same, across branches and across plans, and an answered one as known', async () => {
    const script: Script = {
      roots: ['Which database?', 'How is it hosted?'],
      options: {
        'Which database?': [{ label: 'Postgres', raises: ['How are backups taken?'] }],
        'How is it hosted?': [{ label: 'Cloud', raises: ['What is the backup plan?'] }],
        'How are backups taken?': [{ label: 'Nightly' }],
      },
    };
    const synonyms = (a: string, b: string): boolean => normalized(a) === normalized(b) || (/backup/i.test(a) && /backup/i.test(b));
    const r = await rig(script, synonyms);
    // an answer already in context: reused, known, no options written for it
    await r.store.table('context').put(answered('hub/memory.hosting', 'How is it hosted?', 'In the cloud, on the managed service.'));
    const { plan } = await r.make('Build a tracker.');
    const backups = plan.questions.filter((question) => /backup/i.test(question.question));
    expect(backups).toHaveLength(1);
    const hosting = by(plan, 'How is it hosted?');
    expect(hosting).toMatchObject({ name: q('hub/memory.hosting'), known: true, planned: true, options: [] });
    expect(plan.counts.answered).toBe(1);
    // a second plan reuses the open question the first made
    const again = await r.make('Build another tracker.');
    expect(by(again.plan, 'Which database?').name).toBe(by(plan, 'Which database?').name);
  });

  it('never lets an option raise its own question or one above it, by its words or by what the matching finds', async () => {
    const script: Script = {
      roots: ['Which database?'],
      options: {
        // o2 raises its own question; o1 raises a question that the matching says is the same as it
        'Which database?': [{ label: 'Postgres', raises: ['What database should we pick?', 'Which Postgres host?'] }, { label: 'SQLite', raises: ['Which database?'] }],
        // a level down: an option raises the question above it, and its own question
        'Which Postgres host?': [{ label: 'Managed', raises: ['Which database?', 'Which Postgres host?', 'Which region?'] }],
      },
    };
    const same = (a: string, b: string): boolean => normalized(a) === normalized(b) || (/database/i.test(a) && /database/i.test(b));
    const r = await rig(script, same);
    const { plan } = await r.make('Build a tracker.');
    const db = by(plan, 'Which database?');
    const host = by(plan, 'Which Postgres host?');
    expect(db.options.map((option) => option.raises)).toEqual([[host.name], []]);
    expect(host.options[0]?.raises).toEqual([by(plan, 'Which region?').name]);
    expect(db.parents).toEqual([]);
    expect(host.parents).toEqual([{ question: db.name, option: 'o1' }]);
    expect(plan.questions).toHaveLength(3);
  });

  it('tells the plan model an option never raises its own question or one above it', () => {
    expect(OPTIONS_INSTRUCTIONS).toContain('An option never raises the question it answers');
  });

  it('stops at the depth limit and keeps what it left for later', async () => {
    const r = await rig(TREE);
    const { plan } = await r.make('Build a tracker.', { depth: 1 });
    expect(plan.stop).toBe('depth');
    expect(plan.questions.map((question) => question.question).sort()).toEqual(['Which database should it use?', 'Who will use it?']);
    expect(by(plan, 'Which database should it use?').options[0]?.later).toEqual(['How will backups be taken?', 'Which Postgres host?']);
  });

  it('stops at the open-question limit', async () => {
    const r = await rig(TREE);
    const { plan } = await r.make('Build a tracker.', { openQuestions: 3 });
    expect(plan.stop).toBe('open_questions');
    expect(plan.counts.open).toBe(3);
    expect(plan.questions.flatMap((question) => question.options).some((option) => (option.later ?? []).length > 0)).toBe(true);
  });

  it('stops at the cost limit, counting the plan model and the decision model', async () => {
    const r = await rig(TREE);
    r.chat.cost = 0.4;
    const { plan } = await r.make('Build a tracker.', { cost: 1 });
    expect(plan.stop).toBe('cost');
    // the first call (0.4) and two option calls (0.8) reach $1: no third round
    expect(plan.cost).toBeCloseTo(1.2);
    expect(plan.questions.some((question) => !question.planned)).toBe(true);
  });

  it('stops at the time limit', async () => {
    const r = await rig(TREE);
    const answers: string[] = [];
    // each call takes a minute of the rig's clock
    const original = r.chat.chat.bind(r.chat);
    r.chat.chat = (input) => { r.time.now += 60_000; answers.push('x'); return original(input); };
    const { plan } = await r.make('Build a tracker.', { minutes: 2 });
    expect(plan.stop).toBe('time');
    expect(answers.length).toBeLessThan(5);
  });

  it('stops when its run is stopped', async () => {
    const r = await rig(TREE);
    const controller = new AbortController();
    const original = r.chat.chat.bind(r.chat);
    r.chat.chat = (input) => { if (r.chat.asked.length >= 2) controller.abort(); return original(input); };
    const { plan } = await r.make('Build a tracker.', undefined, controller);
    expect(plan.stop).toBe('stopped');
  });
});

describe('answering a plan', () => {
  it('makes an answer active with the picks marked and the person\'s words, and rules out what sits only under options not picked', async () => {
    const r = await rig(TREE);
    const { run, plan } = await r.make('Build a tracker.');
    const db = by(plan, 'Which database should it use?');
    const done = await r.plans.answer({ run, answers: [{ question: db.name, picked: ['Postgres'], text: 'We already run it.' }] }, { actor: BOB });
    const item = await r.store.table('context').get(db.name);
    expect(item?.status).toBe('active');
    expect(item?.decl.content).toBe('Picked: Postgres\n\nWe already run it.\n\nOptions:\n- [x] Postgres: Choose Postgres.\n- [ ] SQLite: Choose SQLite.');
    const file = by(done.plan, 'Where will the file live?');
    expect(file).toMatchObject({ status: 'not_applicable', statusReason: 'You chose "Postgres" for \'Which database should it use?\'' });
    expect((await r.store.table('context').get(file.name))).toMatchObject({ status: 'not_applicable', statusReason: 'You chose "Postgres" for \'Which database should it use?\'' });
    // shared with the picked option: still in play
    expect(by(done.plan, 'How will backups be taken?').status).toBe('pending_plan');
    expect(done.plan.counts).toEqual({ questions: 6, answered: 1, open: 4, ruledOut: 1, decide: 3 });
    expect(done.changed).toEqual(expect.arrayContaining([{ name: db.name, status: 'active' }, { name: file.name, status: 'not_applicable' }]));
    // the run's saved result is the plan now, changed by the person who answered
    expect(r.planRuns.updates).toEqual([{ run, by: BOB }]);
    const outcome = r.planRuns.runs.get(run)?.outcome;
    const saved = ContextPlan.parse(outcome?.status === 'done' ? outcome.result : undefined);
    expect(saved.revision).toBe(1);
    expect(by(saved, 'Which database should it use?').picked).toEqual(['o1']);
  });

  it('rules out a first question that options raise too, once no option raising it is still open', async () => {
    const script: Script = {
      roots: ['What is the garden for?', 'Which vegetables does the family like?', 'How big is the yard?'],
      options: {
        // the first pass asked about vegetables, and the food option raises it again: it depends on that option
        'What is the garden for?': [{ label: 'Food', raises: ['Which vegetables does the family like?'] }, { label: 'Teaching the children' }, { label: 'Both', raises: ['Which vegetables does the family like?'] }],
        'Which vegetables does the family like?': [{ label: 'Tomatoes', raises: ['How are tomatoes staked?'] }],
        'How big is the yard?': [{ label: 'Small' }],
        'How are tomatoes staked?': [{ label: 'Cages' }],
      },
    };
    const r = await rig(script);
    const { run, plan } = await r.make('Plan a small vegetable garden.');
    const goal = by(plan, 'What is the garden for?');
    const veg = by(plan, 'Which vegetables does the family like?');
    // a first question still, and raised by two options
    expect(plan.roots).toContain(veg.name);
    expect(veg.parents).toEqual([{ question: goal.name, option: 'o1' }, { question: goal.name, option: 'o3' }]);
    expect(plan.counts.ruledOut).toBe(0);
    // picking an option that raises it keeps it
    const food = await r.plans.answer({ run, answers: [{ question: goal.name, picked: ['Food'] }] }, { actor: BOB });
    expect(by(food.plan, veg.question).status).toBe('pending_plan');
    // picking only an option that doesn't rules it out, and what sits under it, with the reason
    const teach = await r.plans.answer({ run, answers: [{ question: goal.name, picked: ['Teaching the children'] }] }, { actor: BOB });
    expect(by(teach.plan, veg.question)).toMatchObject({ status: 'not_applicable', statusReason: 'You chose "Teaching the children" for \'What is the garden for?\'' });
    expect(by(teach.plan, 'How are tomatoes staked?').status).toBe('not_applicable');
    // a first question no option raises stays in play
    expect(by(teach.plan, 'How big is the yard?').status).toBe('pending_plan');
    expect(teach.plan.counts.ruledOut).toBe(2);
  });

  it('keeps questions that raise each other in play while nothing is decided', () => {
    const a = q('hub/plan.q-aaaaaaaa');
    const b = q('hub/plan.q-bbbbbbbb');
    const question = (name: QualifiedName, words: string, raises: QualifiedName[], parents: PlanQuestion['parents'], picked: string[] = []): PlanQuestion => ({
      name, question: words, askedBy: 'person', depth: 1, parents, options: [{ id: 'o1', label: 'Yes', raises }, { id: 'o2', label: 'No', raises: [] }], planned: true, picked, status: 'pending_plan',
    });
    const open = settlePlan({ roots: [a], questions: [question(a, 'A?', [b], [{ question: b, option: 'o1' }]), question(b, 'B?', [a], [{ question: a, option: 'o1' }])] });
    expect([open.get(a)?.live, open.get(b)?.live]).toEqual([true, true]);
    // B answered No: A, a first question only B's Yes raised, goes, and B under it with it
    const closed = settlePlan({ roots: [a], questions: [question(a, 'A?', [b], [{ question: b, option: 'o1' }]), question(b, 'B?', [a], [{ question: a, option: 'o1' }], ['o2'])] });
    expect([closed.get(a)?.live, closed.get(b)?.live]).toEqual([false, false]);
  });

  it('keeps a first question whose raisers were only ruled out, not answered, and says why the cascade went', () => {
    // run 4: answering "How many people?" with an option that raises nothing ruled out the load question, which also
    // raised the budget (a first question), which raised compliance (a first question too)
    const users = q('hub/plan.q-11111111');
    const load = q('hub/plan.q-22222222');
    const budget = q('hub/plan.q-33333333');
    const privacy = q('hub/plan.q-44444444');
    const peak = q('hub/plan.q-55555555');
    const question = (name: QualifiedName, words: string, depth: number, parents: PlanQuestion['parents'], options: PlanQuestion['options'], picked: string[] = []): PlanQuestion => ({
      name, question: words, askedBy: 'system', depth, parents, options, planned: true, picked, status: 'pending_plan',
    });
    const plan = (usersPicked: string[], budgetPicked: string[] = []) => ({
      roots: [users, budget, privacy],
      questions: [
        question(users, 'How many people?', 1, [], [{ id: 'o1', label: 'Thousands', raises: [load, budget] }, { id: 'o4', label: 'Not known yet', raises: [] }], usersPicked),
        question(load, 'What load at peak?', 2, [{ question: users, option: 'o1' }], [{ id: 'o1', label: 'Heavy', raises: [budget, peak] }, { id: 'o2', label: 'Light', raises: [] }]),
        question(budget, 'What is the monthly budget?', 1, [{ question: users, option: 'o1' }, { question: load, option: 'o1' }], [{ id: 'o1', label: 'Small', raises: [] }, { id: 'o4', label: 'Strict', raises: [privacy] }], budgetPicked),
        question(privacy, 'What privacy rules apply?', 1, [{ question: budget, option: 'o4' }], [{ id: 'o1', label: 'None', raises: [] }]),
        question(peak, 'When is the peak?', 3, [{ question: load, option: 'o1' }], [{ id: 'o1', label: 'Mornings', raises: [] }]),
      ],
    });
    const settled = settlePlan(plan(['o4']));
    // the load question sat only under Thousands, and what sits only under it goes with it, with the answer that ruled it out
    expect(settled.get(load)).toEqual({ live: false, reason: 'You chose "Not known yet" for \'How many people?\'' });
    expect(settled.get(peak)).toEqual({ live: false, reason: '\'What load at peak?\' no longer applies: you chose "Not known yet" for \'How many people?\'' });
    // budget: one raiser answered without it, the other only ruled out, so it stays; privacy (raised by budget) too
    expect([settled.get(budget)?.live, settled.get(privacy)?.live]).toEqual([true, true]);
    // once the budget is answered without Strict, privacy (a first question only Strict raised) goes, naming that answer
    expect(settlePlan(plan(['o4'], ['o1'])).get(privacy)).toEqual({ live: false, reason: 'You chose "Small" for \'What is the monthly budget?\'' });
    // re-answering restores: Thousands keeps every question in play
    expect([...settlePlan(plan(['o1'])).values()].every((one) => one.live)).toBe(true);
    expect([...settlePlan(plan([])).values()].every((one) => one.live)).toBe(true);
  });

  it('takes several options, keeps what is under each, and an answer in words only rules nothing out', async () => {
    const r = await rig(TREE);
    const { run, plan } = await r.make('Build a tracker.');
    const db = by(plan, 'Which database should it use?');
    const both = await r.plans.answer({ run, answers: [{ question: db.name, picked: ['o1', 'o2'] }] }, { actor: ALICE });
    expect(both.plan.counts.ruledOut).toBe(0);
    const words = await r.plans.answer({ run, answers: [{ question: db.name, picked: [], text: 'Whatever the host gives us.' }] }, { actor: ALICE });
    expect(words.plan.counts).toMatchObject({ answered: 1, ruledOut: 0 });
    expect((await r.store.table('context').get(db.name))?.decl.content?.split('\n')[0]).toBe('Picked: none of the options');
    // an option it doesn't have is said back; a question not in the plan too
    const wrong = await r.plans.answer({ run, answers: [{ question: db.name, picked: ['Oracle'] }, { question: q('hub/plan.q-00000000'), picked: ['o1'] }] }, { actor: ALICE });
    expect(wrong.skipped.map((one) => one.reason)).toEqual(['it has no option Oracle', 'that question is not in this plan']);
  });

  it('brings back what sits under a new pick when an answer changes, and offers to plan deeper there; clearing restores everything', async () => {
    const r = await rig(TREE);
    const { run, plan } = await r.make('Build a tracker.', { depth: 2 });
    const users = by(plan, 'Who will use it?');
    const signIn = by(plan, 'How do people sign in?');
    const first = await r.plans.answer({ run, answers: [{ question: users.name, picked: ['Only the team'] }, { question: signIn.name, picked: ['Work accounts'] }] }, { actor: ALICE });
    expect(by(first.plan, 'How do people sign in?').status).toBe('not_applicable');
    // answered before it was ruled out: a model may still read it when it asks for ruled-out answers
    expect((await r.store.table('context').get(signIn.name))?.decl.content).toContain('Picked: Work accounts');
    const changed = await r.plans.answer({ run, answers: [{ question: users.name, picked: ['Everyone'] }] }, { actor: ALICE });
    expect(by(changed.plan, 'How do people sign in?').status).toBe('active');
    expect(changed.deeper).toEqual([users.name]);
    const cleared = await r.plans.answer({ run, answers: [{ question: users.name, picked: [] }, { question: signIn.name, picked: [] }] }, { actor: ALICE });
    expect(by(cleared.plan, 'How do people sign in?').status).toBe('pending_plan');
    expect((await r.store.table('context').get(signIn.name))?.status).toBe('pending_plan');
  });

  it('keeps a reason the person wrote for a ruled-out question', async () => {
    const r = await rig(TREE);
    const { run, plan } = await r.make('Build a tracker.');
    const db = by(plan, 'Which database should it use?');
    const file = by(plan, 'Where will the file live?');
    await r.plans.answer({ run, answers: [{ question: db.name, picked: ['Postgres'] }] }, { actor: ALICE });
    const edited = await r.plans.answer({ run, reasons: [{ question: file.name, reason: 'The data lives in Postgres.' }] }, { actor: ALICE });
    expect(by(edited.plan, 'Where will the file live?')).toMatchObject({ statusReason: 'The data lives in Postgres.', reasonEdited: true });
    expect((await r.store.table('context').get(file.name))?.statusReason).toBe('The data lives in Postgres.');
  });

  it('says a question ruled out under a ruled-out one no longer applies, naming the answer, and keeps an edited reason', async () => {
    const script: Script = {
      roots: ['Which database should it use?'],
      options: {
        'Which database should it use?': [{ label: 'Postgres', raises: ['Which Postgres host?'] }, { label: 'SQLite' }],
        'Which Postgres host?': [{ label: 'Managed', raises: ['Which region?'] }],
        'Which region?': [{ label: 'Europe' }],
      },
    };
    const r = await rig(script);
    const { run, plan } = await r.make('Build a tracker.');
    const db = by(plan, 'Which database should it use?');
    const sqlite = await r.plans.answer({ run, answers: [{ question: db.name, picked: ['SQLite'] }] }, { actor: ALICE });
    expect(by(sqlite.plan, 'Which Postgres host?').statusReason).toBe('You chose "SQLite" for \'Which database should it use?\'');
    // the region question was never answered against: it went because the host question did
    const region = by(sqlite.plan, 'Which region?');
    expect(region).toMatchObject({ status: 'not_applicable', statusReason: '\'Which Postgres host?\' no longer applies: you chose "SQLite" for \'Which database should it use?\'' });
    expect((await r.store.table('context').get(region.name))?.statusReason).toBe(region.statusReason);
    // a reason the person wrote stays through later answers
    await r.plans.answer({ run, reasons: [{ question: region.name, reason: 'We host in one place only.' }] }, { actor: ALICE });
    const again = await r.plans.answer({ run, answers: [{ question: db.name, picked: ['SQLite'], text: 'Small for now.' }] }, { actor: ALICE });
    expect(by(again.plan, 'Which region?')).toMatchObject({ status: 'not_applicable', statusReason: 'We host in one place only.' });
  });

  it('never changes an answer that was in context before the plan', async () => {
    const script: Script = { roots: ['How is it hosted?'], options: {} };
    const r = await rig(script);
    await r.store.table('context').put(answered('hub/memory.hosting', 'How is it hosted?', 'In the cloud.'));
    const { run } = await r.make('Build a tracker.');
    const done = await r.plans.answer({ run, answers: [{ question: q('hub/memory.hosting'), picked: [], text: 'On our own server.' }] }, { actor: ALICE });
    expect(done.skipped[0]?.reason).toMatch(/answered in context already/);
    expect((await r.store.table('context').get(q('hub/memory.hosting')))?.decl.content).toBe('In the cloud.');
  });

  it('refuses a run that is not a finished plan', async () => {
    const r = await rig(TREE);
    const other = r.planRuns.add(q('hub/ctx_crawl'), {}, {});
    await expect(r.plans.get({ run: other.id }, { actor: ALICE })).rejects.toMatchObject({ status: 404 });
    const running = r.planRuns.add(PLAN_FN, { description: 'Still going.' });
    await expect(r.plans.answer({ run: running.id, answers: [] }, { actor: ALICE })).rejects.toMatchObject({ status: 409 });
    // the list reads the runs table: a plan still being made is listed with its request
    await r.store.table('runs').put(running);
    const listed = await r.plans.list({}, { actor: BOB });
    expect(listed.items.some((item) => item.run === running.id && item.running && item.description === 'Still going.')).toBe(true);
  });
});

describe('planning deeper', () => {
  it('goes on under one question with limits of its own, adding what a limit kept for later', async () => {
    const r = await rig(TREE);
    const { run, plan } = await r.make('Build a tracker.', { depth: 1 });
    const db = by(plan, 'Which database should it use?');
    const grown = await r.plans.expand({ run, under: db.name, limits: { depth: 1 } }, { actor: ALICE }, { run: r.planRuns.add(q('hub/plan_expand'), {}).id, signal: signal() });
    const names = grown.plan.questions.map((question) => question.question);
    expect(names).toEqual(expect.arrayContaining(['How will backups be taken?', 'Which Postgres host?', 'Where will the file live?']));
    expect(names).not.toContain('How do people sign in?');
    expect(by(grown.plan, 'How will backups be taken?').planned).toBe(true);
    expect(by(grown.plan, 'Which database should it use?').options[0]?.later).toBeUndefined();
    expect(grown.plan.revision).toBe(1);
  });

  it('keeps answers given while it planned', async () => {
    const r = await rig(TREE);
    const { run, plan } = await r.make('Build a tracker.', { depth: 1 });
    const users = by(plan, 'Who will use it?');
    const original = r.chat.chat.bind(r.chat);
    let answeredMeanwhile = false;
    r.chat.chat = async (input) => {
      if (!answeredMeanwhile) { answeredMeanwhile = true; await r.plans.answer({ run, answers: [{ question: users.name, picked: ['Everyone'] }] }, { actor: BOB }); }
      return original(input);
    };
    const grown = await r.plans.expand({ run, under: by(plan, 'Which database should it use?').name, limits: { depth: 1 } }, { actor: ALICE }, { run: r.planRuns.add(q('hub/plan_expand'), {}).id, signal: signal() });
    expect(by(grown.plan, 'Who will use it?').picked).toEqual(['o2']);
    expect(grown.plan.revision).toBe(2);
  });

  it('re-plans: the open questions under a question get their options written again, and what no longer comes up drops out', async () => {
    const script = { roots: TREE.roots, options: { ...TREE.options } };
    const r = await rig(script);
    const { run, plan } = await r.make('Build a tracker.');
    const db = by(plan, 'Which database should it use?');
    await r.plans.answer({ run, answers: [{ question: db.name, picked: ['Postgres'] }] }, { actor: ALICE });
    // the host question now offers something else, raising a new question
    script.options['Which Postgres host?'] = [{ label: 'Managed', raises: ['Which region?'] }];
    const replanned = await r.plans.expand({ run, under: db.name, replan: true, limits: { depth: 2 } }, { actor: ALICE }, { run: r.planRuns.add(q('hub/plan_expand'), {}).id, signal: signal() });
    expect(by(replanned.plan, 'Which Postgres host?').options.map((option) => option.label)).toEqual(['Managed']);
    expect(replanned.plan.questions.map((question) => question.question)).toContain('Which region?');
    expect(by(replanned.plan, 'Which database should it use?').picked).toEqual(['o1']);
  });
});

describe('the markdown export', () => {
  it('has the questions in the tree\'s order, the answers, and what was ruled out and why', async () => {
    const r = await rig(TREE);
    const { run, plan } = await r.make('Build a tracker.');
    await r.plans.answer({ run, answers: [{ question: by(plan, 'Which database should it use?').name, picked: ['Postgres'], text: 'We run it already.' }] }, { actor: ALICE });
    const view = await r.plans.get({ run, format: 'markdown' }, { actor: ALICE });
    const markdown = view.markdown ?? '';
    expect(markdown).toBe(planMarkdown(view.plan));
    expect(markdown).toContain('# Plan: Build a tracker.');
    expect(markdown).toContain('- **Which database should it use?** — **Postgres**');
    expect(markdown).toContain('  > We run it already.');
    expect(markdown).toContain('  - [x] Postgres — Choose Postgres.');
    expect(markdown).toContain('  - [ ] ~~SQLite~~');
    expect(markdown).toContain('- **How will backups be taken?** — _open_');
    expect(markdown).toContain('## Ruled out\n\n- Where will the file live? — You chose "Postgres" for \'Which database should it use?\'');
    expect(markdown.indexOf('Which database')).toBeLessThan(markdown.indexOf('Which Postgres host?'));
  });
});

describe('a plan item', () => {
  it('is named from its words, so the same words are one item', () => {
    expect(planItemName('Which database?')).toBe(planItemName('  which DATABASE ?'));
    expect(planItemName('Which database?')).not.toBe(planItemName('Which host?'));
  });
});

/** An item already answered in context. */
function answered(name: string, question: string, content: string): ContextRecord {
  const slash = name.indexOf('/');
  return {
    name: q(name), system: SystemName.parse(name.slice(0, slash)), status: 'active', stale: false, updatedAt: 1, lastModified: 1, mentions: { context: [], fns: [] },
    decl: { name: name.slice(slash + 1), description: question, question, content, imports: [], fns: [], suggestFns: [], suggest: 'both', visible: 'both', tags: [] },
  };
}
