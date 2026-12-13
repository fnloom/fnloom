/**
 * The tasks system on the mock hub (`mockPages.ts`): a sample project of 26 tasks on two boards (a website relaunch and
 * an office move) with parents, dependencies, a critical path, overdue tasks, tasks assigned to agents and players,
 * claims, a task in review and one failed; types, categories, players and an executor; comments and a history.
 *
 * `tasksRead` answers the pages' quiet reads (`tasks/graph`, `table`, `search`, `get`, `related`, `comments`,
 * `history`, `estimate`, `setup_records`, `setup`) from it, each encoded with the fn's own return type, with the levels,
 * ready, blocked and critical path worked out by the system's own graph code; `tasksInvoked` applies the person's
 * changes (moves, claims, assignments, links, new tasks, comments) so the pages show them when they read again.
 */
import { encodeValue } from '@fnloom/sdk';
import type { Json, ReadFnArgs } from '@fnloom/core';
import {
  defaultSubStatus, isClosed, isListedSubStatus, matchSubStatus, normalRelation, subStatusKey, tasks, tasksTable, TaskGraph, TRANSITIONS, type Assignee, type TaskStyles, type BoardValue, type CategoryValue, type ExecutorValue, type PlayerValue, type Priority,
  type RelationKind, type TaskRow, type TaskState, type TaskTypeValue,
} from '@fnloom/system-tasks';

const FNS = tasks.defs.fns;

/** The sample hub's task styles: renamed and recoloured states, and sub-statuses (one dropped since a task took it). */
const STYLES: TaskStyles = {
  states: [
    { state: 'open', label: 'To do', subStatuses: [{ text: 'Triaged' }, { text: 'Waiting on vendor', color: '#b7791f' }], defaultSubStatus: 'Triaged' },
    { state: 'active', color: '#d06a2c', subStatuses: [{ text: 'Designing', color: '#9a46b5' }, { text: 'Building', color: '#2283a8' }, { text: 'Waiting on vendor', color: '#b7791f' }] },
    { state: 'review', subStatuses: [{ text: 'In QA', color: '#2a9bb5' }, { text: 'With the client' }], defaultSubStatus: 'In QA' },
  ],
  priorities: [{ priority: 'urgent', icon: 'warning' }],
  markers: { overdue: '#e5484d' },
};
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ME = 'act_admin';

/** One sample task, before the graph is worked out. */
interface Sample {
  id: string;
  name: string;
  board: string;
  state: TaskState;
  priority: Priority;
  type?: string;
  categories: string[];
  assignee?: Assignee;
  executor?: string;
  estimate?: number;
  cost?: number;
  start?: number;
  scheduled?: number;
  fields?: Array<{ field: string; value: string | number | boolean }>;
  actual?: number;
  due?: number;
  startedAt?: number;
  doneAt?: number;
  created: number;
  updated: number;
  details?: string;
  reason?: string;
  claimedBy?: string;
  subStatus?: string;
  version: number;
}

const me: Assignee = { kind: 'person', id: ME, name: 'Ada Admin' };
const sam: Assignee = { kind: 'person', id: 'act_sam', name: 'Sam Rivera' };
const builder: Assignee = { kind: 'agent', id: 'code/web_builder', name: 'Web builder' };
const writer: Assignee = { kind: 'agent', id: 'writing/copywriter', name: 'Copywriter' };
const helper: Assignee = { kind: 'claude', id: 'claude/office-helper', name: 'Office helper (Claude Code)' };
const seo: Assignee = { kind: 'player', id: 'rec_player_seo', name: 'Northwind SEO' };
const lawyers: Assignee = { kind: 'player', id: 'rec_player_law', name: 'Hart & Co' };
const fibre: Assignee = { kind: 'player', id: 'rec_player_fibre', name: 'Fibrelink' };

