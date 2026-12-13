/**
 * The board view's maths. Its columns are any groupable field of a task (`GROUP_KINDS`: the state by default, or who
 * it is assigned to, a category, its type, priority, board, executor, sub-status or when it is due, or a choice field
 * of its task type's own: `field:<key>`, offered by `choiceFields` when every shown task's type has it), and its lanes optionally
 * another: `boardOf` puts each task in its column and lane (a task in several categories in each), in the field's own
 * order (states and priorities in theirs, due buckets from overdue to none, the rest by name, the "none" group last),
 * with each column's and lane's count. `dropChange` says what dropping a card on another column or lane does: a state
 * follows the allowed moves (`moveFor`: the fn it runs and whether it asks for a reason first); assignee, priority,
 * type, executor, board and a type's choice field set the value; a category swaps the card's old one for the new one; a sub-status (grouped
 * by its text across states, `subStatusGroups`) is set only when the task's state lists it; the due bucket is read
 * only, and says why.
 */
import { canMove, isListedSubStatus, matchSubStatus, PRIORITIES, subStatusGroupOf, subStatusGroups, TASK_STATES, TRANSITIONS, type Assignee, type FieldDef, type FieldValue, type Priority, type TaskState, type TaskStyles } from '../../shared/index.ts';
import { assigneeLabel, PRIORITY_LABELS, STATE_LABELS } from './format.ts';

/** The columns a board shows unless the filters pick states: the work, then done. */
export const BOARD_COLUMNS: readonly TaskState[] = ['open', 'active', 'waiting', 'review', 'failed', 'done'];

/** The fields a board's columns and lanes can group by. */
export const GROUP_KINDS = ['state', 'subStatus', 'assignee', 'category', 'type', 'priority', 'board', 'executor', 'due'] as const;
export type GroupKind = (typeof GROUP_KINDS)[number];
export const GROUP_LABELS: Readonly<Record<GroupKind, string>> = {
  state: 'State', subStatus: 'Sub-status', assignee: 'Assignee', category: 'Category', type: 'Type', priority: 'Priority', board: 'Board', executor: 'Executor', due: 'Due',
};
/** Lanes: no lanes, or any of the groupings. */
export const LANE_KINDS = ['none', ...GROUP_KINDS] as const;
export type LaneKind = (typeof LANE_KINDS)[number];

/** A grouping by a task type's own choice field, by its key (`field:severity`), as the URL and pickers name it. */
export type FieldGrouping = `field:${string}`;
/** What columns can group by: a task's own field, or a choice field of its type. */
export type Grouping = GroupKind | FieldGrouping;
/** What lanes can group by: no lanes, or any grouping. */
export type LaneGrouping = 'none' | Grouping;
const FIELD_PREFIX = 'field:';

/** A choice field the shown tasks' types all have: its key, label, the values it takes (in order), and whether a task must have one. */
export interface ChoiceField {
  readonly key: string;
  readonly label: string;
  readonly choices: readonly string[];
  readonly required: boolean;
}

/** Whether a grouping is one of a task's own fields (not a type's choice field). */
export const isOwnGrouping = (grouping: string): grouping is GroupKind => GROUP_KINDS.some((kind) => kind === grouping);

/** The field key a grouping stands for (`undefined` for a task's own field, or no grouping). */
export function fieldOf(grouping: string): string | undefined {
  return grouping.startsWith(FIELD_PREFIX) ? grouping.slice(FIELD_PREFIX.length) : undefined;
}

/** The grouping of a type's choice field. */
export const fieldGrouping = (key: string): FieldGrouping => `${FIELD_PREFIX}${key}`;

/**
 * The choice fields (a closed set of values) the board can group by: the fields every one of `types` has as a choice
 * field, matched by key (the first type's label; the choices of all, in order). `types` are the board's type when it
 * is filtered to one, else the types of the shown tasks; a task without a type has none of them, so none are offered.
 */
