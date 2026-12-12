/**
 * The pages' filters and the URL: every filter lives in the page's query (`?board=…&state=open,active&due=week`), so a
 * refresh or a shared link shows the same tasks. `filtersOf` reads the query, `queryOf` writes it back (every key, an
 * empty one removed), `argsOf` turns the filters into the args of `tasks/graph`, `tasks/table` and `tasks/search`, and
 * `pillsOf` lists what is set, in words, for the filter bar's pills.
 *
 * Keys: `board`, `parent`, `q` (words), `state`, `type`, `cat`, `priority` (comma lists), `sub` (sub-status texts,
 * split by `|`: a text may hold a comma), `assignee` (`me`, `none`, a
 * kind such as `agent`, or `kind:id`), `due` (`overdue`, `today`, `week`, `month`, `none` or `range` with `from` and
 * `to` as days), `ready`, `blocked`, `critical` (`yes` or `no`), `sort` and `page` (the list's), and `columns` and `lanes` (the board's).
 */
import { ASSIGNEE_KINDS, PRIORITIES, TASK_STATES, type SORTS, type Assignee, type Priority, type TaskState } from '../../shared/index.ts';
import { ASSIGNEE_KIND_LABELS, PRIORITY_LABELS, STATE_LABELS } from './format.ts';

/** A due-date range in words. */
export const DUE_PRESETS = ['overdue', 'today', 'week', 'month', 'none', 'range'] as const;
export type DuePreset = (typeof DUE_PRESETS)[number];
export const DUE_LABELS: Readonly<Record<DuePreset, string>> = {
  overdue: 'Overdue', today: 'Due today', week: 'Due within a week', month: 'Due within a month', none: 'No due date', range: 'Due between',
};

export type ListSort = (typeof SORTS)[number];
export const SORT_LABELS: Readonly<Record<ListSort, string>> = {
  urgency: 'Most urgent', due: 'Due soonest', priority: 'Highest priority', updated: 'Changed lately', created: 'Newest', name: 'Name', subStatus: 'Sub-status',
};

/** Who the tasks are for: me, nobody, any of a kind, or one assignee. */
export type AssigneeFilter = { readonly me: true } | { readonly none: true } | { readonly kind: Assignee['kind']; readonly id?: string | undefined };

/** A yes/no filter, or none. */
export type Flag = boolean | undefined;

export interface TaskFilters {
  readonly board?: string | undefined;
  readonly parent?: string | undefined;
  readonly text?: string | undefined;
  readonly states: readonly TaskState[];
  readonly types: readonly string[];
  readonly categories: readonly string[];
  readonly priorities: readonly Priority[];
  /** Sub-status texts, matched by text under any state. */
  readonly subStatuses: readonly string[];
  readonly assignee?: AssigneeFilter | undefined;
  readonly due?: DuePreset | undefined;
  /** The range's days (`YYYY-MM-DD`) when `due` is `range`. */
  readonly from?: string | undefined;
  readonly to?: string | undefined;
  readonly ready?: Flag;
  readonly blocked?: Flag;
  readonly critical?: Flag;
}

/** No filters at all. */
export const NO_FILTERS: TaskFilters = { states: [], types: [], categories: [], priorities: [], subStatuses: [] };

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const listOf = (text: string | undefined): string[] => (text ?? '').split(',').map((one) => one.trim()).filter((one) => one !== '');
const oneOf = <T extends string>(choices: readonly T[], text: string | undefined): T | undefined => choices.find((choice) => choice === text);
const flagOf = (text: string | undefined): Flag => (text === 'yes' ? true : text === 'no' ? false : undefined);
const flagText = (flag: Flag): string | undefined => (flag === undefined ? undefined : flag ? 'yes' : 'no');
const blank = (text: string | undefined): string | undefined => (text === undefined || text.trim() === '' ? undefined : text.trim());

/** An assignee filter from its URL text. */
export function assigneeOf(text: string | undefined): AssigneeFilter | undefined {
  if (text === undefined || text === '') { return undefined; }
  if (text === 'me') { return { me: true }; }
  if (text === 'none') { return { none: true }; }
  const at = text.indexOf(':');
  const kind = oneOf(ASSIGNEE_KINDS, at < 0 ? text : text.slice(0, at));
  if (kind === undefined) { return undefined; }
  const id = at < 0 ? undefined : blank(text.slice(at + 1));
  return id === undefined ? { kind } : { kind, id };
}

/** An assignee filter as its URL text. */
export function assigneeText(filter: AssigneeFilter | undefined): string | undefined {
  if (filter === undefined) { return undefined; }
  if ('me' in filter) { return 'me'; }
  if ('none' in filter) { return 'none'; }
  return filter.id === undefined ? filter.kind : `${filter.kind}:${filter.id}`;
}

