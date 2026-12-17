/**
 * A plan double for the web's tests and the mock hub: one sample plan (`samplePlan`, some questions answered, some
 * ruled out, one with no options yet) and the plan endpoints answered the way the hub answers them (the rules are
 * core's: `settlePlan`, `plannedStatus`, `planCounts`, `planMarkdown`).
 */
import {
  ActorId, ContextPlan, planAnswered, planCounts, planMarkdown, plannedStatus, PLAN_LIMIT_DEFAULTS, QualifiedName, RunId, settlePlan,
  type ContextAnswerArgs, type ContextAnswerResult, type ContextPlanGetArgs, type ContextPlansPage, type ContextPlanView, type PlanQuestion,
} from '@fnloom/core';

/** The sample plan's run. */
export const SAMPLE_PLAN_RUN = RunId.parse('run_01JPLANSAMPLE00000000000000');

const q = (local: string): QualifiedName => QualifiedName.parse(`hub/plan.q-${local}`);

/** The sample plan's questions by key. */
export const PLAN_Q = {
  source: q('5a1c0d01'), readers: q('5a1c0d02'), ready: q('5a1c0d03'), often: q('5a1c0d04'), tools: q('5a1c0d05'), layout: q('5a1c0d06'), fails: q('5a1c0d07'),
} as const;

/** A question with what every one has. */
function question(name: QualifiedName, words: string, depth: number, fields: Partial<PlanQuestion> = {}): PlanQuestion {
  return { name, question: words, askedBy: 'person', depth, parents: [], options: [], planned: true, picked: [], status: 'pending_plan', ...fields };
}

/** A plan of seven questions: two answered, two ruled out by those answers, three open (one with no options yet). */
export function samplePlan(now: number, by = ActorId.parse('act_ada')): ContextPlan {
  const questions: PlanQuestion[] = [
    question(PLAN_Q.source, 'Where should the report\'s numbers come from?', 1, {
      askedBy: 'system', options: [
        { id: 'o1', label: 'The spreadsheet as it is', detail: 'Read the shared spreadsheet on a schedule; nothing changes for the team.', raises: [PLAN_Q.often] },
        { id: 'o2', label: 'Each team\'s own tools', detail: 'Pull the numbers from where each team already keeps them.', raises: [PLAN_Q.tools] },
      ],
      picked: ['o1'], text: 'It stays the source for now; we may move off it next year.', answeredBy: by, answeredAt: now - 3_600_000,
    }),
    question(PLAN_Q.readers, 'Who reads the report?', 1, {
      options: [
        { id: 'o1', label: 'Only the team', detail: 'Shared inside the team\'s space.', raises: [] },
        { id: 'o2', label: 'The whole company', detail: 'Published where everyone can open it.', raises: [PLAN_Q.layout] },
      ],
      picked: ['o1'], answeredBy: by, answeredAt: now - 3_000_000,
    }),
    question(PLAN_Q.ready, 'When should the report be ready each week?', 1, {
      options: [
        { id: 'o1', label: 'Monday morning', raises: [] },
        { id: 'o2', label: 'Friday afternoon', raises: [] },
      ],
    }),
    question(PLAN_Q.often, 'How often should the spreadsheet be read?', 2, {
      askedBy: 'system', parents: [{ question: PLAN_Q.source, option: 'o1' }], options: [
        { id: 'o1', label: 'Every hour', raises: [PLAN_Q.fails] },
        { id: 'o2', label: 'Once a day', raises: [PLAN_Q.fails] },
        { id: 'o3', label: 'Only when the report is made', raises: [] },
      ],
    }),
    question(PLAN_Q.tools, 'Which tools does each team keep its numbers in?', 2, { askedBy: 'research', parents: [{ question: PLAN_Q.source, option: 'o2' }], planned: false }),
    question(PLAN_Q.layout, 'Who may change the report\'s layout?', 2, {
      parents: [{ question: PLAN_Q.readers, option: 'o2' }], options: [{ id: 'o1', label: 'Only its owner', raises: [] }, { id: 'o2', label: 'Anyone on the team', raises: [] }],
    }),
    question(PLAN_Q.fails, 'What should happen when reading the spreadsheet fails?', 3, {
      askedBy: 'system', parents: [{ question: PLAN_Q.often, option: 'o1' }, { question: PLAN_Q.often, option: 'o2' }],
      options: [{ id: 'o1', label: 'Try again quietly', raises: [] }, { id: 'o2', label: 'Tell the report\'s owner', raises: [] }], planned: true,
    }),
  ];
  const plan: ContextPlan = {
    description: 'Move the team\'s weekly report from a shared spreadsheet into an app that fills itself in.',
    limits: { ...PLAN_LIMIT_DEFAULTS }, stop: 'complete', cost: 0.084, time: 94_000, startedAt: now - 4_000_000, updatedAt: now - 3_000_000,
    roots: [PLAN_Q.source, PLAN_Q.readers, PLAN_Q.ready], questions, counts: { questions: 0, answered: 0, open: 0, ruledOut: 0, decide: 0 }, revision: 2, staged: [], research: [],
  };
  return settled(plan);
}

