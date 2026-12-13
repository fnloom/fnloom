/**
 * The tasks system's shapes, written once with gin: the stored records (task, task type, category, board, player,
 * executor, comment, attachment) and the shapes the fns take and give. Every TypeScript type is `Infer` of these.
 *
 * Field docs are what a model reads in a fn's tool schema, so each says what the value is and how to write it.
 */
import { g, hub, type Infer } from '@fnloom/sdk';
import { RELATION_KINDS } from './graph.ts';
import { PRIORITIES, TASK_STATES } from './states.ts';
import { SubStatusText } from './styles.ts';

/** A key people and models write for a type or a category: lowercase words with dashes (`bug`, `follow-up`). */
export const Key = g.text({ minLength: 1, maxLength: 64, pattern: '^[a-z0-9][a-z0-9-]*$' });

/** A record id (`rec_…`). */
export const Id = g.text({ minLength: 1, maxLength: 128 });

/**
 * A task type or a category as people and agents name one: its key (`bug`: the task's board's own, else the one every
 * board shares) or its record id (`rec_…`, from tasks/setup).
 */
export const KeyOrId = g.text({ minLength: 1, maxLength: 128 });

/** Whether a text is a key (lowercase words with dashes) rather than a record id (an id holds `_` or capitals). */
export function isKey(text: string): boolean {
  return /^[a-z0-9][a-z0-9-]*$/.test(text);
}

/**
 * A date or time as text: `2026-12-20` (a whole day, read as the end of that day in the person's time zone) or
 * `2026-12-20T17:00` (that time in the person's zone), or with an offset or `Z` (`2026-12-20T17:00:00Z`).
 */
export const When = g.text({ pattern: '^\\d{4}-\\d{2}-\\d{2}(T\\d{2}:\\d{2}(:\\d{2}(\\.\\d+)?)?(Z|[+-]\\d{2}:?\\d{2})?)?$' });

export const State = g.enum([...TASK_STATES]);
export const PriorityType = g.enum([...PRIORITIES]);
export const RelationKindType = g.enum([...RELATION_KINDS]);

/** Who a task is assigned to: one assignee, responsible for it. */
export const ASSIGNEE_KINDS = ['person', 'group', 'agent', 'chat', 'claude', 'player'] as const;
export const Assignee = g.obj({
  kind: g.field(g.enum([...ASSIGNEE_KINDS]), { docs: 'person (a person on the hub), group (any member may take it), agent (an agent fn), chat (a running chat), claude (a Claude Code session), or player (someone outside the hub, a tasks/Player record).' }),
  id: g.field(g.text({ minLength: 1, maxLength: 200 }), { docs: 'Who: a person\'s or group\'s actor id, an agent fn\'s name, a chat\'s session id, a Claude Code session\'s id, or a player\'s record id.' }),
  name: g.field(g.optional(g.text({ maxLength: 200 })), { docs: 'Their name, for lists.' }),
});
export type Assignee = Infer<typeof Assignee>;

/** One custom measure's amount (`pages: 12`), as a task type names its measures. */
export const MeasureAmount = g.obj({
  measure: g.field(Key, { docs: 'The measure\'s key, as the task type names it.' }),
  amount: g.num({ min: 0 }),
});

/** Estimated or actual amounts: time, cost and the type's own measures. */
export const Amounts = g.obj({
  time: g.field(g.optional(g.duration()), { docs: 'Time, in milliseconds (an hour is 3600000).' }),
  cost: g.field(g.optional(g.num({ min: 0 })), { docs: 'Cost in USD.' }),
  custom: g.field(g.optional(g.list(MeasureAmount)), { docs: 'The task type\'s own measures (pages, calls, miles), by key.' }),
});
export type Amounts = Infer<typeof Amounts>;

/** A value of a task type's own field. */
export const FieldValue = g.obj({
  field: g.field(Key, { docs: 'The field\'s key, as the task type names it.' }),
  value: g.or([g.text(), g.num(), g.bool()]),
});
export type FieldValue = Infer<typeof FieldValue>;