export function choiceFields(types: ReadonlyArray<{ readonly fields: readonly FieldDef[] } | undefined>): ChoiceField[] {
  const known = types.filter((type) => type !== undefined);
  if (known.length === 0 || known.length < types.length) { return []; }
  const [first, ...rest] = known;
  const choice = (type: { readonly fields: readonly FieldDef[] }, key: string) => type.fields.find((def) => def.key === key && def.kind === 'choice');
  return (first?.fields ?? []).filter((def) => def.kind === 'choice' && rest.every((type) => choice(type, def.key) !== undefined)).map((def) => {
    const all = [def, ...rest.map((type) => choice(type, def.key))].filter((one): one is FieldDef => one !== undefined);
    return { key: def.key, label: def.label, choices: [...new Set(all.flatMap((one) => one.choices ?? []))], required: all.some((one) => one.required === true) };
  });
}

/** A grouping's name (`Priority`, a field's label), in the pickers and the "none" group. */
export function groupingLabel(grouping: Grouping, fields: readonly ChoiceField[] = []): string {
  const key = fieldOf(grouping);
  return isOwnGrouping(grouping) ? GROUP_LABELS[grouping] : fields.find((field) => field.key === key)?.label ?? key ?? grouping;
}

/** A grouping read from the URL: a task's own field, or one of the offered choice fields; else `undefined`. */
export function groupingFrom(text: string, fields: readonly ChoiceField[]): Grouping | undefined {
  if (isOwnGrouping(text)) { return text; }
  const key = fieldOf(text);
  return key !== undefined && fields.some((field) => field.key === key) ? fieldGrouping(key) : undefined;
}

/** The due buckets, in order. */
export const DUE_BUCKETS = ['overdue', 'week', 'later', 'none'] as const;
export type DueBucket = (typeof DUE_BUCKETS)[number];
const DUE_BUCKET_LABELS: Readonly<Record<DueBucket, string>> = { overdue: 'Overdue', week: 'This week', later: 'Later', none: 'No due date' };

/** The names the groups read ids by (each falls back to the id), the person, the time, and the values known to exist. */
export interface GroupNames {
  category?: (key: string) => string | undefined;
  type?: (key: string) => string | undefined;
  board?: (id: string) => string | undefined;
  executor?: (id: string) => string | undefined;
  /** A state's and a priority's names, as the config calls them. */
  state?: (state: TaskState) => string;
  priority?: (priority: Priority) => string;
  /** The config's styles: the sub-statuses and their order. */
  styles?: TaskStyles | undefined;
  me?: string;
  now?: number;
  /** Values offered as empty columns too (every category, type, executor, board), so a card can be dragged there. */
  known?: Partial<Record<'category' | 'type' | 'executor' | 'board', readonly string[]>>;
  /** The choice fields offered (`choiceFields`): their labels, values and order. */
  fields?: readonly ChoiceField[];
}

/** What the board reads of a task. */
export interface BoardTask {
  readonly id: string;
  readonly name: string;
  readonly state: TaskState;
  readonly categories: readonly string[];
  readonly assignee?: Pick<Assignee, 'kind' | 'id' | 'name'> | undefined;
  readonly urgency?: number | undefined;
  readonly type?: string | undefined;
  readonly priority?: Priority | undefined;
  readonly board?: string | undefined;
  readonly executor?: string | undefined;
  readonly due?: Date | undefined;
  readonly subStatus?: string | undefined;
  /** Its values of its type's own fields. */
  readonly fields?: readonly FieldValue[] | undefined;
}

/** The key of the group of tasks without a value (no assignee, no type…). */
export const NONE = '~none';

/** One column or lane: its key (`NONE` for tasks without a value), its label, its rank, and the assignee it stands for. */
export interface Group {
  readonly key: string;
  readonly label: string;
  readonly rank: number;
  readonly assignee?: Pick<Assignee, 'kind' | 'id' | 'name'> | undefined;
  /** A sub-status no state lists any more (tasks kept it): shown muted. */
  readonly unlisted?: boolean;
}

const NONE_LABELS: Readonly<Record<GroupKind, string>> = {
  state: 'No state', subStatus: 'No sub-status', assignee: 'Unassigned', category: 'No category', type: 'No type', priority: PRIORITY_LABELS.none, board: 'No board', executor: 'No executor', due: DUE_BUCKET_LABELS.none,
};
const none = (kind: GroupKind): Group => ({ key: NONE, label: NONE_LABELS[kind], rank: Number.MAX_SAFE_INTEGER });
/** The group of tasks without a value of a choice field. */
const noneOf = (field: ChoiceField | undefined, key: string): Group => ({ key: NONE, label: `No ${(field?.label ?? key).toLowerCase()}`, rank: Number.MAX_SAFE_INTEGER });