/** The filters a page's query holds; anything it doesn't understand is left out. */
export function filtersOf(query: Readonly<Record<string, string | undefined>>): TaskFilters {
  const due = oneOf(DUE_PRESETS, query['due']);
  const from = DAY_PATTERN.test(query['from'] ?? '') ? query['from'] : undefined;
  const to = DAY_PATTERN.test(query['to'] ?? '') ? query['to'] : undefined;
  return {
    board: blank(query['board']),
    parent: blank(query['parent']),
    text: blank(query['q']),
    states: listOf(query['state']).flatMap((s) => { const state = oneOf(TASK_STATES, s); return state === undefined ? [] : [state]; }),
    types: listOf(query['type']),
    categories: listOf(query['cat']),
    priorities: listOf(query['priority']).flatMap((p) => { const priority = oneOf(PRIORITIES, p); return priority === undefined ? [] : [priority]; }),
    subStatuses: (query['sub'] ?? '').split('|').map((one) => one.trim()).filter((one) => one !== ''),
    assignee: assigneeOf(query['assignee']),
    due: due === 'range' && from === undefined && to === undefined ? undefined : due,
    ...(due === 'range' ? { from, to } : {}),
    ready: flagOf(query['ready']),
    blocked: flagOf(query['blocked']),
    critical: flagOf(query['critical']),
  };
}

/** The query keys the filters own, each set or `undefined` (removed), for `host.query.set`. */
export function queryOf(filters: TaskFilters): Record<string, string | undefined> {
  const list = (items: readonly string[]): string | undefined => (items.length === 0 ? undefined : items.join(','));
  return {
    board: filters.board, parent: filters.parent, q: blank(filters.text),
    state: list(filters.states), type: list(filters.types), cat: list(filters.categories), priority: list(filters.priorities),
    sub: filters.subStatuses.length === 0 ? undefined : filters.subStatuses.join('|'),
    assignee: assigneeText(filters.assignee),
    due: filters.due, from: filters.due === 'range' ? filters.from : undefined, to: filters.due === 'range' ? filters.to : undefined,
    ready: flagText(filters.ready), blocked: flagText(filters.blocked), critical: flagText(filters.critical),
  };
}