/** The crowded plan's run (the mock hub lists it under the sample plan). */
export const CROWDED_PLAN_RUN = RunId.parse('run_01JPLANCROWDED0000000000000');

/**
 * A wide plan whose options have long labels and raise many questions, several shared: the kind of plan a real plan
 * model writes, where edge labels would pile up between the levels if they weren't placed apart.
 */
export function crowdedPlan(now: number): ContextPlan {
  const c = (local: string): QualifiedName => QualifiedName.parse(`hub/plan.q-c0${local}`);
  const [kind, size, hosting, backups, migrate, region, budget, access] = ['000001', '000002', '000003', '000004', '000005', '000006', '000007', '000008'].map(c);
  if (kind === undefined || size === undefined || hosting === undefined || backups === undefined || migrate === undefined || region === undefined || budget === undefined || access === undefined) throw new Error('eight names');
  const questions: PlanQuestion[] = [
    question(kind, 'What kind of database should the web app use?', 1, {
      askedBy: 'system', options: [
        { id: 'o1', label: 'A managed relational database (Postgres or MySQL)', raises: [hosting, backups, migrate, region] },
        { id: 'o2', label: 'An embedded file database such as SQLite', raises: [backups, migrate] },
        { id: 'o3', label: 'A hosted document store', raises: [hosting, region, budget] },
        { id: 'o4', label: 'A spreadsheet the team already shares', raises: [access] },
        { id: 'o5', label: 'Whatever the hosting provider offers by default', raises: [hosting, budget] },
      ],
    }),
    question(size, 'How many people will use the app at the same time?', 1, {
      options: [
        { id: 'o1', label: 'Only the team, under twenty people', raises: [budget] },
        { id: 'o2', label: 'Customers too, hundreds at once', raises: [region, budget, access] },
      ],
    }),
    question(hosting, 'Where should the database be hosted?', 2, {
      parents: [{ question: kind, option: 'o1' }, { question: kind, option: 'o3' }, { question: kind, option: 'o5' }],
      options: [{ id: 'o1', label: 'With the cloud provider the team already pays for', raises: [region] }, { id: 'o2', label: 'On a server in the office', raises: [] }],
    }),
    question(backups, 'How should backups be taken and kept?', 2, { parents: [{ question: kind, option: 'o1' }, { question: kind, option: 'o2' }], planned: false }),
    question(migrate, 'How will existing data be moved into it?', 2, { parents: [{ question: kind, option: 'o1' }, { question: kind, option: 'o2' }], planned: false }),
    question(region, 'Which region must the data stay in?', 2, {
      askedBy: 'research', parents: [{ question: kind, option: 'o1' }, { question: kind, option: 'o3' }, { question: size, option: 'o2' }, { question: hosting, option: 'o1' }], planned: false,
    }),
    question(budget, 'What may the database cost each month?', 2, {
      parents: [{ question: kind, option: 'o3' }, { question: kind, option: 'o5' }, { question: size, option: 'o1' }, { question: size, option: 'o2' }], planned: false,
    }),
    question(access, 'Who may read and change the data?', 2, { parents: [{ question: kind, option: 'o4' }, { question: size, option: 'o2' }], planned: false }),
  ];
  return settled({
    description: 'Choose a database setup for a small team web app.', limits: { ...PLAN_LIMIT_DEFAULTS }, stop: 'open_questions', cost: 0.077, time: 49_000,
    startedAt: now - 9_000_000, updatedAt: now - 8_900_000, roots: [kind, size], questions, counts: { questions: 0, answered: 0, open: 0, ruledOut: 0, decide: 0 }, revision: 0, staged: [], research: [],
  });
}