const BOARDS: Array<{ id: string; version: number; role: 'admin' | 'editor' | 'viewer'; value: BoardValue }> = [
  { id: 'rec_board_web', version: 3, role: 'admin', value: { name: 'Website relaunch', description: 'Everything for the January relaunch of the website.', owner: ME, members: [{ actor: 'act_sam', kind: 'person', role: 'editor' }], color: '#4b5fd0', defaultType: 'page', spendCap: 40 } },
  { id: 'rec_board_office', version: 2, role: 'admin', value: { name: 'Office move', description: 'Moving to the new office on the 20th.', owner: ME, members: [], color: '#1d8a62' } },
];
const TYPES: Array<{ id: string; version: number; value: TaskTypeValue }> = [
  {
    id: 'rec_type_page', version: 2, value: {
      key: 'page', label: 'Web page', description: 'A page of the website, designed, written and built.', color: '#4b5fd0', owner: ME, review: 'agents',
      fields: [{ key: 'url', label: 'Address', kind: 'text', docs: 'Where the page lives, such as /pricing.' }, { key: 'size', label: 'Size', kind: 'choice', choices: ['small', 'medium', 'large'], required: true }],
      measures: [{ key: 'words', label: 'Words' }], doneChecks: [{ key: 'live', check: 'The page loads at its address.' }, { key: 'phone', check: 'It reads well on a phone.' }],
      instructions: 'Check the brief first. Build the page, then open it on a phone before saying it is done.',
    },
  },
  { id: 'rec_type_chore', version: 1, value: { key: 'chore', label: 'Chore', description: 'A small job with no special fields.', owner: ME, review: 'never', fields: [], measures: [], doneChecks: [] } },
  // the office board's own type, with a choice field the board can put in columns (`columns=field:room`)
  {
    id: 'rec_type_move', version: 1, value: {
      key: 'move-job', label: 'Move job', description: 'A job for the office move, in the room it is for.', color: '#1d8a62', owner: ME, review: 'never', board: 'rec_board_office',
      fields: [{ key: 'room', label: 'Room', kind: 'choice', choices: ['Kitchen', 'Desks', 'Meeting room', 'Storeroom'], docs: 'The room in the new office it is for.' }],
      measures: [], doneChecks: [],
    },
  },
];
/** The web page type's id: its tasks go to review when completed. */
const PAGE_TYPE = 'rec_type_page';
const CATEGORIES: Array<{ id: string; version: number; value: CategoryValue }> = [
  { id: 'rec_cat_design', version: 1, value: { key: 'design', label: 'Design', color: '#9a46b5', owner: ME } },
  { id: 'rec_cat_content', version: 1, value: { key: 'content', label: 'Content', color: '#1d8a62', owner: ME } },
  { id: 'rec_cat_eng', version: 1, value: { key: 'engineering', label: 'Engineering', color: '#2283a8', owner: ME } },
  { id: 'rec_cat_ops', version: 1, value: { key: 'ops', label: 'Operations', color: '#d06a2c', owner: ME } },
  { id: 'rec_cat_legal', version: 1, value: { key: 'legal', label: 'Legal', color: '#c8414a', owner: ME } },
];
const PLAYERS: Array<{ id: string; version: number; value: PlayerValue }> = [
  { id: 'rec_player_seo', version: 1, value: { name: 'Northwind SEO', about: 'Checks our search titles and links.', contact: 'hello@northwind.example', owner: ME } },
  { id: 'rec_player_law', version: 1, value: { name: 'Hart & Co', about: 'Our lawyers.', contact: 'desk@hart.example', owner: ME } },
  { id: 'rec_player_fibre', version: 1, value: { name: 'Fibrelink', about: 'The internet provider at the new office.', owner: ME } },
];
const EXECUTORS: Array<{ id: string; version: number; value: ExecutorValue }> = [
  { id: 'rec_exec_builder', version: 1, value: { name: 'Web builder', target: { kind: 'fn', fn: 'code/web_builder' }, trigger: 'when-ready', approval: 'once', limits: { spendPerRun: 2, runsPerDay: 20, concurrency: 2 }, enabled: true, board: 'rec_board_web', owner: ME } },
  { id: 'rec_exec_claude', version: 1, value: { name: 'Office helper', target: { kind: 'claude', folder: 'D:/office' }, trigger: 'on-request', approval: 'each', limits: { runsPerDay: 5 }, enabled: false, owner: ME } },
];

