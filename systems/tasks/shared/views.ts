/**
 * The reads the tasks pages draw from (`/s/tasks/...`), declared apart from the task fns so they stay additive:
 *
 * - **`graph`**: the tasks of a scope under the pages' filters, each with what the list, tree, board and graph show
 *   (state, categories, assignee, its type's field values, dates, estimate and actual time, level, ready, blocked,
 *   critical, slack), and every relation between them, so one read draws the tree, the board and the graph.
 * - **`table`**: the same tasks as a `ResultTable` with the columns the widgets timeline's gantt channels bind (`id`,
 *   `depends_on`, `critical`, `progress`, `due`, `parent`), for the Gantt page and for widgets.
 * - **`history`**: a task's state changes (who, when, with what note), and the runs that worked on it.
 * - **`setup_records`**: the boards, types, categories, players and executors the person may use, as whole records
 *   with their versions, for the setup pages' editors (`setup` gives only their names).
 *
 * The filters are the pages' filter bar's, the same words `search` takes; `rollup.ts` works out a parent's progress.
 */
import { ResultTable } from '@fnloom/core';
import { fn, g, ginAs, type Infer } from '@fnloom/sdk';
import { STATE_WORDS, TASK_STATES } from './states.ts';
import { TaskStyles } from './styles.ts';
import {
  Assignee, AssigneeQuery, BoardShape, BOARD_ROLES, CategoryShape, ExecutorShape, FieldValue, Id, KeyOrId, PlayerShape, PriorityType, RelationView, State, TaskTypeShape, When,
} from './types.ts';

/** The most tasks one `graph` or `table` read gives (its `limit` may ask for fewer). */
export const VIEW_MOST = 1_000;
/** How many a page asks for unless told otherwise. */
export const VIEW_DEFAULT = 500;

/** A status's words, the same for one run and a group. */
const phases = (active: string, done: string, failed: string) => ({
  active: { one: active, many: active },
  retry: { one: active, many: active },
  done: { one: done, many: done },
  failed: { one: failed, many: failed },
});

/** The filters the pages' filter bar sets: where to look and what to keep. */
export const ViewFilters = {
  board: g.field(g.optional(Id), { docs: 'Only this board (an id from tasks/setup).' }),
  parent: g.field(g.optional(Id), { docs: 'Only this task\'s descendants (a plan\'s steps).' }),
  text: g.field(g.optional(g.text()), { docs: 'Words or a meaning to look for in names, details and results.' }),
  states: g.field(g.optional(g.list(State)), { docs: `Only these states (default every state but draft). ${TASK_STATES.map((s) => `${s}: ${STATE_WORDS[s]}`).join('; ')}.` }),
  types: g.field(g.optional(g.list(KeyOrId)), { docs: 'Only these task types, by id (the pages\' filter bar gives ids) or key (every type with that key).' }),
  categories: g.field(g.optional(g.list(KeyOrId)), { docs: 'Only tasks with any of these categories, by id or key.' }),
  assignee: g.field(g.optional(AssigneeQuery), { docs: 'Only tasks assigned to this one; `me` for the person.' }),
  unassigned: g.field(g.optional(g.bool()), { docs: 'Only tasks with no assignee.' }),
  priorities: g.field(g.optional(g.list(PriorityType)), { docs: 'Only these priorities.' }),
  dueBefore: g.field(g.optional(When), { docs: 'Due before this.' }),
  dueAfter: g.field(g.optional(When), { docs: 'Due at or after this.' }),
  ready: g.field(g.optional(g.bool()), { docs: 'Only ready (true) or not ready (false) tasks.' }),
  blocked: g.field(g.optional(g.bool()), { docs: 'Only blocked (true) or unblocked (false) tasks.' }),
  critical: g.field(g.optional(g.bool()), { docs: 'Only tasks on the critical path.' }),
  subStatuses: g.field(g.optional(g.list(g.text({ minLength: 1, maxLength: 80 }))), { docs: 'Only tasks with one of these sub-statuses, matched by text under any state (case and spaces don\'t matter).' }),
  limit: g.field(g.optional(g.num({ min: 1, max: VIEW_MOST, whole: true })), { docs: `How many tasks at most (default ${String(VIEW_DEFAULT)}).` }),
};