/** A day (`YYYY-MM-DD`) and a time of day as a `When` text in the person's own zone. */
function localWhen(at: Date, withTime: boolean): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const day = `${String(at.getFullYear())}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
  return withTime ? `${day}T${pad(at.getHours())}:${pad(at.getMinutes())}` : day;
}

/** The start of the day `days` from `now`'s, as a `When` text. */
function dayStart(now: number, days: number): string {
  const at = new Date(now);
  at.setHours(0, 0, 0, 0);
  at.setDate(at.getDate() + days);
  return localWhen(at, true);
}

/** The due range's `dueAfter` and `dueBefore`, as `When` texts (`none` has no range: it is filtered on the page). */
export function dueRange(filters: Pick<TaskFilters, 'due' | 'from' | 'to'>, now: number): { dueAfter?: string; dueBefore?: string } {
  switch (filters.due) {
    case 'overdue': return { dueBefore: localWhen(new Date(now), true) };
    case 'today': return { dueAfter: dayStart(now, 0), dueBefore: dayStart(now, 1) };
    case 'week': return { dueAfter: dayStart(now, 0), dueBefore: dayStart(now, 8) };
    case 'month': return { dueAfter: dayStart(now, 0), dueBefore: dayStart(now, 31) };
    case 'range': return {
      ...(filters.from === undefined ? {} : { dueAfter: `${filters.from}T00:00` }),
      // the `to` day is kept whole: before the start of the next day
      ...(filters.to === undefined ? {} : { dueBefore: dayStart(new Date(`${filters.to}T00:00`).getTime(), 1) }),
    };
    case 'none': case undefined: return {};
  }
}

/** Overdue means not finished too: those states, unless the filters chose some. */
const UNFINISHED: readonly TaskState[] = ['open', 'active', 'waiting', 'review', 'failed'];

/** The filters as the args of `tasks/graph` and `tasks/table` (`search` takes the same, less `unassigned`). */
export function argsOf(filters: TaskFilters, now: number): Record<string, unknown> {
  const assignee = filters.assignee;
  const states = filters.states.length > 0 ? filters.states : filters.due === 'overdue' ? UNFINISHED : undefined;
  return {
    ...(filters.board === undefined ? {} : { board: filters.board }),
    ...(filters.parent === undefined ? {} : { parent: filters.parent }),
    ...(filters.text === undefined ? {} : { text: filters.text }),
    ...(states === undefined ? {} : { states: [...states] }),
    ...(filters.types.length === 0 ? {} : { types: [...filters.types] }),
    ...(filters.categories.length === 0 ? {} : { categories: [...filters.categories] }),
    ...(filters.priorities.length === 0 ? {} : { priorities: [...filters.priorities] }),
    ...(filters.subStatuses.length === 0 ? {} : { subStatuses: [...filters.subStatuses] }),
    ...(assignee === undefined ? {} : 'me' in assignee ? { assignee: { me: true } } : 'none' in assignee ? { unassigned: true } : { assignee: assignee.id === undefined ? { kind: assignee.kind } : { kind: assignee.kind, id: assignee.id } }),
    ...dueRange(filters, now),
    ...(filters.ready === undefined ? {} : { ready: filters.ready }),
    ...(filters.blocked === undefined ? {} : { blocked: filters.blocked }),
    ...(filters.critical === undefined ? {} : { critical: filters.critical }),
  };
}

/** The filters as `tasks/search`'s args, with its sort and page: search has no `unassigned` (the page keeps those itself). */
export function searchArgsOf(filters: TaskFilters, now: number, page: { readonly sort?: ListSort | undefined; readonly offset: number; readonly limit: number }): Record<string, unknown> {
  const { unassigned: _unassigned, ...rest } = argsOf(filters, now);
  return { ...rest, ...(page.sort === undefined ? {} : { sort: page.sort }), limit: page.limit, ...(page.offset > 0 ? { cursor: String(page.offset) } : {}) };
}

/** Whether a task passes the filters the server can't apply (no due date; nobody assigned, for search). */
export function keepsOnPage(filters: TaskFilters, task: { readonly due?: Date | undefined; readonly assignee?: unknown }): boolean {
  if (filters.due === 'none' && task.due !== undefined) { return false; }
  if (filters.assignee !== undefined && 'none' in filters.assignee && task.assignee !== undefined) { return false; }
  return true;
}

/** One set filter, in words, with the query keys that clear it. */
export interface FilterPill {
  readonly key: string;
  readonly label: string;
  readonly clear: Readonly<Record<string, undefined>>;
}

/** Names for ids the pills show (boards, types, categories, assignees, a parent). */
export interface PillNames {
  board?(id: string): string | undefined;
  type?(key: string): string | undefined;
  category?(key: string): string | undefined;
  task?(id: string): string | undefined;
  state?(state: TaskState): string;
  priority?(priority: Priority): string;
}

/** What is set, in words, each with what clears it; the board and the words searched have their own controls. */
export function pillsOf(filters: TaskFilters, names: PillNames = {}): FilterPill[] {
  const pills: FilterPill[] = [];
  const add = (key: string, label: string, ...keys: string[]) => { pills.push({ key, label, clear: Object.fromEntries((keys.length === 0 ? [key] : keys).map((k) => [k, undefined])) }); };
  if (filters.parent !== undefined) { add('parent', `Under ${names.task?.(filters.parent) ?? 'a task'}`); }
  if (filters.states.length > 0) { add('state', filters.states.map((s) => names.state?.(s) ?? STATE_LABELS[s]).join(' or ')); }
  if (filters.assignee !== undefined) {
    const a = filters.assignee;
    add('assignee', 'me' in a ? 'Assigned to me' : 'none' in a ? 'Nobody assigned' : a.id === undefined ? `Any ${ASSIGNEE_KIND_LABELS[a.kind].toLowerCase()}` : `Assigned to ${a.id}`);
  }
  if (filters.types.length > 0) { add('type', `Type: ${filters.types.map((t) => names.type?.(t) ?? t).join(', ')}`); }
  if (filters.categories.length > 0) { add('cat', `Category: ${filters.categories.map((c) => names.category?.(c) ?? c).join(', ')}`); }
  if (filters.priorities.length > 0) { add('priority', filters.priorities.map((p) => names.priority?.(p) ?? PRIORITY_LABELS[p]).join(' or ')); }
  if (filters.subStatuses.length > 0) { add('sub', `Sub-status: ${filters.subStatuses.join(', ')}`); }
  if (filters.due !== undefined) {
    const range = filters.due === 'range' ? `Due ${filters.from ?? '…'} to ${filters.to ?? '…'}` : DUE_LABELS[filters.due];
    add('due', range, 'due', 'from', 'to');
  }
  if (filters.ready !== undefined) { add('ready', filters.ready ? 'Ready' : 'Not ready'); }
  if (filters.blocked !== undefined) { add('blocked', filters.blocked ? 'Blocked' : 'Not blocked'); }
  if (filters.critical !== undefined) { add('critical', filters.critical ? 'On the critical path' : 'Off the critical path'); }
  return pills;
}

/** How many filters are set (the board and words aside), for the filter button's count. */
export function filterCount(filters: TaskFilters): number {
  return pillsOf(filters).length;
}