/** Who made a task and from where. */
export const CreatedBy = g.obj({
  actor: g.text({ minLength: 1 }),
  /** `agent` when an agent or an MCP client made it, `person` when the person did. */
  by: g.enum(['person', 'agent', 'system']),
  run: g.optional(g.text()),
  chat: g.optional(g.text()),
});

/** How a task came to be. */
export const SOURCES = ['made', 'repeat', 'split', 'discovered', 'import'] as const;
export const Source = g.obj({
  how: g.enum([...SOURCES]),
  /** What it came from: the task it was found in or split from, the schedule that repeated it, an import's name. */
  from: g.optional(g.text()),
});

/** One done check's answer, kept on the task once it is done. */
export const CheckAnswer = g.obj({
  check: g.field(Key, { docs: 'The done check\'s key, as the task type names it.' }),
  passed: g.bool(),
  note: g.field(g.optional(g.text({ maxLength: 2000 })), { docs: 'How you know: what you ran, saw or checked.' }),
});

/** A task, as the hub keeps it (`tasks/Task`). */
export const TaskShape = g.obj({
  name: g.text({ minLength: 1, maxLength: 300 }),
  details: g.optional(hub.types.LongText),
  result: g.optional(hub.types.LongText),
  /** A resource, artifact or run the result is in. */
  resultRef: g.optional(g.text()),
  state: State,
  /**
   * Its sub-status: one of its state's sub-statuses in the tasks config, as configured (information only). Every
   * state change sets it to the new state's default, or clears it.
   */
  subStatus: g.optional(SubStatusText),
  /** The board it is on (a `tasks/Board` record id): exactly one. */
  board: Id,
  /** Its task type (a `tasks/TaskType` record id). */
  type: g.optional(Id),
  /** Its categories (`tasks/Category` record ids). */
  categories: g.list(Id),
  priority: PriorityType,
  estimate: g.optional(Amounts),
  /** The first estimate, kept as it was. */
  baseline: g.optional(Amounts),
  actual: g.optional(Amounts),
  /** What its runs recorded spending, in USD; people's own costs are in `actual.cost`. */
  spent: g.optional(g.num({ min: 0 })),
  due: g.optional(g.timestamp()),
  /** The due date is a whole day, not a time. */
  dueAllDay: g.optional(g.bool()),
  start: g.optional(g.timestamp()),
  scheduled: g.optional(g.timestamp()),
  startedAt: g.optional(g.timestamp()),
  doneAt: g.optional(g.timestamp()),
  assignee: g.optional(Assignee),
  // The assignee as a ref, one field per kind that names a person or a record, kept by the tasks system from `assignee`
  // on every save (`server/typerefs.ts withAssigneeRefs`), so the Data page links it and queries join across it.
  assigneePerson: g.field(g.optional(Id), { docs: 'Kept by the tasks system from the assignee: the person it is assigned to, when the assignee is a person. Change the assignee, not this.' }),
  assigneeGroup: g.field(g.optional(Id), { docs: 'Kept by the tasks system from the assignee: the group it is assigned to, when the assignee is a group. Change the assignee, not this.' }),
  assigneePlayer: g.field(g.optional(Id), { docs: 'Kept by the tasks system from the assignee: the player (tasks/Player) it is assigned to, when the assignee is a player. Change the assignee, not this.' }),
  /** The executor that does the work (a `tasks/Executor` record id); the assignee stays responsible. */
  executor: g.optional(Id),
  createdBy: CreatedBy,
  source: Source,
  /** The task this one repeats (the series it belongs to). */
  repeatOf: g.optional(Id),
  // Relations to other tasks, as record refs (`tasks/Task` ids); the store indexes them for the graph.
  /** Its parent: the task it is part of (one at most). */
  parent: g.optional(Id),
  /** Tasks that must finish before it starts (each blocks it). */
  waitsFor: g.optional(g.list(Id)),
  /** Tasks it is related to, with no order (either task may hold the link). */
  related: g.optional(g.list(Id)),
  /** The task it duplicates. */
  duplicateOf: g.optional(Id),
  /** The task that was being done when this one was found. */
  discoveredFrom: g.optional(Id),
  fields: g.optional(g.list(FieldValue)),
  checks: g.optional(g.list(CheckAnswer)),
  /** Why it was cancelled or failed. */
  reason: g.optional(g.text({ maxLength: 2000 })),
});
export type TaskValue = Infer<typeof TaskShape>;