/** The project, made around `now` so its dates are always near today. */
function project(now: number): { tasks: Sample[]; relations: Array<{ from: string; kind: RelationKind; to: string }> } {
  // a task names its type and categories by record id (written here by key, for reading)
  const typeId = (key: string | undefined): string | undefined => (key === undefined ? undefined : TYPES.find((one) => one.value.key === key)?.id ?? key);
  const categoryId = (key: string): string => CATEGORIES.find((one) => one.value.key === key)?.id ?? key;
  const t = (id: string, name: string, board: 'web' | 'office', state: TaskState, extra: Partial<Sample> = {}): Sample => {
    const type = typeId(extra.type);
    return {
      id: `rec_t_${id}`, name, board: board === 'web' ? 'rec_board_web' : 'rec_board_office', state, priority: 'normal',
      created: now - 14 * DAY, updated: now - DAY, version: 2, ...extra, categories: (extra.categories ?? []).map(categoryId), ...(type === undefined ? {} : { type }),
    };
  };
  const list: Sample[] = [
    t('launch', 'Relaunch the website', 'web', 'open', { priority: 'high', due: now + 12 * DAY, categories: ['design', 'engineering'], assignee: me, details: 'The new site goes live in January: new pages, new words, and the order form.' }),
    t('brief', 'Write the brief', 'web', 'done', { estimate: 4 * HOUR, actual: 5 * HOUR, assignee: me, categories: ['content'], startedAt: now - 12 * DAY, doneAt: now - 11 * DAY }),
    t('research', 'Interview five customers', 'web', 'done', { estimate: 10 * HOUR, actual: 8 * HOUR, assignee: sam, categories: ['design'], startedAt: now - 12 * DAY, doneAt: now - 8 * DAY }),
    t('design', 'Design the new pages', 'web', 'active', { type: 'page', estimate: 16 * HOUR, actual: 9 * HOUR, assignee: me, categories: ['design'], startedAt: now - 3 * DAY, priority: 'high', claimedBy: ME, subStatus: 'Designing' }),
    t('copy', 'Write the page copy', 'web', 'active', { type: 'page', estimate: 12 * HOUR, assignee: writer, categories: ['content'], startedAt: now - DAY, claimedBy: 'writing/copywriter', subStatus: 'Waiting on vendor' }),
    t('build', 'Build the pages', 'web', 'open', { subStatus: 'Triaged', type: 'page', estimate: 24 * HOUR, assignee: builder, executor: 'rec_exec_builder', categories: ['engineering'], priority: 'high' }),
    t('seo', 'Check the search titles', 'web', 'open', { estimate: 3 * HOUR, assignee: seo, categories: ['content'] }),
    t('form', 'Connect the order form', 'web', 'open', { estimate: 8 * HOUR, assignee: sam, categories: ['engineering'], due: now - 2 * DAY, priority: 'urgent' }),
    t('tests', 'Test on phones and browsers', 'web', 'open', { estimate: 6 * HOUR, categories: ['engineering'] }),
    t('legal', 'Legal review of the terms', 'web', 'review', { subStatus: 'With the client', estimate: 2 * HOUR, assignee: lawyers, categories: ['legal'], due: now + DAY, startedAt: now - 4 * DAY }),
    t('publish', 'Publish the new site', 'web', 'open', { estimate: HOUR, assignee: me, priority: 'urgent', due: now + 10 * DAY, categories: ['engineering'] }),
    t('announce', 'Announce it to customers', 'web', 'open', { estimate: 2 * HOUR, assignee: writer, categories: ['content'], due: now + 12 * DAY, subStatus: 'Waiting on vendor' }),
    t('redirects', 'Redirect the old links', 'web', 'failed', { estimate: 3 * HOUR, assignee: builder, executor: 'rec_exec_builder', categories: ['engineering'], reason: 'The host refused the redirect file: it needs a person to sign in once.', startedAt: now - 2 * DAY }),
    t('stats', 'Set up visitor counts', 'web', 'waiting', { subStatus: 'On hold', estimate: 2 * HOUR, assignee: me, categories: ['engineering'], due: now - DAY, startedAt: now - 5 * DAY }),
    t('icon', 'Draw a new site icon', 'web', 'open', { estimate: HOUR, categories: ['design'], priority: 'low' }),
    t('speed', 'Make the site load faster', 'web', 'cancelled', { categories: ['engineering'], reason: 'Duplicate of "Build the pages".' }),
    t('move', 'Move to the new office', 'office', 'open', { priority: 'high', due: now + 8 * DAY, assignee: me, categories: ['ops'] }),
    t('lease', 'Sign the new lease', 'office', 'done', { estimate: 3 * HOUR, actual: 2 * HOUR, assignee: me, categories: ['legal'], startedAt: now - 10 * DAY, doneAt: now - 9 * DAY }),
    t('movers', 'Book the movers', 'office', 'done', { estimate: HOUR, actual: HOUR, assignee: sam, categories: ['ops'], startedAt: now - 6 * DAY, doneAt: now - 6 * DAY }),
    t('pack', 'Pack the shared kit', 'office', 'active', { type: 'move-job', fields: [{ field: 'room', value: 'Kitchen' }], subStatus: 'Boxing up', estimate: 8 * HOUR, actual: 3 * HOUR, assignee: me, categories: ['ops'], startedAt: now - DAY, claimedBy: ME }),
    t('internet', 'Get the internet installed', 'office', 'waiting', { type: 'move-job', fields: [{ field: 'room', value: 'Meeting room' }], estimate: 2 * HOUR, assignee: fibre, categories: ['ops'], due: now + 2 * DAY }),
    t('desks', 'Order desks and chairs', 'office', 'open', { type: 'move-job', fields: [{ field: 'room', value: 'Desks' }], estimate: 2 * HOUR, assignee: me, categories: ['ops'], due: now + 3 * DAY }),
    t('day', 'Moving day', 'office', 'open', { type: 'move-job', estimate: 8 * HOUR, assignee: sam, categories: ['ops'], due: now + 6 * DAY, priority: 'high' }),
    t('keys', 'Hand back the old keys', 'office', 'open', { type: 'move-job', fields: [{ field: 'room', value: 'Storeroom' }], estimate: HOUR, assignee: me, categories: ['ops'], due: now + 9 * DAY }),
    t('plants', 'Set up a plant watering rota', 'office', 'open', { type: 'move-job', fields: [{ field: 'room', value: 'Kitchen' }], estimate: HOUR, assignee: helper, executor: 'rec_exec_claude', categories: ['ops'], priority: 'low' }),
    t('address', 'Change our address everywhere', 'office', 'open', { estimate: 4 * HOUR, assignee: me, categories: ['ops', 'legal'], due: now - DAY }),
  ];
  const r = (from: string, kind: RelationKind, to: string) => normalRelation({ from: `rec_t_${from}`, kind, to: `rec_t_${to}` });
  const relations = [
    ...['brief', 'research', 'design', 'copy', 'build', 'seo', 'form', 'tests', 'legal', 'publish', 'announce', 'redirects', 'stats', 'icon'].map((c) => r('launch', 'parent', c)),
    r('brief', 'blocks', 'design'), r('research', 'blocks', 'copy'), r('design', 'blocks', 'build'), r('copy', 'blocks', 'build'), r('copy', 'blocks', 'seo'),
    r('design', 'blocks', 'form'), r('build', 'blocks', 'tests'), r('form', 'blocks', 'tests'), r('tests', 'blocks', 'publish'), r('seo', 'blocks', 'publish'),
    r('legal', 'blocks', 'publish'), r('publish', 'blocks', 'announce'), r('redirects', 'related', 'build'), r('speed', 'duplicate', 'build'),
    ...['lease', 'movers', 'pack', 'internet', 'desks', 'day', 'keys', 'plants'].map((c) => r('move', 'parent', c)),
    r('movers', 'blocks', 'pack'), r('pack', 'blocks', 'day'), r('internet', 'blocks', 'day'), r('desks', 'blocks', 'day'), r('day', 'blocks', 'keys'),
    r('address', 'discovered', 'lease'),
  ];
  return { tasks: list, relations };
}

/** A task's type field values: its own, else a web page's sample address and size. */
function fieldsOf(task: Pick<Sample, 'id' | 'type' | 'fields'>): Sample['fields'] {
  if (task.fields !== undefined) { return task.fields; }
  return task.type === PAGE_TYPE ? [{ field: 'url', value: task.id === 'rec_t_design' ? '/pricing' : '/' }, { field: 'size', value: 'large' }] : undefined;
}