/** The plan with each question's status and reason from the rules, and its counts. */
export function settled(plan: ContextPlan): ContextPlan {
  const state = settlePlan(plan);
  const questions = plan.questions.map((one): PlanQuestion => {
    const live = state.get(one.name)?.live === true;
    const { statusReason: reason, ...rest } = one;
    const kept = one.reasonEdited === true ? reason : state.get(one.name)?.reason;
    return { ...rest, status: plannedStatus(one, live), ...(live || kept === undefined ? {} : { statusReason: kept }) };
  });
  const next = { ...plan, questions };
  return { ...next, counts: planCounts(next) };
}

/** The plan endpoints over plans kept in memory. */
export class PlanDouble {
  readonly plans = new Map<RunId, { readonly plan: ContextPlan; readonly createdAt: number }>();
  /** Told about every answer (the mock hub updates the plan run's saved result and tells the chat). */
  onChange: (run: RunId, plan: ContextPlan) => void = () => undefined;

  readonly by: ActorId;

  constructor(by: ActorId, now = Date.now(), run: RunId = SAMPLE_PLAN_RUN) {
    this.by = by;
    this.plans.set(run, { plan: samplePlan(now, by), createdAt: now - 4_000_000 });
  }

  list(): ContextPlansPage {
    return {
      items: [...this.plans.entries()].map(([run, { plan, createdAt }]) => ({
        run, description: plan.description, counts: plan.counts, stop: plan.stop, running: false, actor: this.by, createdAt, updatedAt: plan.updatedAt,
      })),
    };
  }

  get(args: ContextPlanGetArgs): ContextPlanView {
    const plan = this.#plan(args.run);
    return { run: args.run, plan, ...(args.format === 'markdown' ? { markdown: planMarkdown(plan) } : {}) };
  }

  answer(args: ContextAnswerArgs, by: ActorId): ContextAnswerResult {
    const before = this.#plan(args.run);
    const plan: ContextPlan = structuredClone(before);
    const skipped: ContextAnswerResult['skipped'] = [];
    for (const answer of args.answers ?? []) {
      const one = plan.questions.find((each) => each.name === answer.question);
      if (one === undefined) { skipped.push({ question: answer.question, reason: 'that question is not in this plan' }); continue; }
      one.picked = one.options.filter((option) => answer.picked.some((pick) => pick === option.id || pick.toLowerCase() === option.label.toLowerCase())).map((option) => option.id);
      const text = (answer.text ?? '').trim();
      if (text === '') delete one.text; else one.text = text;
      if (planAnswered(one)) { one.answeredBy = by; one.answeredAt = Date.now(); }
    }
    for (const given of args.reasons ?? []) {
      const one = plan.questions.find((each) => each.name === given.question);
      if (one !== undefined) { one.statusReason = given.reason; one.reasonEdited = true; }
    }
    const next = { ...settled(plan), revision: plan.revision + 1, updatedAt: Date.now() };
    this.plans.set(args.run, { plan: next, createdAt: this.plans.get(args.run)?.createdAt ?? Date.now() });
    this.onChange(args.run, next);
    const changed = next.questions.filter((one) => before.questions.find((old) => old.name === one.name)?.status !== one.status).map((one) => ({ name: one.name, status: one.status }));
    const deeper = (args.answers ?? []).flatMap((answer) => {
      const one = next.questions.find((each) => each.name === answer.question);
      const unplanned = one?.options.filter((option) => one.picked.includes(option.id)).some((option) => option.raises.some((child) => next.questions.find((each) => each.name === child)?.planned === false));
      return one !== undefined && unplanned === true ? [one.name] : [];
    });
    return { run: args.run, plan: next, changed, deeper, skipped };
  }

  #plan(run: RunId): ContextPlan {
    const kept = this.plans.get(run);
    if (kept === undefined) throw new Error(`there is no plan ${run}`);
    return ContextPlan.parse(kept.plan);
  }
}