/** A field a task type adds to its tasks. */
export const FIELD_KINDS = ['text', 'number', 'bool', 'date', 'choice'] as const;
export const FieldDef = g.obj({
  key: Key,
  label: g.text({ minLength: 1, maxLength: 80 }),
  kind: g.enum([...FIELD_KINDS]),
  choices: g.field(g.optional(g.list(g.text({ minLength: 1 }))), { docs: 'The values a choice field takes.' }),
  required: g.optional(g.bool()),
  docs: g.field(g.optional(g.text({ maxLength: 500 })), { docs: 'What to put in it, for people and agents.' }),
});
export type FieldDef = Infer<typeof FieldDef>;

/** A measure a task type estimates and records beside time and cost. */
export const MeasureDef = g.obj({ key: Key, label: g.text({ minLength: 1, maxLength: 80 }), unit: g.optional(g.text({ maxLength: 20 })) });

/** One thing that must hold before a task of a type is done. */
export const DoneCheck = g.obj({
  key: Key,
  check: g.field(g.text({ minLength: 1, maxLength: 500 }), { docs: 'What must be true, in plain words ("the tests pass", "the customer confirmed").' }),
});

/** When a task of a type goes to review before done. */
export const REVIEW_MODES = ['never', 'agents', 'always'] as const;

/** A task type (`tasks/TaskType`): its own fields and measures, how to do it, and what done means. */
export const TaskTypeFields = {
  key: Key,
  label: g.text({ minLength: 1, maxLength: 80 }),
  description: g.optional(g.text({ maxLength: 1000 })),
  icon: g.optional(g.text()),
  color: g.optional(g.text()),
  fields: g.list(FieldDef),
  measures: g.list(MeasureDef),
  /** How to do a task of this type: read by agents before they start one, shown to people. */
  instructions: g.optional(hub.types.LongText),
  doneChecks: g.list(DoneCheck),
  review: g.enum([...REVIEW_MODES]),
  /** The states its tasks use, when narrower than all eight (open, done and cancelled are always kept). */
  states: g.optional(g.list(State)),
  defaultExecutor: g.optional(Id),
  defaultEstimate: g.optional(Amounts),
  /** The board it belongs to; absent: anyone's to use. */
  board: g.optional(Id),
  owner: g.text({ minLength: 1 }),
};
export const TaskTypeShape = g.obj(TaskTypeFields);
export type TaskTypeValue = Infer<typeof TaskTypeShape>;

/** A category (`tasks/Category`): many per task, for filters and colours. */
export const CategoryFields = {
  key: Key,
  label: g.text({ minLength: 1, maxLength: 80 }),
  color: g.optional(g.text()),
  icon: g.optional(g.text()),
  /** The category it sits under, for groups of categories. */
  parent: g.optional(Key),
  board: g.optional(Id),
  owner: g.text({ minLength: 1 }),
};
export const CategoryShape = g.obj(CategoryFields);
export type CategoryValue = Infer<typeof CategoryShape>;

/** A board's roles: viewer sees, editor changes tasks, admin changes the board and who is on it. */
export const BOARD_ROLES = ['viewer', 'editor', 'admin'] as const;
export type BoardRole = (typeof BOARD_ROLES)[number];
export const BoardMember = g.obj({
  actor: g.field(g.text({ minLength: 1 }), { docs: 'A person\'s or group\'s actor id.' }),
  kind: g.enum(['person', 'group']),
  role: g.enum([...BOARD_ROLES]),
});
export type BoardMember = Infer<typeof BoardMember>;

/** A board (`tasks/Board`): a named set of tasks with its own people. Every task is on exactly one. */
export const BoardShape = g.obj({
  name: g.text({ minLength: 1, maxLength: 120 }),
  description: g.optional(g.text({ maxLength: 2000 })),
  owner: g.text({ minLength: 1 }),
  /** Other people and groups with a role on it (fnloom Pro: more than one person). */
  members: g.list(BoardMember),
  defaultType: g.optional(Key),
  color: g.optional(g.text()),
  /** The most its executors' runs may spend, in USD, before they stop. */
  spendCap: g.optional(g.num({ min: 0 })),
  /** Pause-all: no executor starts on it while true. */
  paused: g.optional(g.bool()),
  /** How long before a task is due it counts as due soon (`tasks/task.due_soon`), in ms; default 24 hours. */
  dueSoon: g.optional(g.duration()),
});
export type BoardValue = Infer<typeof BoardShape>;

