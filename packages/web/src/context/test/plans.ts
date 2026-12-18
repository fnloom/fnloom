/**
 * A plan double for the web's tests and the mock hub: one sample plan (`samplePlan`, some questions answered, some
 * ruled out, one with no options yet, and context its research staged of every class) and the plan endpoints answered
 * the way the hub answers them (the rules are core's: `settlePlan`, `plannedStatus`, `planCounts`, `planMarkdown`),
 * with approving its staged context and a search within it, simply. Its people-only notes (why, pros and cons, pictures,
 * a comparison, a recommendation, staged items' quotes) and the viewer's knobs are answered the same way, the knobs'
 * model replaced by fixed words.
 */
import {
  ActorId, ContextPlan, defaultApproveChoice, InstanceName, planAnswered, planCounts, planMarkdown, plannedStatus, PLAN_LIMIT_DEFAULTS, QualifiedName, RunId, settlePlan, SystemName,
  type ContextAnswerArgs, type ContextAnswerResult, type ContextPlanGetArgs, type ContextPlansPage, type ContextPlanView, type FnSearchHit, type FnSearchPage, type FnSearchQuery,
  PlanAgentDef, PlanResearchArgs, PlanResearchChoices, type ApprovalPreview, type PlanAgentView, type SetPlanAgentArgs,
  type PlanApproveArgs, type PlanApproveChoice, type PlanApproveResult, type PlanQuestion, type PlanStaged, type PlanStagedState,
  PlanKnobResult, QuestionNotes, type KnobUse, type PlanKnobArgs, type PlanNotesView, type StagedNotes,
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
    roots: [PLAN_Q.source, PLAN_Q.readers, PLAN_Q.ready], questions, counts: { questions: 0, answered: 0, open: 0, ruledOut: 0, decide: 0 }, revision: 2,
    staged: sampleStaged(now), research: [{ run: RESEARCH, status: 'done', cost: 0.21, time: 312_000, summary: 'Found the read quota, the update day, a new owner and the report format.', questions: [] }], target: 'shared',
  };
  return settled(plan);
}

/** A research of the sample plan as a chat asks for it: the web and one machine's files, staged into the person's own group. */
export function RESEARCH_ARGS(run: RunId): PlanResearchArgs {
  return PlanResearchArgs.parse({ run, guidance: 'Check the spreadsheet API\'s limits and what our report folder says.', sources: { context: 'all' }, systems: [{ system: 'web' }, { system: 'fs', instances: ['laptop'] }], target: 'people/act_ada', limits: { minutes: 10, cost: 1.5, perSource: { web: { calls: 40 } } } });
}

/** The hub's card for that research. */
export const RESEARCH_PREVIEW: ApprovalPreview = {
  title: 'Research this plan?', irreversible: false,
  parts: [
    { type: 'text', text: 'Research: the whole plan "Move the team\'s weekly report from a shared spreadsheet into an app that fills itself in.".' },
    { type: 'text', text: 'Reads with: web (3 read fns); fs (6 read fns on laptop). It only reads: nothing outside the plan changes.' },
    { type: 'text', text: 'Searches: all the context you can see.' },
    { type: 'text', text: 'Stages into: People › Ada.' },
    { type: 'text', text: 'Up to 10 min, $1.50, 30 staged items, 20 new questions; web ≤ 40 calls.' },
  ],
};

/** What the research form offers in the doubles: the web and one machine's files, with the default limits. */
export function sampleChoices(): PlanResearchChoices {
  const def = PlanAgentDef.parse({});
  return PlanResearchChoices.parse({
    systems: [
      { system: 'web', title: 'web', reads: 3, instances: [{ name: 'default', title: 'default', connected: true }] },
      { system: 'fs', title: 'fs', reads: 6, instances: [{ name: 'laptop', title: 'Phil\'s laptop', connected: true }, { name: 'nas', title: 'The NAS', connected: false }] },
    ],
    defaults: def.defaults, ceilings: def.ceilings,
  });
}

/** The sample plan's research run and the web page and file it read. */
const RESEARCH = RunId.parse('run_01JPLANRESEARCH000000000000');
const PAGE_READ = RunId.parse('run_01JPLANPAGEREAD000000000000');
const FILE_READ = RunId.parse('run_01JPLANFILEREAD000000000000');