/** A comment or a state change kept by the mock. */
interface Note { task: string; id: string; body: string; by: string; byName: string; byKind: 'person' | 'agent'; at: number }
interface Move { task: string; from?: TaskState; to: TaskState; by: string; at: number; note?: string | undefined; run?: string }

/** The mock's tasks: the sample project and what the person changed since. */
class MockTasks {
  readonly now = Date.now();
  readonly tasks: Sample[];
  relations: Array<{ from: string; kind: RelationKind; to: string }>;
  readonly notes: Note[] = [];
  readonly moves: Move[] = [];
  #made = 0;

  constructor() {
    const made = project(this.now);
    this.tasks = made.tasks;
    this.relations = made.relations;
    for (const task of this.tasks) {
      this.moves.push({ task: task.id, to: 'open', by: ME, at: task.created });
      if (task.startedAt !== undefined) { this.moves.push({ task: task.id, from: 'open', to: 'active', by: task.assignee?.kind === 'agent' ? task.assignee.id : ME, at: task.startedAt, note: task.claimedBy === undefined ? undefined : `Claimed by ${task.claimedBy === ME ? 'Ada Admin' : task.assignee?.name ?? task.claimedBy}.` }); }
      if (task.state !== 'open' && task.state !== 'active') { this.moves.push({ task: task.id, from: task.startedAt === undefined ? 'open' : 'active', to: task.state, by: ME, at: task.doneAt ?? task.updated, note: task.reason }); }
    }
    const add = (task: string, body: string, byName: string, byKind: 'person' | 'agent', ago: number) => { this.notes.push({ task: `rec_t_${task}`, id: `rec_note_${String(this.notes.length + 1)}`, body, by: byKind === 'agent' ? 'writing/copywriter' : ME, byName, byKind, at: this.now - ago }); };
    add('design', 'The home page is done; the pricing page needs one more pass.', 'Ada Admin', 'person', 5 * HOUR);
    add('design', 'Sam liked the darker header better.', 'Sam Rivera', 'person', 2 * DAY);
    add('copy', 'Drafted the home and about pages. Waiting on the pricing numbers.', 'Copywriter', 'agent', 3 * HOUR);
    add('redirects', 'The host asks for a one-time sign-in before it takes a redirect file.', 'Web builder', 'agent', DAY);
  }

  /** The graph's view of every task: levels, ready, blocked, the critical path. */
  rows(): TaskRow[] {
    const graph = new TaskGraph(this.tasks.map((task) => ({ id: task.id, state: task.state, name: task.name, estimate: task.estimate, due: task.due })), this.relations.filter((r) => r.kind === 'parent' || r.kind === 'blocks'));
    const { levelOf } = graph.levels();
    const path = graph.criticalPath({ now: this.now, duration: (task) => task.estimate ?? 0 });
    return this.tasks.map((task) => {
      const timing = path.timings.get(task.id);
      const closed = isClosed(task.state);
      const row: TaskRow = {
        id: task.id, name: task.name, state: task.state, board: task.board, priority: task.priority, categories: task.categories,
        created: new Date(task.created), updated: new Date(task.updated), ready: !closed && graph.isReady(task.id), blocked: !closed && graph.isBlocked(task.id),
        critical: !closed && timing?.critical === true, version: task.version,
      };
      if (task.type !== undefined) { row.type = task.type; }
      // its type's field values, as the task page reads them (the board groups by the choice ones)
      const fields = fieldsOf(task);
      if (fields !== undefined) { row.fields = fields; }
      if (task.assignee !== undefined) { row.assignee = task.assignee; }
      if (task.executor !== undefined) { row.executor = task.executor; }
      if (task.subStatus !== undefined) { row.subStatus = task.subStatus; if (!isListedSubStatus(STYLES, task.state, task.subStatus)) { row.subStatusUnlisted = true; } }
      if (task.due !== undefined) { row.due = new Date(task.due); row.dueAllDay = true; }
      if (task.startedAt !== undefined) { row.startedAt = new Date(task.startedAt); }
      if (task.doneAt !== undefined) { row.doneAt = new Date(task.doneAt); }
      if (task.estimate !== undefined) { row.estimate = task.estimate; }
      if (task.actual !== undefined) { row.actual = task.actual; }
      const level = levelOf.get(task.id);
      if (!closed && level !== undefined) { row.level = level; }
      if (!closed && timing !== undefined) { row.es = new Date(timing.es); row.ef = new Date(timing.ef); row.slack = timing.slack; }
      if (task.claimedBy !== undefined && task.state === 'active') { row.claimedBy = task.claimedBy; }
      return row;
    });
  }

  /** The descendants of a task. */
  below(id: string): Set<string> {
    const out = new Set<string>();
    const walk = (at: string) => { for (const r of this.relations) { if (r.kind === 'parent' && r.from === at && !out.has(r.to)) { out.add(r.to); walk(r.to); } } };
    walk(id);
    return out;
  }