/** A task's value of a choice field (text only; absent or empty: none). */
export function fieldValue(task: Pick<BoardTask, 'fields'>, key: string): string | undefined {
  const value = task.fields?.find((one) => one.field === key)?.value;
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/** A choice field's group of a value: ranked in the field's order, a value it no longer offers after them. */
function choiceGroup(field: ChoiceField | undefined, value: string): Group {
  const at = field?.choices.indexOf(value) ?? -1;
  return at < 0 ? { key: value, label: `${value} (no longer offered)`, rank: 10_000, unlisted: true } : { key: value, label: value, rank: at };
}

/** A task's due bucket: overdue (not finished), this week (within 7 days), later, or none. */
export function dueBucket(task: Pick<BoardTask, 'state' | 'due'>, now: number): DueBucket {
  if (task.due === undefined) { return 'none'; }
  const at = task.due.getTime();
  if (at < now && task.state !== 'done' && task.state !== 'cancelled') { return 'overdue'; }
  return at < now + 7 * 24 * 3_600_000 ? 'week' : 'later';
}

/** The groups a task is in for a kind: one, but one per category for categories. */
export function groupsOf(task: BoardTask, grouping: Grouping, names: GroupNames = {}): Group[] {
  if (!isOwnGrouping(grouping)) {
    const key = fieldOf(grouping) ?? '';
    const field = names.fields?.find((one) => one.key === key);
    const value = fieldValue(task, key);
    return [value === undefined ? noneOf(field, key) : choiceGroup(field, value)];
  }
  const kind = grouping;
  switch (kind) {
    case 'state': return [{ key: task.state, label: names.state?.(task.state) ?? STATE_LABELS[task.state], rank: TASK_STATES.indexOf(task.state) }];
    case 'subStatus': {
      const group = subStatusGroupOf(names.styles, task);
      if (group.key === '') { return [none(kind)]; }
      // ranked in the configured order; unlisted texts after every listed one
      const order = subStatusGroups(names.styles, [task.subStatus]).findIndex((g) => g.key === group.key);
      return [{ key: group.key, label: group.listed ? group.label : `${group.label} (no longer listed)`, rank: group.listed ? order : 1_000 + order, ...(group.listed ? {} : { unlisted: true }) }];
    }
    case 'assignee':
      return task.assignee === undefined ? [none(kind)] : [{ key: `${task.assignee.kind}:${task.assignee.id}`, label: assigneeLabel(task.assignee, names.me), rank: 0, assignee: task.assignee }];
    case 'category':
      return task.categories.length === 0 ? [none(kind)] : task.categories.map((key) => ({ key, label: names.category?.(key) ?? key, rank: 0 }));
    case 'type': return task.type === undefined ? [none(kind)] : [{ key: task.type, label: names.type?.(task.type) ?? task.type, rank: 0 }];
    case 'priority': {
      const priority = task.priority ?? 'none';
      return priority === 'none' ? [none(kind)] : [{ key: priority, label: names.priority?.(priority) ?? PRIORITY_LABELS[priority], rank: PRIORITIES.indexOf(priority) }];
    }
    case 'board': return task.board === undefined ? [none(kind)] : [{ key: task.board, label: names.board?.(task.board) ?? task.board, rank: 0 }];
    case 'executor': return task.executor === undefined ? [none(kind)] : [{ key: task.executor, label: names.executor?.(task.executor) ?? task.executor, rank: 0 }];
    case 'due': {
      const bucket = dueBucket(task, names.now ?? Date.now());
      return bucket === 'none' ? [none(kind)] : [{ key: bucket, label: DUE_BUCKET_LABELS[bucket], rank: DUE_BUCKETS.indexOf(bucket) }];
    }
  }
}

/** The groups shown even when empty: every state column, priority and due bucket, and the values known to exist. */
function standingGroups(grouping: Grouping, states: readonly TaskState[], names: GroupNames): Group[] {
  if (!isOwnGrouping(grouping)) {
    const key = fieldOf(grouping) ?? '';
    // every value the field offers, so a card can be dragged to one no task has yet
    const field = names.fields?.find((one) => one.key === key);
    return (field?.choices ?? []).map((value) => choiceGroup(field, value));
  }
  const kind = grouping;
  switch (kind) {
    case 'state': return states.map((state) => ({ key: state, label: names.state?.(state) ?? STATE_LABELS[state], rank: TASK_STATES.indexOf(state) }));
    case 'subStatus':
      // the sub-statuses the board's states list, in their order (the "none" group comes with the tasks that have none)
      return subStatusGroups(names.styles).map((g, i) => ({ g, i })).filter(({ g }) => g.key !== '' && g.states.some((s) => states.includes(s))).map(({ g, i }) => ({ key: g.key, label: g.label, rank: i }));
    case 'priority': return PRIORITIES.map((p) => (p === 'none' ? none(kind) : { key: p, label: names.priority?.(p) ?? PRIORITY_LABELS[p], rank: PRIORITIES.indexOf(p) }));
    case 'due': return DUE_BUCKETS.map((b) => (b === 'none' ? none(kind) : { key: b, label: DUE_BUCKET_LABELS[b], rank: DUE_BUCKETS.indexOf(b) }));
    case 'category': case 'type': case 'executor': case 'board': {
      const label = (key: string) => (kind === 'category' ? names.category : kind === 'type' ? names.type : kind === 'executor' ? names.executor : names.board)?.(key) ?? key;
      return (names.known?.[kind] ?? []).map((key) => ({ key, label: label(key), rank: 0 }));
    }
    case 'assignee': return [];
  }
}

/** Groups in the field's order: by rank, then by name; the "none" group last. */
function ordered(groups: Iterable<Group>): Group[] {
  return [...groups].sort((a, b) => a.rank - b.rank || (a.key === NONE ? 1 : 0) - (b.key === NONE ? 1 : 0) || a.label.localeCompare(b.label));
}

/** The columns for the states the filters chose (in the board's order), else the usual ones. */
export function columnsFor(states: readonly TaskState[]): TaskState[] {
  if (states.length === 0) { return [...BOARD_COLUMNS]; }
  const order: readonly TaskState[] = ['draft', ...BOARD_COLUMNS, 'cancelled'];
  return order.filter((state) => states.includes(state));
}

/** One swimlane: its group, its tasks by column key, and how many tasks it holds. */
export interface BoardLane<T extends BoardTask> extends Group {
  readonly cells: ReadonlyMap<string, readonly T[]>;
  readonly count: number;
}

/** The board: its columns, lanes, and each column's count. */
export interface BoardLayout<T extends BoardTask> {
  readonly columns: readonly Group[];
  readonly lanes: readonly BoardLane<T>[];
  readonly counts: ReadonlyMap<string, number>;
}

/** The whole board's one lane when there are no lanes. */
const ALL: Group = { key: 'all', label: 'All tasks', rank: 0 };

/**
 * Lay tasks out: only tasks in the board's states (`states`, the filters' or the usual ones) are shown; each goes in
 * the column (and lane) of its value, a task in several categories in each of them. Columns that always stand (every
 * state, priority and due bucket, the known values) show even when empty; lanes show only when they hold tasks.
 */
export function boardOf<T extends BoardTask>(tasks: readonly T[], states: readonly TaskState[], columnKind: Grouping, laneKind: LaneGrouping, names: GroupNames = {}): BoardLayout<T> {
  const shown = tasks.filter((task) => states.includes(task.state));
  const columns = new Map<string, Group>(standingGroups(columnKind, states, names).map((g) => [g.key, g]));
  const lanes = new Map<string, { group: Group; cells: Map<string, T[]>; ids: Set<string> }>();
  for (const task of shown) {
    const cols = groupsOf(task, columnKind, names);
    for (const col of cols) { if (!columns.has(col.key)) { columns.set(col.key, col); } }
    for (const lane of laneKind === 'none' ? [ALL] : groupsOf(task, laneKind, names)) {
      const had = lanes.get(lane.key) ?? { group: lane, cells: new Map<string, T[]>(), ids: new Set<string>() };
      for (const col of cols) { had.cells.set(col.key, [...(had.cells.get(col.key) ?? []), task]); }
      had.ids.add(task.id);
      lanes.set(lane.key, had);
    }
  }
  const columnList = ordered(columns.values());
  const counts = new Map<string, number>(columnList.map((c) => [c.key, 0]));
  const byUrgency = (a: T, b: T) => (b.urgency ?? 0) - (a.urgency ?? 0) || a.name.localeCompare(b.name);
  const laneList = ordered([...lanes.values()].map((l) => l.group)).map((group): BoardLane<T> => {
    const lane = lanes.get(group.key);
    const cells = new Map<string, T[]>(columnList.map((c) => [c.key, [...(lane?.cells.get(c.key) ?? [])].sort(byUrgency)]));
    return { ...group, cells, count: lane?.ids.size ?? 0 };
  });
  // a column's count: its tasks once each, whatever lanes they are in
  for (const column of columnList) {
    const ids = new Set(laneList.flatMap((lane) => (lane.cells.get(column.key) ?? []).map((t) => t.id)));
    counts.set(column.key, ids.size);
  }
  return { columns: columnList, lanes: laneList.length === 0 ? [{ ...ALL, cells: new Map(columnList.map((c) => [c.key, []])), count: 0 }] : laneList, counts };
}

/**
 * What dropping a card from one group onto another sets: a state move (along the allowed moves), a change to the task
 * (`tasks/update` fields, with words for the toast), or why it can't go there. Same group: nothing (`undefined`).
 */
export type DropChange =
  | { readonly kind: 'move'; readonly to: TaskState }
  | { readonly kind: 'update'; readonly fields: Readonly<Record<string, unknown>>; readonly label: string }
  | { readonly kind: 'refused'; readonly problem: string };

/**
 * The change a drop makes on a grouping (`from` the card's group there, `to` the one it is dropped on). A sub-status
 * is checked against the state the task will be in (`after`, when the same drop moves it), with the config's `styles`.
 */
export function dropChange(task: BoardTask, grouping: LaneGrouping, from: Group, to: Group, allowed?: readonly TaskState[], context: { readonly styles?: TaskStyles | undefined; readonly after?: TaskState | undefined; readonly stateLabel?: (state: TaskState) => string; readonly fields?: readonly ChoiceField[] | undefined } = {}): DropChange | undefined {
  if (grouping === 'none' || from.key === to.key) { return undefined; }
  if (!isOwnGrouping(grouping)) {
    const key = fieldOf(grouping) ?? '';
    // the task's field values go whole (`tasks/update` replaces them): the others kept, this one set or taken off
    const field = context.fields?.find((one) => one.key === key);
    const label = field?.label ?? key;
    const others = (task.fields ?? []).filter((one) => one.field !== key);
    if (to.key === NONE) {
      return field?.required === true ? { kind: 'refused', problem: `${label} is required by its type.` } : { kind: 'update', fields: { fields: others }, label: `Took its ${label.toLowerCase()} off` };
    }
    if (field !== undefined && !field.choices.includes(to.key)) { return { kind: 'refused', problem: `Its type doesn't offer “${to.key}” for ${label.toLowerCase()}.` }; }
    return { kind: 'update', fields: { fields: [...others, { field: key, value: to.key }] }, label: `${label}: ${to.label}` };
  }
  const kind = grouping;
  switch (kind) {
    case 'state': {
      const state = TASK_STATES.find((s) => s === to.key);
      if (state === undefined) { return { kind: 'refused', problem: 'That is not a state.' }; }
      const move = moveFor(task.state, state, allowed, context.stateLabel);
      return 'problem' in move ? { kind: 'refused', problem: move.problem } : { kind: 'move', to: state };
    }
    case 'assignee':
      if (to.key === NONE) { return { kind: 'update', fields: { clear: ['assignee'] }, label: 'Unassigned it' }; }
      return to.assignee === undefined ? { kind: 'refused', problem: 'Pick who it goes to with Assign.' } : { kind: 'update', fields: { assignee: { kind: to.assignee.kind, id: to.assignee.id, ...(to.assignee.name === undefined ? {} : { name: to.assignee.name }) } }, label: `Assigned it to ${to.label}` };
    case 'priority':
      return { kind: 'update', fields: { priority: to.key === NONE ? 'none' : to.key }, label: `Priority: ${to.label.toLowerCase()}` };
    case 'type':
      return { kind: 'update', fields: to.key === NONE ? { clear: ['type'] } : { type: to.key }, label: to.key === NONE ? 'Took its type off' : `Made it a ${to.label.toLowerCase()}` };
    case 'executor':
      return { kind: 'update', fields: to.key === NONE ? { clear: ['executor'] } : { executor: to.key }, label: to.key === NONE ? 'Took its executor off' : `${to.label} does it now` };
    case 'board':
      return to.key === NONE ? { kind: 'refused', problem: 'Every task is on a board.' } : { kind: 'update', fields: { board: to.key }, label: `Moved it to ${to.label}` };
    case 'category': {
      const kept = task.categories.filter((c) => c !== from.key && c !== to.key);
      const next = to.key === NONE ? kept : [...kept, to.key];
      return { kind: 'update', fields: { categories: next }, label: to.key === NONE ? `Took ${from.label} off` : `Category: ${to.label}` };
    }
    case 'subStatus': {
      if (to.key === NONE) { return { kind: 'update', fields: { clear: ['subStatus'] }, label: 'Took its sub-status off' }; }
      const state = context.after ?? task.state;
      const stateName = (context.stateLabel?.(state) ?? STATE_LABELS[state]).toLowerCase();
      if (!isListedSubStatus(context.styles, state, to.label)) { return { kind: 'refused', problem: `“${to.label}” isn't a sub-status of ${stateName} tasks.` }; }
      return { kind: 'update', fields: { subStatus: matchSubStatus(context.styles, state, to.label) ?? to.label }, label: `Sub-status: ${to.label}` };
    }
    case 'due':
      return { kind: 'refused', problem: 'When it is due comes from its due date: change the date on the task.' };
  }
}

/** The fn a move runs, its args beyond the task, and whether it asks for a reason (failed needs one). */
export type Move =
  | { readonly fn: string; readonly args: Readonly<Record<string, string>>; readonly ask?: 'reason' | 'note' }
  | { readonly problem: string };

/**
 * What moving a task from one state to another does: start or claim it, send it on with `set_state`, finish it with
 * `complete` (or accept it from review), cancel it, or say it failed (which asks why). A move the transitions don't
 * allow (or the task's type narrows away) says which states it can go to instead.
 */
export function moveFor(from: TaskState, to: TaskState, allowed?: readonly TaskState[], label: (state: TaskState) => string = (state) => STATE_LABELS[state]): Move {
  const word = (state: TaskState) => label(state).toLowerCase();
  if (from === to) { return { problem: `It is already ${word(to)}.` }; }
  if (!canMove(from, to, allowed)) {
    const next = TRANSITIONS[from].filter((state) => canMove(from, state, allowed)).map(word);
    return { problem: `A task that is ${word(from)} can't move to ${word(to)}; it can move to ${next.join(', ')}.` };
  }
  switch (to) {
    case 'active': return from === 'open' || from === 'failed' ? { fn: 'tasks/start', args: {} } : { fn: 'tasks/set_state', args: { state: 'active' } };
    case 'done': return from === 'review' ? { fn: 'tasks/set_state', args: { state: 'done' } } : { fn: 'tasks/complete', args: {} };
    case 'cancelled': return { fn: 'tasks/cancel', args: {}, ask: 'note' };
    case 'failed': return { fn: 'tasks/fail', args: {}, ask: 'reason' };
    case 'open': case 'waiting': case 'review': return { fn: 'tasks/set_state', args: { state: to } };
    case 'draft': return { problem: `A task can't be moved back to ${word(to)}.` };
  }
}

/** The states a task may move to from its state (for a menu), within its type's states. */
export function nextStates(from: TaskState, allowed?: readonly TaskState[]): TaskState[] {
  return TRANSITIONS[from].filter((state) => canMove(from, state, allowed));
}

/** A move's args for a task: the fn's own, the task, and the reason or note given. */
export function moveArgs(move: Extract<Move, { fn: string }>, task: string, words?: string): Record<string, string> {
  const text = words?.trim();
  const said = text === undefined || text === '' ? {} : move.fn === 'tasks/fail' || move.fn === 'tasks/cancel' ? { reason: text } : move.fn === 'tasks/set_state' || move.fn === 'tasks/start' ? { note: text } : {};
  return { task, ...move.args, ...said };
}