/** A player (`tasks/Player`): someone or something outside the hub that work is assigned to. */
export const PlayerShape = g.obj({
  name: g.text({ minLength: 1, maxLength: 120 }),
  about: g.optional(g.text({ maxLength: 2000 })),
  contact: g.optional(g.text({ maxLength: 300 })),
  /** How they are told about their work, in words, if at all. */
  notify: g.optional(g.text({ maxLength: 300 })),
  owner: g.text({ minLength: 1 }),
});
export type PlayerValue = Infer<typeof PlayerShape>;

/**
 * What an executor runs: any fn (agent fns too), a running chat, a Claude Code folder, or (fnloom Enterprise) a tool
 * of another hub's MCP endpoint.
 */
export const EXECUTOR_TARGETS = ['fn', 'chat', 'claude', 'hub'] as const;
export type ExecutorTargetKind = (typeof EXECUTOR_TARGETS)[number];
export const ExecutorTarget = g.obj({
  kind: g.enum([...EXECUTOR_TARGETS]),
  fn: g.field(g.optional(g.fnName()), { docs: 'For kind fn: the fn to run with the task.' }),
  chat: g.field(g.optional(g.text()), { docs: 'For kind chat: the chat\'s session id.' }),
  folder: g.field(g.optional(g.text()), { docs: 'For kind claude: the folder Claude Code works in.' }),
  taskArg: g.field(g.optional(g.text({ minLength: 1, maxLength: 64 })), { docs: 'For kind fn or hub: the arg that gets the task, written out for the doer (default `task`); an agent\'s prompt arg, say.' }),
  args: g.field(g.optional(g.list(g.obj({ name: g.text({ minLength: 1, maxLength: 64 }), value: g.or([g.text(), g.num(), g.bool()]) }), { maxLength: 20 })), { docs: 'For kind fn or hub: other args it is always called with.' }),
  url: g.field(g.optional(g.text({ minLength: 1, maxLength: 2000 })), { docs: 'For kind hub: the other hub\'s MCP endpoint (`https://…/mcp/<slug>`).' }),
  tool: g.field(g.optional(g.text({ minLength: 1, maxLength: 200 })), { docs: 'For kind hub: the tool to call there.' }),
  credential: g.field(g.optional(g.text({ minLength: 1, maxLength: 200 })), { docs: 'For kind hub: the vault entry holding the bearer secret for that endpoint.' }),
});
export type ExecutorTarget = Infer<typeof ExecutorTarget>;
export const EXECUTOR_TRIGGERS = ['when-ready', 'on-request', 'at-scheduled-time'] as const;
export const EXECUTOR_APPROVALS = ['each', 'once', 'never'] as const;
/** An executor's limits. */
export const ExecutorLimits = g.obj({
  spendPerRun: g.field(g.optional(g.num({ min: 0 })), { docs: 'The most one run may spend, in USD.' }),
  runsPerDay: g.field(g.optional(g.num({ min: 1, whole: true })), { docs: 'How many runs it may start in a day.' }),
  concurrency: g.field(g.optional(g.num({ min: 1, whole: true })), { docs: 'How many of its runs may go at once.' }),
});

/** An executor (`tasks/Executor`): what does a task's work and reports to its assignee (`server/exec`). */
export const ExecutorFields = {
  name: g.text({ minLength: 1, maxLength: 120 }),
  target: ExecutorTarget,
  trigger: g.enum([...EXECUTOR_TRIGGERS]),
  approval: g.enum([...EXECUTOR_APPROVALS]),
  limits: ExecutorLimits,
  /** Off: it never starts (its kill switch). */
  enabled: g.bool(),
  /** Only for tasks on this board; absent: any board its owner may use. */
  board: g.optional(Id),
  instructions: g.optional(hub.types.LongText),
  owner: g.text({ minLength: 1 }),
  /** The saved fn (of the kind `tasks/executor`) its runs are runs of, as the hub keeps it. */
  fn: g.optional(g.fnName()),
};
export const ExecutorShape = g.obj(ExecutorFields);
export type ExecutorValue = Infer<typeof ExecutorShape>;