  /** The rows the pages' filters keep (`defaultStates`: what a fn shows with no states asked). */
  filtered(args: Record<string, unknown>, defaultStates: readonly TaskState[]): TaskRow[] {
    const list = (key: string): string[] | undefined => { const v = args[key]; return Array.isArray(v) ? v.map(String) : undefined; };
    const flag = (key: string): boolean | undefined => { const v = args[key]; return typeof v === 'boolean' ? v : undefined; };
    const text = typeof args['text'] === 'string' ? args['text'].toLowerCase() : undefined;
    const states = list('states') ?? defaultStates;
    const under = typeof args['parent'] === 'string' ? this.below(args['parent']) : undefined;
    const assignee = typeof args['assignee'] === 'object' && args['assignee'] !== null ? args['assignee'] as { me?: boolean; kind?: string; id?: string } : undefined; // eslint-disable-line @typescript-eslint/consistent-type-assertions -- the fn's own args
    const when = (key: string) => { const v = args[key]; return typeof v === 'string' ? new Date(v).getTime() : undefined; };
    const before = when('dueBefore'); const after = when('dueAfter');
    return this.rows().filter((row) => {
      if (typeof args['board'] === 'string' && row.board !== args['board']) { return false; }
      if (under !== undefined && !under.has(row.id)) { return false; }
      if (text !== undefined && !row.name.toLowerCase().includes(text)) { return false; }
      if (!states.includes(row.state)) { return false; }
      const types = list('types'); if (types !== undefined && !types.includes(row.type ?? '')) { return false; }
      const cats = list('categories'); if (cats !== undefined && !cats.some((c) => row.categories.includes(c))) { return false; }
      const prios = list('priorities'); if (prios !== undefined && !prios.includes(row.priority)) { return false; }
      const subs = list('subStatuses'); if (subs !== undefined && !subs.some((s) => subStatusKey(s) === subStatusKey(row.subStatus))) { return false; }
      if (assignee?.me === true && !(row.assignee?.kind === 'person' && row.assignee.id === ME)) { return false; }
      if (assignee?.kind !== undefined && row.assignee?.kind !== assignee.kind) { return false; }
      if (assignee?.id !== undefined && row.assignee?.id !== assignee.id) { return false; }
      if (args['unassigned'] === true && row.assignee !== undefined) { return false; }
      if (before !== undefined && (row.due === undefined || row.due.getTime() >= before)) { return false; }
      if (after !== undefined && (row.due === undefined || row.due.getTime() < after)) { return false; }
      const ready = flag('ready'); if (ready !== undefined && row.ready !== ready) { return false; }
      const blocked = flag('blocked'); if (blocked !== undefined && row.blocked !== blocked) { return false; }
      const critical = flag('critical'); if (critical !== undefined && row.critical !== critical) { return false; }
      return true;
    });
  }

  task(id: string): Sample | undefined {
    return this.tasks.find((task) => task.id === id);
  }