/** The context the sample plan's research staged, one or two of each class, one staged long ago (its page changed since). */
export const STAGED_Q = {
  schedule: QualifiedName.parse('hub/plan.s-5a1c5e01'), limit: QualifiedName.parse('hub/plan.s-5a1c5e02'), owner: QualifiedName.parse('hub/plan.s-5a1c5e03'),
  format: QualifiedName.parse('hub/plan.s-5a1c5e04'), sheet: QualifiedName.parse('hub/plan.s-5a1c5e05'),
} as const;

/** The existing items the sample plan's staged context matched. */
export const EXISTING_Q = { owner: QualifiedName.parse('memory/report-owner-1f2e'), format: QualifiedName.parse('memory/report-format-3c4d'), sheet: QualifiedName.parse('resource/team-sheet-5e6f') } as const;

function sampleStaged(now: number): PlanStaged[] {
  const page = { type: 'url' as const, url: 'https://support.example.com/sheets/api-limits', title: 'Sheets API limits', fetchedAt: now - 9_000_000, run: PAGE_READ };
  const lines: [number, number] = [12, 30];
  const file = { type: 'file' as const, system: SystemName.parse('fs'), instance: InstanceName.parse('laptop'), path: 'reports/weekly/README.md', lines, run: FILE_READ };
  const one = (name: QualifiedName, title: string, kind: PlanStaged['class'], fields: Partial<PlanStaged> = {}): PlanStaged => ({
    name, title, class: kind, matches: [], informs: [], state: 'staged', stagedAt: now - 3_600_000, research: RESEARCH, sources: [page], ...fields,
  });
  return [
    one(STAGED_Q.schedule, 'The spreadsheet is updated by 9 am on Mondays', 'new', { sources: [file], informs: [PLAN_Q.ready] }),
    one(STAGED_Q.limit, 'The Sheets API allows 300 reads a minute per project', 'new', { stagedAt: now - 9 * 86_400_000 }),
    one(STAGED_Q.owner, 'Dana owns the weekly report now', 'updates', { sources: [file], matches: [{ name: EXISTING_Q.owner, class: 'updates', probability: 0.91 }] }),
    one(STAGED_Q.format, 'The report is sent as a PDF, not a link', 'conflicts', { matches: [{ name: EXISTING_Q.format, class: 'conflicts', probability: 0.87 }] }),
    one(STAGED_Q.sheet, 'The team sheet is called “Weekly numbers”', 'duplicate', { sources: [file], matches: [{ name: EXISTING_Q.sheet, class: 'duplicate', probability: 0.95 }] }),
  ];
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

/** The pictures the sample plan's notes compare (the mock hub's library holds them), and one it shows. */
export const PLAN_PICTURES = { now: 'hub://resources/plans/report-now.svg', next: 'hub://resources/plans/report-next.svg', chart: 'fs://work/art/logo.png' } as const;

/** The sample plan's notes: why its open questions matter, options' pros and cons, pictures, a comparison, a recommendation. */
export function sampleNotes(now: number): Map<QualifiedName, QuestionNotes> {
  const notes = new Map<QualifiedName, QuestionNotes>();
  notes.set(PLAN_Q.ready, QuestionNotes.parse({
    why: 'The day it is ready decides who can act on it the same week.',
    repercussions: ['Monday needs the spreadsheet updated by 9 am, which the team does now.', 'Friday leaves the weekend for corrections nobody makes.'],
    options: [
      { option: 'o1', pros: ['Matches when the spreadsheet is updated', 'Fresh for the Monday meeting'], cons: ['Nothing on Friday to plan the next week with'], repercussions: ['The read must run before 9:30 am'] },
      { option: 'o2', pros: ['The week is complete by then'], cons: ['Late changes on Friday are missed', 'Nobody reads it over the weekend'] },
    ],
    attachments: [
      { kind: 'image', uri: PLAN_PICTURES.chart, title: 'This week\'s chart', caption: 'What the report shows today.' },
      { kind: 'file', uri: 'fs://laptop/reports/weekly/README.md', title: 'README.md', source: { type: 'file', system: 'fs', instance: 'laptop', path: 'reports/weekly/README.md', lines: [12, 30], run: FILE_READ } },
      { kind: 'link', uri: 'https://support.example.com/sheets/api-limits', title: 'Sheets API limits' },
    ],
    compares: [{ before: PLAN_PICTURES.now, after: PLAN_PICTURES.next, beforeLabel: 'Now', afterLabel: 'In the app', caption: 'The report as the team sees it, and as the app would show it.' }],
    recommendation: { options: ['o1'], reasons: ['The spreadsheet is updated by 9 am on Mondays (staged from the team\'s README).', 'The team meets on Monday, so the numbers are read the day they are made.'], model: 'plan-model', at: now - 600_000 },
  }));
  notes.set(PLAN_Q.often, QuestionNotes.parse({ why: 'Reading too often uses the Sheets API\'s read quota; too rarely and the report is stale.', parked: undefined }));
  return notes;
}

/** The sample plan's staged items' notes: their quotes and checks. */
function sampleStagedNotes(now: number): Map<QualifiedName, StagedNotes> {
  const check = (kind: PlanStaged['class'], matches: PlanStaged['matches']): StagedNotes['check'] => ({ class: kind, matches, by: 'decide', model: 'decide-model', at: now - 3_600_000, contentHash: 'h' });
  return new Map<QualifiedName, StagedNotes>([
    [STAGED_Q.schedule, { quotes: ['The sheet is filled in by 9 am every Monday.'], attachments: [], check: check('new', []) }],
    [STAGED_Q.owner, { quotes: ['Dana took the weekly report over in October.'], attachments: [], check: check('updates', [{ name: EXISTING_Q.owner, class: 'updates', probability: 0.91 }]) }],
    [STAGED_Q.format, { quotes: ['Send the report as a PDF attachment.'], attachments: [], check: check('conflicts', [{ name: EXISTING_Q.format, class: 'conflicts', probability: 0.87 }]) }],
    [STAGED_Q.limit, { quotes: ['300 read requests per minute per project.'], attachments: [], check: check('new', []), recheck: { at: now - 60_000, changed: true, diff: '- 300 reads a minute per project\n+ 500 reads a minute per project' } }],
  ]);
}

/** What the items the sample plan's staged context matched say now. */
const MATCHED: Readonly<Record<string, { readonly title: string; readonly question: string; readonly text: string }>> = {
  [EXISTING_Q.owner]: { title: 'Who owns the weekly report', question: 'Who owns the weekly report?', text: 'Sam owns the weekly report and sends it out.' },
  [EXISTING_Q.format]: { title: 'How the report is shared', question: 'How is the weekly report shared?', text: 'The report is shared as a link to the spreadsheet.' },
  [EXISTING_Q.sheet]: { title: 'The team sheet', question: 'What is the team sheet called?', text: 'The team sheet is called Weekly numbers.' },
};

/** What each staged item of the sample plan says. */
const STAGED_TEXT: Readonly<Record<string, { readonly question: string; readonly text: string }>> = {
  [STAGED_Q.schedule]: { question: 'When is the spreadsheet updated?', text: 'The spreadsheet is filled in by 9 am every Monday.' },
  [STAGED_Q.limit]: { question: 'How many reads does the Sheets API allow?', text: 'The Sheets API allows 300 reads a minute per project.' },
  [STAGED_Q.owner]: { question: 'Who owns the weekly report?', text: 'Dana owns the weekly report now; she took it over in October.' },
  [STAGED_Q.format]: { question: 'How is the weekly report shared?', text: 'The report is sent as a PDF attachment, not a link.' },
  [STAGED_Q.sheet]: { question: 'What is the team sheet called?', text: 'The team sheet is called “Weekly numbers”.' },
};

/** The sample plan's summary item, once it is approved. */
export const SAMPLE_SUMMARY = QualifiedName.parse('hub/plan.p-5a1c0d99');

/** The plan endpoints over plans kept in memory. */
export class PlanDouble {
  readonly plans = new Map<RunId, { readonly plan: ContextPlan; readonly createdAt: number }>();
  /** Told about every answer (the mock hub updates the plan run's saved result and tells the chat). */
  onChange: (run: RunId, plan: ContextPlan) => void = () => undefined;
  /** The plan agent's settings, as an admin saved them (none: the defaults). */
  agentDef: PlanAgentDef | undefined;
  agentSavedAt = 0;
  agentVersions = 1;

  readonly by: ActorId;
  /** Each question's notes, and each staged item's. */
  readonly notes: Map<QualifiedName, QuestionNotes>;
  readonly stagedNotes: Map<QualifiedName, StagedNotes>;
  /** The knobs used, by run (for the tests). */
  readonly knobs: PlanKnobArgs[] = [];

  constructor(by: ActorId, now = Date.now(), run: RunId = SAMPLE_PLAN_RUN) {
    this.by = by;
    this.plans.set(run, { plan: samplePlan(now, by), createdAt: now - 4_000_000 });
    this.notes = sampleNotes(now);
    this.stagedNotes = sampleStagedNotes(now);
  }

  /** The `planNotes` endpoint: the plan's questions' notes, its staged items' words and matches, its last research. */
  notesView(run: RunId): PlanNotesView {
    const plan = this.#plan(run);
    return {
      run,
      questions: plan.questions.flatMap((one) => { const found = this.notes.get(one.name); return found === undefined ? [] : [{ question: one.name, notes: found }]; }),
      staged: plan.staged.map((one) => {
        const said = STAGED_TEXT[one.name];
        const notes = this.stagedNotes.get(one.name);
        return {
          name: one.name, text: said?.text ?? one.title, ...(said === undefined ? {} : { question: said.question }), ...(notes === undefined ? {} : { notes }),
          matched: one.matches.flatMap((match) => { const known = MATCHED[match.name]; return known === undefined ? [] : [{ name: match.name, ...known }]; }),
        };
      }),
      research: RESEARCH_ARGS(run),
    };
  }

  /**
   * `hub/plan_knob` as the hub answers it, its model's words fixed: more options adds one, condense merges the last
   * two, break it up makes two questions, simpler words prefix the question, a recommendation names the first option.
   */
  knob(args: PlanKnobArgs, by: ActorId): PlanKnobResult {
    this.knobs.push(args);
    const plan = structuredClone(this.#plan(args.run));
    const one = plan.questions.find((each) => each.name === args.question);
    if (one === undefined) throw new Error(`${args.question} is not a question of this plan`);
    const notes = this.notes.get(one.name) ?? QuestionNotes.parse({});
    const { knobs: used, ...base } = notes;
    if (args.knob === 'research') {
      return PlanKnobResult.parse({ run: args.run, question: one.name, knob: 'research', plan, notes, changed: [], cost: 0, message: 'Research this question.', research: { ...RESEARCH_ARGS(args.run), focus: one.name } });
    }
    if (args.knob === 'undo') {
      const last = used.at(-1);
      if (last === undefined) throw new Error('no knob was used on that question');
      one.question = last.before.question;
      one.options = last.before.options;
      delete one.parked;
      if (last.before.notes?.parked !== undefined) one.parked = last.before.notes.parked.kind;
      if (last.knob === 'break_up') {
        const parts = new Set(one.brokenInto ?? []);
        delete one.brokenInto;
        plan.questions = plan.questions.filter((each) => !parts.has(each.name));
        plan.roots = plan.roots.filter((name) => !parts.has(name));
      }
      const back = QuestionNotes.parse({ ...(last.before.notes ?? {}), knobs: used.slice(0, -1) });
      return this.#knobbed(args, plan, one.name, back, `Undid ${last.knob.replace('_', ' ')}.`, 0);
    }
    const use: KnobUse = { knob: args.knob, by, at: Date.now(), model: 'plan-model', cost: args.knob === 'park' ? 0 : 0.002, before: { question: one.question, options: structuredClone(one.options), notes: base } };
    let next: QuestionNotes = { ...notes, knobs: [...used, use] };
    let message = '';
    const changed: QualifiedName[] = [one.name];
    switch (args.knob) {
      case 'more_options': {
        const id = `o${String(one.options.length + 1)}`;
        one.options = [...one.options, { id, label: 'When the numbers change', detail: 'Ready whenever the spreadsheet changes, any day.', raises: [], later: ['How quickly must a change show?'] }];
        message = '1 more option: When the numbers change.';
        break;
      }
      case 'condense': {
        one.question = one.question.replace(/ each week\?$/, '?').replace(/^When should the report be ready\?$/, 'When is it ready?');
        const [first, ...rest] = one.options;
        if (first !== undefined) one.options = [first, { id: 'o2', label: rest.map((option) => option.label).join(' or ') || 'Later', raises: rest.flatMap((option) => option.raises) }];
        message = `Condensed to ${String(one.options.length)} options.`;
        break;
      }
      case 'break_up': {
        const parts = [
          question(QualifiedName.parse('hub/plan.q-5a1c0d21'), 'Which day should the report be ready?', one.depth, { parents: one.parents, options: [{ id: 'o1', label: 'Monday', raises: [] }, { id: 'o2', label: 'Friday', raises: [] }] }),
          question(QualifiedName.parse('hub/plan.q-5a1c0d22'), 'By what time of day should it be ready?', one.depth, { parents: one.parents, options: [{ id: 'o1', label: 'Before 9 am', raises: [] }, { id: 'o2', label: 'By noon', raises: [] }] }),
        ];
        plan.questions.push(...parts);
        if (plan.roots.includes(one.name)) plan.roots.push(...parts.map((part) => part.name));
        one.brokenInto = parts.map((part) => part.name);
        use.parts = parts.map((part) => ({ name: part.name, existed: false, edges: [], root: plan.roots.includes(part.name) }));
        changed.push(...parts.map((part) => part.name));
        message = `Broken up into ${parts.map((part) => `'${part.question}'`).join(', ')}.`;
        break;
      }
      case 'reword': {
        one.question = `In plain words: ${one.question.charAt(0).toLowerCase()}${one.question.slice(1)}`;
        message = args.options === true ? 'Reworded, with its options.' : 'Reworded.';
        break;
      }
      case 'park': {
        const kind = args.park ?? 'not_now';
        if (kind === 'none') { delete one.parked; const { parked: _gone, ...rest } = next; next = rest; message = 'Back among the decisions to make.'; break; }
        one.parked = kind;
        next = { ...next, parked: { kind, by, at: Date.now(), ...(args.text === undefined ? {} : { note: args.text }) } };
        message = 'Parked: it stays open, out of the decisions to make now.';
        break;
      }
      case 'recommend': {
        const first = one.options[0];
        next = { ...next, recommendation: { options: first === undefined ? [] : [first.id], reasons: ['It matches when the numbers are ready.', 'Nothing else in the plan depends on the other options.'], model: 'plan-model', at: Date.now() } };
        message = `Recommended: ${first?.label ?? 'none'}.`;
        break;
      }
    }
    return this.#knobbed(args, plan, one.name, next, message, use.cost, changed);
  }

  /** Keep what a knob did: the plan settled, the question's notes. */
  #knobbed(args: PlanKnobArgs, plan: ContextPlan, name: QualifiedName, notes: QuestionNotes, message: string, cost: number, changed: QualifiedName[] = [name]): PlanKnobResult {
    const next = { ...settled(plan), revision: plan.revision + 1, updatedAt: Date.now() };
    this.plans.set(args.run, { plan: next, createdAt: this.plans.get(args.run)?.createdAt ?? Date.now() });
    this.notes.set(name, notes);
    this.onChange(args.run, next);
    return PlanKnobResult.parse({ run: args.run, question: name, knob: args.knob, plan: next, notes, changed, cost, message });
  }

  list(): ContextPlansPage {
    return {
      items: [...this.plans.entries()].map(([run, { plan, createdAt }]) => ({
        run, description: plan.description, counts: plan.counts, stop: plan.stop, running: false, actor: this.by, createdAt, updatedAt: plan.updatedAt,
      })),
    };
  }

  /** What the research form offers. */
  choices(): PlanResearchChoices {
    return sampleChoices();
  }

  /** The plan agent's settings page. */
  agent(): PlanAgentView {
    const defaults = PlanAgentDef.parse({});
    return {
      def: this.agentDef ?? defaults, stored: this.agentDef !== undefined, ...(this.agentDef === undefined ? {} : { setBy: this.by, updatedAt: this.agentSavedAt }),
      base: 'You are the plan agent. You research one plan…', defaults,
      versions: Array.from({ length: this.agentVersions }, (_, index) => ({ version: String(this.agentVersions - index), at: Date.now() - index * 86_400_000 })),
    };
  }

  /** Save the plan agent's settings, or reset them. */
  setAgent(args: SetPlanAgentArgs): PlanAgentView {
    this.agentDef = args.reset === true ? undefined : args.def;
    this.agentSavedAt = Date.now();
    this.agentVersions += 1;
    return this.agent();
  }

  /**
   * Plans still being written, by run: each read gives the plan so far (`live`), two more of its questions each time,
   * as the hub gives a `hub/plan` run's draft while it goes on.
   */
  readonly drafts = new Map<RunId, { readonly plan: ContextPlan; shown: number }>();

  get(args: ContextPlanGetArgs): ContextPlanView {
    const draft = this.drafts.get(args.run);
    if (draft !== undefined) {
      draft.shown = Math.min(draft.plan.questions.length, draft.shown + 2);
      const questions = draft.plan.questions.slice(0, draft.shown);
      const tree = { roots: draft.plan.roots.filter((name) => questions.some((one) => one.name === name)), questions };
      return { run: args.run, plan: { ...draft.plan, ...tree, counts: planCounts(tree) }, live: true };
    }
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

  /**
   * `hub/plan_approve` as the hub answers it, simply: each item decided by its choice (its default when none), the
   * summary item named; an item staged over a week ago and not confirmed waits, flagged as changed.
   */
  approve(args: PlanApproveArgs, by: ActorId): PlanApproveResult {
    const plan = structuredClone(this.#plan(args.run));
    const wanted = new Map<QualifiedName, PlanApproveChoice | undefined>();
    if (args.all !== undefined) for (const item of plan.staged) if (item.state === 'staged' && (args.all === 'all' || item.class === 'new')) wanted.set(item.name, undefined);
    for (const item of args.items ?? []) wanted.set(item.name, item.choice);
    const result: PlanApproveResult = { run: args.run, applied: [], pending: [], rechecked: [], skipped: [], answered: [], planItem: SAMPLE_SUMMARY, links: [] };
    const confirm = new Set(args.confirm ?? []);
    for (const item of plan.staged) {
      if (!wanted.has(item.name) || item.state !== 'staged') continue;
      // staged over a week ago: its page reads differently now, so it waits for the person to confirm it
      if (Date.now() - item.stagedAt > 7 * 86_400_000 && !confirm.has(item.name)) {
        result.rechecked.push({ name: item.name, changed: true, diff: '- 300 reads a minute per project\n+ 500 reads a minute per project', applied: false });
        item.recheck = { at: Date.now(), changed: true };
        continue;
      }
      const choice = wanted.get(item.name) ?? defaultApproveChoice(item.class);
      const state: PlanStagedState = choice === 'add' ? 'added' : choice === 'keep_both' ? 'kept_both' : choice === 'use_new' ? 'replaced_old' : choice === 'keep_old' ? 'kept_old' : 'discarded';
      item.state = state;
      result.applied.push({ name: item.name, title: item.title, choice, state });
    }
    const next = { ...settled(plan), approved: { at: Date.now(), by, item: SAMPLE_SUMMARY }, revision: plan.revision + 1, updatedAt: Date.now() };
    this.plans.set(args.run, { plan: next, createdAt: this.plans.get(args.run)?.createdAt ?? Date.now() });
    this.onChange(args.run, next);
    return result;
  }

  /** A search within a plan (`{ plan }`): its answered questions, its staged and added items, what it relies on and its summary. */
  search(query: FnSearchQuery): FnSearchPage {
    if (query.plan === undefined) return { items: [] };
    const plan = this.#plan(query.plan);
    const hit = (name: QualifiedName, question: string, answer: string | undefined, status?: FnSearchHit['status']): FnSearchHit => ({
      item: 'context', name, system: SystemName.parse(name.split('/')[0] ?? 'hub'), description: question, question, available: true, ...(answer === undefined ? {} : { answer }), ...(status === undefined ? {} : { status }),
    });
    const hits: FnSearchHit[] = [
      ...plan.questions.filter((one) => one.status === 'active').map((one) => hit(one.name, one.question, one.options.filter((option) => one.picked.includes(option.id)).map((option) => option.label).join('; ') || one.text)),
      ...plan.staged.filter((one) => one.state !== 'discarded' && one.state !== 'kept_old').map((one) => hit(one.name, one.title, undefined, one.state === 'staged' ? 'staged' : undefined)),
      ...plan.staged.flatMap((one) => one.matches.filter(() => one.state !== 'replaced_old').map((match) => hit(match.name, `What context had before: ${match.name}`, undefined))),
      ...(plan.approved === undefined ? [] : [hit(plan.approved.item, `What was decided and found for ${plan.description}`, undefined)]),
    ];
    const words = (query.text ?? '').trim().toLowerCase();
    const found = words === '' ? hits : hits.filter((one) => `${one.question ?? ''} ${one.answer ?? ''}`.toLowerCase().includes(words));
    return { items: found.slice(0, query.limit ?? 50) };
  }

  #plan(run: RunId): ContextPlan {
    const kept = this.plans.get(run);
    if (kept === undefined) throw new Error(`there is no plan ${run}`);
    return ContextPlan.parse(kept.plan);
  }
}