/** One task as the pages draw it. Times are instants; `estimate`, `actual` and `slack` are milliseconds. */
export const TaskRow = g.obj({
  id: Id,
  name: g.text(),
  state: State,
  /** Its sub-status, as stored (the configured spelling when it was set). */
  subStatus: g.optional(g.text()),
  /** Its state no longer lists its sub-status (the config changed): shown, flagged, until its next state change. */
  subStatusUnlisted: g.optional(g.bool()),
  board: Id,
  priority: PriorityType,
  type: g.field(g.optional(Id), { docs: 'Its task type (a tasks/TaskType record id).' }),
  categories: g.field(g.list(Id), { docs: 'Its categories (tasks/Category record ids).' }),
  assignee: g.optional(Assignee),
  executor: g.field(g.optional(Id), { docs: 'The executor that does its work (a tasks/Executor record id).' }),
  fields: g.field(g.optional(g.list(FieldValue)), { docs: 'Its values of its task type\'s own fields (the board groups by its choice fields).' }),
  due: g.optional(g.timestamp()),
  dueAllDay: g.optional(g.bool()),
  start: g.optional(g.timestamp()),
  scheduled: g.optional(g.timestamp()),
  startedAt: g.optional(g.timestamp()),
  doneAt: g.optional(g.timestamp()),
  created: g.timestamp(),
  updated: g.timestamp(),
  estimate: g.field(g.optional(g.duration()), { docs: 'The estimated time.' }),
  actual: g.field(g.optional(g.duration()), { docs: 'The time it really took, so far.' }),
  spent: g.field(g.optional(g.num({ min: 0 })), { docs: 'What its runs spent, in USD.' }),
  level: g.optional(g.num({ whole: true })),
  ready: g.bool(),
  blocked: g.bool(),
  critical: g.bool(),
  slack: g.optional(g.duration()),
  /** Earliest start and finish, from the critical path's forward pass. */
  es: g.optional(g.timestamp()),
  ef: g.optional(g.timestamp()),
  claimedBy: g.optional(g.text()),
  version: g.num({ whole: true }),
});
export type TaskRow = Infer<typeof TaskRow>;

/** One state change of a task, or a sub-status change (`from` and `to` the same state). */
export const Transition = g.obj({
  from: g.optional(State),
  to: State,
  fromSubStatus: g.field(g.optional(g.text()), { docs: 'The sub-status before.' }),
  subStatus: g.field(g.optional(g.text()), { docs: 'The sub-status after.' }),
  by: g.text(),
  at: g.timestamp(),
  note: g.optional(g.text()),
  run: g.optional(g.text()),
});
export type Transition = Infer<typeof Transition>;

/** One executor run on a task: which executor, how it is going (starting, running, sent, done, failed, cancelled, refused), its hub run, when, and what it spent. */
export const Execution = g.obj({
  executor: Id, status: g.text(), run: g.optional(g.text()), trigger: g.text(), started: g.timestamp(), ended: g.optional(g.timestamp()), spent: g.num({ min: 0 }), note: g.optional(g.text()),
});
export type Execution = Infer<typeof Execution>;