  /** Apply one of the person's changes. */
  apply(fn: string, args: Record<string, unknown>): void {
    const id = typeof args['task'] === 'string' ? args['task'] : '';
    const task = this.task(id);
    const move = (to: TaskState, note?: string) => {
      if (task === undefined || !TRANSITIONS[task.state].includes(to)) { return; }
      this.moves.push({ task: task.id, from: task.state, to, by: ME, at: Date.now(), ...(note === undefined ? {} : { note }) });
      task.state = to; task.version += 1; task.updated = Date.now();
      const fresh = defaultSubStatus(STYLES, to); if (fresh === undefined) { delete task.subStatus; } else { task.subStatus = fresh; }
      if (to === 'active') { task.startedAt ??= Date.now(); }
      if (to === 'done') { task.doneAt = Date.now(); delete task.claimedBy; }
      if (to !== 'active') { delete task.claimedBy; }
    };
    switch (fn) {
      case 'tasks/set_state': move(args['state'] as TaskState, typeof args['note'] === 'string' ? args['note'] : undefined); break; // eslint-disable-line @typescript-eslint/consistent-type-assertions -- the fn's own args
      case 'tasks/start': move('active'); break;
      case 'tasks/claim': move('active'); if (task !== undefined) { task.claimedBy = ME; } break;
      case 'tasks/complete': move(task?.type === PAGE_TYPE ? 'review' : 'done'); break;
      case 'tasks/cancel': move('cancelled', typeof args['reason'] === 'string' ? args['reason'] : undefined); break;
      case 'tasks/fail': move('failed', typeof args['reason'] === 'string' ? args['reason'] : undefined); if (task !== undefined && typeof args['reason'] === 'string') { task.reason = args['reason']; } break;
      case 'tasks/set_sub_status': if (task !== undefined) { const text = typeof args['subStatus'] === 'string' ? matchSubStatus(STYLES, task.state, args['subStatus']) : undefined; if (text === undefined) { delete task.subStatus; } else { task.subStatus = text; } task.version += 1; } break;
      case 'tasks/comment': if (task !== undefined) { this.notes.push({ task: task.id, id: `rec_note_${String(this.notes.length + 1)}`, body: String(args['body']), by: ME, byName: 'Ada Admin', byKind: 'person', at: Date.now() }); } break;
      case 'tasks/relate': this.relations.push(normalRelation({ from: String(args['from']), kind: args['kind'] as RelationKind, to: String(args['to']) })); break; // eslint-disable-line @typescript-eslint/consistent-type-assertions -- the fn's own args
      case 'tasks/unrelate': {
        const gone = normalRelation({ from: String(args['from']), kind: args['kind'] as RelationKind, to: String(args['to']) }); // eslint-disable-line @typescript-eslint/consistent-type-assertions -- the fn's own args
        this.relations = this.relations.filter((r) => !(r.from === gone.from && r.to === gone.to && r.kind === gone.kind));
        break;
      }
      case 'tasks/update': {
        for (const change of Array.isArray(args['tasks']) ? args['tasks'] as Array<Record<string, unknown>> : []) { // eslint-disable-line @typescript-eslint/consistent-type-assertions -- the fn's own args
          const one = this.task(String(change['id']));
          if (one === undefined) { continue; }
          if (typeof change['name'] === 'string') { one.name = change['name']; }
          if (typeof change['priority'] === 'string') { one.priority = change['priority'] as Priority; } // eslint-disable-line @typescript-eslint/consistent-type-assertions -- the fn's own args
          const when = (value: unknown, allDay: string): number | undefined => (typeof value !== 'string' ? undefined : new Date(value.length === 10 ? `${value}${allDay}` : value).getTime());
          const due = when(change['due'], 'T23:59'); if (due !== undefined) { one.due = due; }
          const start = when(change['start'], 'T00:00'); if (start !== undefined) { one.start = start; }
          const scheduled = when(change['scheduled'], 'T09:00'); if (scheduled !== undefined) { one.scheduled = scheduled; }
          if (typeof change['details'] === 'string') { one.details = change['details']; }
          if (typeof change['subStatus'] === 'string') { one.subStatus = matchSubStatus(STYLES, one.state, change['subStatus']) ?? change['subStatus']; }
          if (typeof change['type'] === 'string') { one.type = change['type']; }
          if (typeof change['executor'] === 'string') { one.executor = change['executor']; }
          if (typeof change['board'] === 'string') { one.board = change['board']; }
          if (Array.isArray(change['categories'])) { one.categories = change['categories'].map(String); }
          if (Array.isArray(change['fields'])) { one.fields = change['fields'] as Array<{ field: string; value: string | number | boolean }>; } // eslint-disable-line @typescript-eslint/consistent-type-assertions -- the fn's own args
          const estimate = change['estimate'];
          if (typeof estimate === 'object' && estimate !== null && !Array.isArray(estimate)) {
            const time: unknown = Reflect.get(estimate, 'time'); const cost: unknown = Reflect.get(estimate, 'cost');
            if (typeof time === 'number') { one.estimate = time; } else { delete one.estimate; }
            if (typeof cost === 'number') { one.cost = cost; } else { delete one.cost; }
          }
          if (typeof change['assignee'] === 'object' && change['assignee'] !== null) { one.assignee = change['assignee'] as Assignee; } // eslint-disable-line @typescript-eslint/consistent-type-assertions -- the fn's own args
          const clear = Array.isArray(change['clear']) ? change['clear'].map(String) : [];
          if (clear.includes('assignee')) { delete one.assignee; }
          if (clear.includes('due')) { delete one.due; }
          if (clear.includes('subStatus')) { delete one.subStatus; }
          if (clear.includes('start')) { delete one.start; }
          if (clear.includes('scheduled')) { delete one.scheduled; }
          if (clear.includes('type')) { delete one.type; }
          if (clear.includes('executor')) { delete one.executor; }
          if (clear.includes('details')) { delete one.details; }
          if (clear.includes('estimate')) { delete one.estimate; delete one.cost; }
          if (clear.includes('fields')) { one.fields = []; }
          one.updated = Date.now();
          one.version += 1;
        }
        break;
      }
      case 'tasks/create': {
        for (const item of Array.isArray(args['tasks']) ? args['tasks'] as Array<Record<string, unknown>> : []) { // eslint-disable-line @typescript-eslint/consistent-type-assertions -- the fn's own args
          this.#made += 1;
          const made: Sample = { id: `rec_t_new${String(this.#made)}`, name: String(item['name']), board: typeof item['board'] === 'string' ? item['board'] : 'rec_board_web', state: 'open', priority: 'normal', categories: [], created: Date.now(), updated: Date.now(), version: 1 };
          this.tasks.push(made);
          this.moves.push({ task: made.id, to: 'open', by: ME, at: Date.now() });
          if (typeof item['parent'] === 'string') { this.relations.push({ from: item['parent'], kind: 'parent', to: made.id }); }
        }
        break;
      }
      default: break;
    }
  }
}

/** The executors' runs on some tasks, for their history (`ago`: how long ago each started). */
const EXECUTIONS: Readonly<Record<string, ReadonlyArray<{ executor: string; status: string; trigger: string; spent: number; ago: number; run?: string; note?: string }>>> = {
  rec_t_redirects: [
    { executor: 'rec_exec_builder', status: 'failed', trigger: 'when-ready', spent: 0.42, ago: DAY, run: 'run_01JTASKSREDIRECT', note: 'The host refused the redirect file.' },
    { executor: 'rec_exec_builder', status: 'refused', trigger: 'when-ready', spent: 0, ago: 2 * DAY, note: 'The board was paused.' },
  ],
  rec_t_copy: [{ executor: 'rec_exec_builder', status: 'running', trigger: 'on-request', spent: 0.12, ago: HOUR, run: 'run_01JTASKSCOPYRUN' }],
};

let state: MockTasks | undefined;
/** The mock's tasks, made on first use. */
function mock(): MockTasks {
  state ??= new MockTasks();
  return state;
}

const OPEN_STATES: readonly TaskState[] = ['open', 'active', 'waiting', 'review', 'failed'];
const BUT_DRAFT: readonly TaskState[] = ['open', 'active', 'waiting', 'review', 'failed', 'done', 'cancelled'];

/** A task's relations as the refs its record holds: the child holds its parent, the waiting task its blockers, else `from`. */
function refsOf(id: string, relations: MockTasks['relations']): { parent?: string; waitsFor?: string[]; related?: string[]; duplicateOf?: string; repeatOf?: string; discoveredFrom?: string } {
  const out = (kind: RelationKind) => relations.filter((r) => r.kind === kind && r.from === id).map((r) => r.to);
  const parent = relations.find((r) => r.kind === 'parent' && r.to === id)?.from;
  const waitsFor = relations.filter((r) => r.kind === 'blocks' && r.to === id).map((r) => r.from);
  const [related, [duplicateOf], [repeatOf], [discoveredFrom]] = [out('related'), out('duplicate'), out('repeat'), out('discovered')];
  return {
    ...(parent === undefined ? {} : { parent }), ...(waitsFor.length === 0 ? {} : { waitsFor }), ...(related.length === 0 ? {} : { related }),
    ...(duplicateOf === undefined ? {} : { duplicateOf }), ...(repeatOf === undefined ? {} : { repeatOf }), ...(discoveredFrom === undefined ? {} : { discoveredFrom }),
  };
}