/** A comment on a task (`tasks/Comment`). */
export const CommentShape = g.obj({
  task: Id,
  body: hub.types.LongText,
  by: g.text({ minLength: 1 }),
  byName: g.optional(g.text()),
  /** A person wrote it, or an agent. */
  byKind: g.enum(['person', 'agent']),
});
export type CommentValue = Infer<typeof CommentShape>;

/** An attachment on a task (`tasks/Attachment`): a resource, file or run, by its uri. */
export const AttachmentShape = g.obj({
  task: Id,
  name: g.text({ minLength: 1, maxLength: 200 }),
  uri: g.text({ minLength: 1, maxLength: 2000 }),
  note: g.optional(g.text({ maxLength: 1000 })),
  by: g.text({ minLength: 1 }),
});
export type AttachmentValue = Infer<typeof AttachmentShape>;

// ── What the fns take ───────────────────────────────────────────────────────

/** What a task is made and changed with: the fields people and agents write (the rest are the system's). */
const editable = {
  details: g.field(g.optional(hub.types.LongText), { docs: 'What it involves, how to know it is done, anything the doer needs.' }),
  type: g.field(g.optional(KeyOrId), { docs: 'A task type by its key or its id (tasks/setup lists them; a key names the board\'s own type, else the shared one); its fields, measures, instructions and done checks apply.' }),
  categories: g.field(g.optional(g.list(KeyOrId)), { docs: 'Categories by key or id (tasks/setup lists them), for filters and colours.' }),
  priority: g.field(g.optional(PriorityType), { docs: 'urgent, high, normal (default), low or none.' }),
  assignee: g.field(g.optional(Assignee), { docs: 'Who is responsible for it.' }),
  executor: g.field(g.optional(Id), { docs: 'An executor id (tasks/setup lists them) that does the work.' }),
  estimate: g.field(g.optional(Amounts), { docs: 'How long, how much, and the type\'s own measures it should take. tasks/estimate suggests one.' }),
  due: g.field(g.optional(When), { docs: 'When it is due.' }),
  start: g.field(g.optional(When), { docs: 'The earliest it should start.' }),
  scheduled: g.field(g.optional(When), { docs: 'When it is meant to be worked on (it shows on the calendar then).' }),
  fields: g.field(g.optional(g.list(FieldValue)), { docs: 'Values of the task type\'s own fields.' }),
  subStatus: g.field(g.optional(SubStatusText), { docs: 'A sub-status its state lists in the tasks config (tasks/setup gives them; case and spaces don\'t matter). It resets to the state\'s default whenever the state changes.' }),
};

/** One task of a create call. `key` names it so other tasks of the same call can link to it. */
export const NewTask = g.obj({
  key: g.field(g.optional(g.text({ minLength: 1, maxLength: 64 })), { docs: 'A name for this task within this call ("t1", "design"), so other tasks of the call can refer to it before it has an id.' }),
  name: g.field(g.text({ minLength: 1, maxLength: 300 }), { docs: 'A short name saying what is to be done ("Write the launch post").' }),
  ...editable,
  board: g.field(g.optional(Id), { docs: 'The board it goes on (a board id from tasks/setup); absent: the parent\'s board, else the person\'s own.' }),
  state: g.field(g.optional(g.enum(['draft', 'open'])), { docs: 'open (default), or draft while it is still being written.' }),
  parent: g.field(g.optional(g.text({ minLength: 1 })), { docs: 'Its parent: a key from this call or an existing task\'s id.' }),
  blockedBy: g.field(g.optional(g.list(g.text({ minLength: 1 }))), { docs: 'Tasks that must finish before it starts: keys from this call or existing ids.' }),
  related: g.field(g.optional(g.list(g.text({ minLength: 1 }))), { docs: 'Tasks it is related to (no order): keys or ids.' }),
  discoveredFrom: g.field(g.optional(g.text({ minLength: 1 })), { docs: 'The task you were doing when you found this one: a key or an id.' }),
  repeatOf: g.field(g.optional(g.text({ minLength: 1 })), { docs: 'The task this one repeats (an id), for a series.' }),
});
export type NewTask = Infer<typeof NewTask>;