/** The view fns: `tasks.with({ fns: viewFns })`. */
export const viewFns = {
  graph: fn({
    group: 'tasks',
    description: 'The tasks of a board (or under a parent) with every relation between them, under filters: what the tasks pages draw as a tree, a board of columns and a graph. Each task has its state, sub-status, categories, assignee, dates, estimate and actual time, level, whether it is ready, blocked or critical, and its slack.',
    args: g.obj(ViewFilters),
    returns: g.obj({
      tasks: g.list(TaskRow),
      relations: g.list(RelationView),
      /** More tasks matched than `limit` gave. */
      more: g.bool(),
    }),
    tags: ['read'],
    effects: { mode: 'read', free: true, reads: ['tasks/Task'] },
    status: phases('Reading tasks…', 'Read tasks', 'Reading tasks failed'),
    examples: [{ args: { board: 'rec_01HZB1' } }, { args: { parent: 'rec_01HZX3', states: ['open', 'active'] }, note: 'One plan\'s open steps and how they connect.' }],
  }),
  table: fn({
    group: 'tasks',
    description: 'Tasks as a table for widgets: a gantt (task, start, end, id, parent, depends_on, critical, progress, due), with state, assignee, estimate and slack. Open tasks start at their earliest start from the critical path; finished ones span when they were worked on. A task with no estimate draws as one day.',
    args: g.obj(ViewFilters),
    returns: ginAs(ResultTable),
    tags: ['read'],
    effects: { mode: 'read', free: true, reads: ['tasks/Task'] },
    status: phases('Reading tasks…', 'Read tasks', 'Reading tasks failed'),
    examples: [{ args: { board: 'rec_01HZB1' }, note: 'A board\'s plan for a gantt.' }],
  }),
  history: fn({
    group: 'tasks',
    description: 'A task\'s history: every state change with who made it, when and why, oldest first; the runs that worked on it with what they spent; its executor\'s runs with their status; and the repeat series it belongs to.',
    args: g.obj({ task: g.field(Id, { docs: 'The task\'s id.' }) }),
    returns: g.obj({
      transitions: g.list(Transition), runs: g.list(g.obj({ run: g.text(), costAtStart: g.num() })), spent: g.num({ min: 0 }),
      executions: g.field(g.optional(g.list(Execution)), { docs: 'Its executors\' runs, newest first.' }),
      series: g.field(g.optional(g.obj({ id: g.text(), name: g.text(), anchor: g.text(), stopped: g.bool() })), { docs: 'The repeat series it belongs to.' }),
    }),
    tags: ['read'],
    effects: { mode: 'read', free: true, reads: ['tasks/Task'] },
    status: phases('Reading a task\'s history…', 'Read a task\'s history', 'Reading a task\'s history failed'),
    examples: [{ args: { task: 'rec_01HZX3' } }],
  }),
  setup_records: fn({
    group: 'setup',
    description: 'The boards (with the person\'s role on each), task types, categories, players and executors the person may use, as whole records with their versions (what the setup pages edit), and the config\'s styles and sub-statuses.',
    args: g.obj({ board: g.field(g.optional(Id), { docs: 'Only what this board may use.' }) }),
    returns: g.obj({
      boards: g.list(g.obj({ id: Id, version: g.num({ whole: true }), role: g.enum([...BOARD_ROLES]), value: BoardShape })),
      types: g.list(g.obj({ id: Id, version: g.num({ whole: true }), value: TaskTypeShape })),
      categories: g.list(g.obj({ id: Id, version: g.num({ whole: true }), value: CategoryShape })),
      players: g.list(g.obj({ id: Id, version: g.num({ whole: true }), value: PlayerShape })),
      executors: g.list(g.obj({ id: Id, version: g.num({ whole: true }), value: ExecutorShape })),
      styles: g.field(TaskStyles, { docs: 'How tasks look and each state\'s sub-statuses, from the tasks config (as saved; `styleOf` fills the defaults).' }),
    }),
    tags: ['read'],
    effects: { mode: 'read', free: true, reads: ['tasks/Board', 'tasks/TaskType', 'tasks/Category', 'tasks/Player', 'tasks/Executor'] },
    status: phases('Reading task setup…', 'Read task setup', 'Reading task setup failed'),
    examples: [{ args: {} }],
  }),
};

/** The view fns' names, as the pages call them. */
export const VIEW_FNS = {
  graph: 'tasks/graph', table: 'tasks/table', history: 'tasks/history', setupRecords: 'tasks/setup_records',
} as const;

/** The tasks system's pages (`/s/tasks/<segment>`): the home, five views sharing one page component, a task, the setup. */
export const TASK_PAGES = {
  home: 'home', list: 'list', tree: 'tree', board: 'board', graph: 'graph', gantt: 'gantt', task: 'task', setup: 'setup',
} as const;
export const TASK_VIEWS = ['list', 'tree', 'board', 'graph', 'gantt'] as const;
export type TaskViewName = (typeof TASK_VIEWS)[number];

/** The pages as the contract declares them: the home (Tasks in the sidebar), the views, one task, and the setup. */
export const taskPages = [
  { segment: TASK_PAGES.home, title: 'Tasks', description: 'Your tasks: what is yours, ready now, due soon and overdue, what waits on you, and a quick add.', icon: 'check', nav: 'main', component: 'HomePage' },
  { segment: TASK_PAGES.list, title: 'Task list', description: 'Tasks as a list, with filters and quick actions.', icon: 'check', nav: 'hidden', component: 'TasksPage' },
  { segment: TASK_PAGES.tree, title: 'Task tree', description: 'Tasks under their parents, with progress and estimates rolled up.', icon: 'check', nav: 'hidden', component: 'TasksPage' },
  { segment: TASK_PAGES.board, title: 'Task board', description: 'Tasks in columns by state; drag a card to move it.', icon: 'columns', nav: 'hidden', component: 'TasksPage' },
  { segment: TASK_PAGES.graph, title: 'Task graph', description: 'Tasks and what they wait for, top to bottom by level.', icon: 'graph', nav: 'hidden', component: 'TasksPage' },
  { segment: TASK_PAGES.gantt, title: 'Task gantt', description: 'Tasks on a timeline with dependencies and the critical path.', icon: 'timeline', nav: 'hidden', component: 'TasksPage' },
  { segment: TASK_PAGES.task, title: 'Task', description: 'One task: every field, its relations, comments, attachments and history.', icon: 'check', nav: 'hidden', component: 'TaskPage' },
  { segment: TASK_PAGES.setup, title: 'Task setup', description: 'Boards and who is on them, task types, categories, players and executors.', icon: 'settings', nav: 'hidden', component: 'SetupPage' },
] as const;