/** A row as `search` and `related` give it. */
function brief(row: TaskRow, all: readonly TaskRow[], relations: MockTasks['relations']) {
  const blockedBy = relations.filter((r) => r.kind === 'blocks' && r.to === row.id).map((r) => r.from).filter((b) => { const s = all.find((x) => x.id === b)?.state; return s !== undefined && !isClosed(s); });
  return {
    id: row.id, name: row.name, state: row.state, board: row.board, priority: row.priority, ready: row.ready, version: row.version,
    ...(row.type === undefined ? {} : { type: row.type }), ...(row.assignee === undefined ? {} : { assignee: row.assignee }), ...(row.due === undefined ? {} : { due: row.due }),
    ...(blockedBy.length === 0 ? {} : { blockedBy }), ...(row.level === undefined ? {} : { level: row.level }), ...(row.critical ? { critical: true } : {}),
    ...(row.claimedBy === undefined ? {} : { claimedBy: row.claimedBy }), ...(row.subStatus === undefined ? {} : { subStatus: row.subStatus }),
  };
}

/** The tasks pages' quiet reads, or undefined for any other read. */
export function tasksRead(read: ReadFnArgs): Json | undefined {
  if (!read.fn.startsWith('tasks/')) { return undefined; }
  const m = mock();
  const args: Record<string, unknown> = read.args;
  const id = typeof args['task'] === 'string' ? args['task'] : '';
  switch (read.fn) {
    case 'tasks/graph': case 'tasks/table': {
      const rows = m.filtered(args, BUT_DRAFT);
      const ids = new Set(rows.map((r) => r.id));
      const relations = m.relations.filter((r) => ids.has(r.from) && ids.has(r.to));
      return read.fn === 'tasks/graph' ? encodeValue(FNS.graph.returns, { tasks: rows, relations, more: false }) : encodeValue(FNS.table.returns, tasksTable(rows, relations, m.now));
    }
    case 'tasks/search': {
      const all = m.rows();
      const rows = m.filtered(args, OPEN_STATES);
      const sort = typeof args['sort'] === 'string' ? args['sort'] : 'urgency';
      const weight = { urgent: 0, high: 1, normal: 2, low: 3, none: 4 } as const;
      const urgency = (row: TaskRow) => (row.critical ? -2 : 0) + weight[row.priority] + (row.due === undefined ? 5 : Math.max(-3, (row.due.getTime() - m.now) / (3 * DAY)));
      rows.sort((a, b) => {
        switch (sort) {
          case 'due': return (a.due?.getTime() ?? Infinity) - (b.due?.getTime() ?? Infinity);
          case 'priority': return weight[a.priority] - weight[b.priority];
          case 'name': return a.name.localeCompare(b.name);
          case 'created': case 'updated': return b.updated.getTime() - a.updated.getTime();
          default: return urgency(a) - urgency(b);
        }
      });
      const offset = Number(args['cursor'] ?? 0) || 0;
      const limit = typeof args['limit'] === 'number' ? args['limit'] : 50;
      const page = rows.slice(offset, offset + limit);
      return encodeValue(FNS.search.returns, { tasks: page.map((row) => brief(row, all, m.relations)), ...(offset + limit < rows.length ? { cursor: String(offset + limit) } : {}) });
    }
    case 'tasks/get': {
      const task = m.task(id);
      const row = m.rows().find((r) => r.id === id);
      if (task === undefined || row === undefined) { return undefined; }
      const open = (ids: string[]) => ids.filter((x) => { const s = m.task(x)?.state; return s !== undefined && !isClosed(s); });
      const value = {
        name: task.name, state: task.state, board: task.board, categories: task.categories, priority: task.priority, createdBy: { actor: ME, by: 'person' as const }, source: { how: task.id === 'rec_t_address' ? 'discovered' as const : 'made' as const },
        ...(task.type === undefined ? {} : { type: task.type }), ...(task.details === undefined ? {} : { details: task.details }), ...(task.reason === undefined ? {} : { reason: task.reason }),
        ...(task.subStatus === undefined ? {} : { subStatus: task.subStatus }),
        ...(task.assignee === undefined ? {} : { assignee: task.assignee }), ...(task.actual === undefined ? {} : { actual: { time: task.actual } }),
        ...(task.estimate === undefined && task.cost === undefined ? {} : { estimate: { ...(task.estimate === undefined ? {} : { time: task.estimate }), ...(task.cost === undefined ? {} : { cost: task.cost }) } }),
        ...(task.start === undefined ? {} : { start: new Date(task.start) }), ...(task.scheduled === undefined ? {} : { scheduled: new Date(task.scheduled) }),
        ...(task.due === undefined ? {} : { due: new Date(task.due), dueAllDay: true }), ...(task.startedAt === undefined ? {} : { startedAt: new Date(task.startedAt) }), ...(task.doneAt === undefined ? {} : { doneAt: new Date(task.doneAt) }),
        ...(fieldsOf(task) === undefined ? {} : { fields: fieldsOf(task) }),
        ...(task.executor === undefined ? {} : { executor: task.executor }), ...(task.id === 'rec_t_redirects' ? { spent: 0.42 } : {}),
        ...refsOf(id, m.relations),
      };
      return encodeValue(FNS.get.returns, {
        view: {
          id, version: task.version, task: value, ready: row.ready,
          blockedBy: open(m.relations.filter((r) => r.kind === 'blocks' && r.to === id).map((r) => r.from)), openChildren: open(m.relations.filter((r) => r.kind === 'parent' && r.from === id).map((r) => r.to)),
          ...(row.level === undefined ? {} : { level: row.level }), ...(row.critical ? { critical: true } : {}), ...(row.slack === undefined ? {} : { slack: row.slack }),
          ...(row.claimedBy === undefined ? {} : { claimedBy: row.claimedBy, claimedUntil: new Date(m.now + 20 * 60_000) }),
          ...(row.subStatusUnlisted === true ? { subStatusUnlisted: true } : {}),
        },
        ...(task.type === undefined ? {} : { type: TYPES.find((t) => t.id === task.type)?.value }),
        ...(task.categories.length === 0 ? {} : { categories: task.categories.flatMap((id) => { const c = CATEGORIES.find((one) => one.id === id); return c === undefined ? [] : [{ id, key: c.value.key, label: c.value.label }]; }) }),
        comments: m.notes.filter((n) => n.task === id).length,
        attachments: id === 'rec_t_design' ? [{ name: 'Pricing page sketch', uri: 'https://example.com/sketch.png' }] : [],
      });
    }
    case 'tasks/related': {
      const all = m.rows();
      const byId = new Map(all.map((r) => [r.id, r]));
      const dirs = Array.isArray(args['directions']) ? args['directions'].map(String) : [];
      const pick = (kind: RelationKind, way: 'up' | 'down' | 'both') => m.relations.filter((r) => r.kind === kind && ((way !== 'down' && r.to === id) || (way !== 'up' && r.from === id))).map((r) => (r.from === id ? r.to : r.from));
      const ways: Record<string, string[]> = {
        parent: pick('parent', 'up'), children: pick('parent', 'down'), dependencies: pick('blocks', 'up'), dependents: pick('blocks', 'down'),
        related: pick('related', 'both'), duplicates: pick('duplicate', 'both'), repeats: pick('repeat', 'both'), discovered: pick('discovered', 'both'),
      };
      return encodeValue(FNS.related.returns, { groups: dirs.flatMap((d) => (ways[d] === undefined ? [] : [{ direction: d as 'parent', tasks: (ways[d] ?? []).flatMap((x) => { const row = byId.get(x); return row === undefined ? [] : [brief(row, all, m.relations)]; }) }])) }); // eslint-disable-line @typescript-eslint/consistent-type-assertions -- one of DIRECTIONS
    }
    case 'tasks/comments':
      return encodeValue(FNS.comments.returns, { comments: m.notes.filter((n) => n.task === id).sort((a, b) => b.at - a.at).map((n) => ({ id: n.id, body: n.body, by: n.by, byName: n.byName, byKind: n.byKind, at: new Date(n.at) })) });
    case 'tasks/history':
      return encodeValue(FNS.history.returns, {
        transitions: m.moves.filter((t) => t.task === id).sort((a, b) => a.at - b.at).map((t) => ({ ...(t.from === undefined ? {} : { from: t.from }), to: t.to, by: t.by, at: new Date(t.at), ...(t.note === undefined ? {} : { note: t.note }) })),
        runs: id === 'rec_t_redirects' ? [{ run: 'run_01JTASKSREDIRECT', costAtStart: 0 }] : [], spent: id === 'rec_t_redirects' ? 0.42 : 0,
        executions: (EXECUTIONS[id] ?? []).map((e) => ({ ...e, started: new Date(m.now - e.ago), ...(e.status === 'running' ? {} : { ended: new Date(m.now - e.ago + 20 * 60_000) }) })),
        ...(id === 'rec_t_plants' ? { series: { id: 'ser_plants', name: 'Water the office plants', anchor: 'calendar', stopped: false } } : {}),
      });
    case 'tasks/repeats':
      return encodeValue(FNS.repeats.returns, { series: [
        { id: 'ser_plants', name: 'Water the office plants', board: 'rec_board_office', anchor: 'calendar', made: 6, skipped: 1, lastTask: 'rec_t_plants', lastNote: 'Skipped on Dec 8: the last one was still open.', schedule: 'schedule/water_plants', stopped: false },
        { id: 'ser_backup', name: 'Check the website backup', board: 'rec_board_web', anchor: 'after-done', made: 3, skipped: 0, condition: 'only on working days', stopped: false },
      ] });
    case 'tasks/estimate':
      return encodeValue(FNS.estimate.returns, { suggestions: [{ measure: 'time', value: 6 * HOUR, low: 4 * HOUR, high: 9 * HOUR, how: 'actuals', basedOn: 7, similar: [] }, { measure: 'cost', how: 'none', basedOn: 0, similar: [] }] });
    case 'tasks/setup_records':
      return encodeValue(FNS.setup_records.returns, { boards: BOARDS, types: TYPES, categories: CATEGORIES, players: PLAYERS, executors: EXECUTORS, styles: STYLES });
    default:
      return undefined;
  }
}

/** Apply a fn the person ran from a tasks page (a move, a claim, a link, a new task) to the mock's tasks. */
export function tasksInvoked(fn: string, args: Json): void {
  if (!fn.startsWith('tasks/') || typeof args !== 'object' || args === null || Array.isArray(args)) { return; }
  mock().apply(fn, args);
}