/** A relation between two tasks, by key or id. */
export const Link = g.obj({
  from: g.field(g.text({ minLength: 1 }), { docs: 'A key from this call or a task id.' }),
  kind: RelationKindType,
  to: g.field(g.text({ minLength: 1 }), { docs: 'A key from this call or a task id.' }),
});

/** Which assignee a list is for: `me` for the person, or a kind and id. */
export const AssigneeQuery = g.obj({
  me: g.field(g.optional(g.bool()), { docs: 'True: the person themselves.' }),
  kind: g.optional(g.enum([...ASSIGNEE_KINDS])),
  id: g.optional(g.text({ minLength: 1 })),
});

/** Fields `update` can clear. */
export const CLEARABLE = ['details', 'result', 'type', 'assignee', 'executor', 'estimate', 'due', 'start', 'scheduled', 'fields', 'subStatus'] as const;

/** One task's changes in an update call. */
export const TaskChange = g.obj({
  id: Id,
  expect: g.field(g.optional(g.num({ min: 1, whole: true })), { docs: 'The version you read; the change is refused if someone changed it since.' }),
  ...editable,
  name: g.field(g.optional(g.text({ minLength: 1, maxLength: 300 })), { docs: 'A new name.' }),
  board: g.field(g.optional(Id), { docs: 'Move it to another board (you must be able to edit both).' }),
  result: g.field(g.optional(hub.types.LongText), { docs: 'What came of it.' }),
  actual: g.field(g.optional(Amounts), { docs: 'What it really took; the cost adds to what its runs spent.' }),
  clear: g.field(g.optional(g.list(g.enum([...CLEARABLE]))), { docs: 'Fields to empty.' }),
});

/** A task in a list: enough to pick it and act on it, with what the graph says about it. */
export const TaskBrief = g.obj({
  id: Id,
  name: g.text(),
  state: State,
  /** Its sub-status, when it has one. */
  subStatus: g.optional(g.text()),
  board: Id,
  priority: PriorityType,
  /** Its task type's id, and that type's key. */
  type: g.optional(Id),
  typeKey: g.optional(Key),
  assignee: g.optional(Assignee),
  due: g.optional(g.timestamp()),
  /** Open tasks it waits for (its own blockers and its ancestors'). */
  blockedBy: g.optional(g.list(Id)),
  ready: g.bool(),
  level: g.optional(g.num({ whole: true })),
  critical: g.optional(g.bool()),
  /** A claim on it, while one holds. */
  claimedBy: g.optional(g.text()),
  version: g.num({ whole: true }),
});
export type TaskBrief = Infer<typeof TaskBrief>;

/** A task in full, as `get` and the writing fns give it. */
export const TaskView = g.obj({
  id: Id,
  version: g.num({ whole: true }),
  task: TaskShape,
  /** Its sub-status is one its state no longer lists (the config changed since); its next state change resets it. */
  subStatusUnlisted: g.optional(g.bool()),
  blockedBy: g.list(Id),
  openChildren: g.list(Id),
  ready: g.bool(),
  level: g.optional(g.num({ whole: true })),
  critical: g.optional(g.bool()),
  slack: g.optional(g.duration()),
  claimedBy: g.optional(g.text()),
  claimedUntil: g.optional(g.timestamp()),
});
export type TaskView = Infer<typeof TaskView>;

/** A relation as fns give it. */
export const RelationView = g.obj({ from: Id, kind: RelationKindType, to: Id });

/** Directions `related` follows from a task. */
export const DIRECTIONS = ['parent', 'ancestors', 'children', 'descendants', 'dependencies', 'dependents', 'related', 'duplicates', 'repeats', 'discovered'] as const;
export type Direction = (typeof DIRECTIONS)[number];

/** How `search` sorts. */
export const SORTS = ['urgency', 'due', 'priority', 'updated', 'created', 'name', 'subStatus'] as const;
