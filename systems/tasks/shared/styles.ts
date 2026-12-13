/**
 * How tasks look, and their sub-statuses, as an admin sets them in the tasks config (every field optional; the
 * built-in colours, icons and labels are the defaults):
 *
 * - **Styles**: each state's colour, icon and label; each priority's colour and icon; the colours of the overdue,
 *   critical and blocked markers; each relation kind's colour (graph and gantt edges). Task types and categories are
 *   records with their own colour and icon (edited on the setup page); `styleOf` reads them the same way, so the pages
 *   ask one function for the look of anything.
 * - **Sub-statuses**: per state, an ordered list of sub-statuses (`{ text, color? }`) and a default. A task's
 *   `subStatus` is one of its state's texts (matched with spaces trimmed and case ignored, kept as configured); it is
 *   information only. Every state change sets it to the new state's default, or clears it (`subStatusAfterMove`).
 *   When the config changes, a task keeps a sub-status its state no longer lists, shown as unlisted, until its next
 *   state change.
 * - **Grouping**: sub-statuses group by their text across states (`subStatusKey`): "Waiting on vendor" under open and
 *   under active is one board column or lane, shown with its first configured spelling (`subStatusGroups`).
 *
 * Pure, so the server and the pages share it, and it is tested.
 */
import { g, type Infer } from '@fnloom/sdk';
import { RELATION_KINDS, type RelationKind } from './graph.ts';
import { PRIORITIES, TASK_STATES, type Priority, type TaskState } from './states.ts';

/** A colour in the config: `#rgb`, `#rrggbb` or `#rrggbbaa` (the graph and gantt draw hex). */
export const Color = g.text({ pattern: '^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$' });
/** An icon from the app's icon set, by name (`check`, `clock`, `warning`, `play`, `pause`, `eye`, `flag`…). */
export const IconName = g.text({ minLength: 1, maxLength: 64, pattern: '^[a-z0-9][a-z0-9-]*$' });
/** A sub-status's words, as an admin writes it ("Waiting on vendor"). */
export const SubStatusText = g.text({ minLength: 1, maxLength: 80 });

/** One sub-status of a state. */
export const SubStatusDef = g.obj({
  text: g.field(SubStatusText, { docs: 'What it says ("Waiting on vendor"). The same text under two states is one column or lane on the board.' }),
  color: g.field(g.optional(Color), { docs: 'Its colour (hex, `#d08a1e`); default the state\'s.' }),
});
export type SubStatusDef = Infer<typeof SubStatusDef>;

/** How one state looks, and its sub-statuses. */
export const StateStyle = g.obj({
  state: g.enum([...TASK_STATES]),
  label: g.field(g.optional(g.text({ minLength: 1, maxLength: 40 })), { docs: 'Its name on the pages (default: Draft, Open, Active, Waiting, In review, Failed, Done, Cancelled).' }),
  color: g.field(g.optional(Color), { docs: 'Its colour (hex); default the built-in one.' }),
  icon: g.field(g.optional(IconName), { docs: 'Its icon, by name from the app\'s icon set.' }),
  subStatuses: g.field(g.optional(g.list(SubStatusDef, { maxLength: 50 })), { docs: 'The sub-statuses a task in this state may have, in order; none: no sub-status.' }),
  defaultSubStatus: g.field(g.optional(SubStatusText), { docs: 'The sub-status a task gets when it moves into this state: one of the texts above; absent: none.' }),
});
export type StateStyle = Infer<typeof StateStyle>;

/** How one priority looks. */
export const PriorityStyle = g.obj({
  priority: g.enum([...PRIORITIES]),
  color: g.field(g.optional(Color), { docs: 'Its colour (hex).' }),
  icon: g.field(g.optional(IconName), { docs: 'Its icon, by name from the app\'s icon set.' }),
});
export type PriorityStyle = Infer<typeof PriorityStyle>;

/** The markers' colours. */
export const MarkerColors = g.obj({
  overdue: g.field(g.optional(Color), { docs: 'A task past its due date (the graph\'s ring, the late due date).' }),
  critical: g.field(g.optional(Color), { docs: 'A task on the critical path.' }),
  blocked: g.field(g.optional(Color), { docs: 'A task waiting on an open blocker.' }),
});

/** How one relation kind's edges look in the graph and the gantt. */
export const RelationStyle = g.obj({
  kind: g.enum([...RELATION_KINDS]),
  color: g.field(g.optional(Color), { docs: 'Its edges\' colour (hex).' }),
});

/** The config's style fields (beside the limits in `TasksConfig`). */
export const styleFields = {
  states: g.field(g.optional(g.list(StateStyle, { maxLength: 8 })), { docs: 'Each state\'s label, colour, icon and sub-statuses (one entry per state; a state left out keeps the defaults).' }),
  priorities: g.field(g.optional(g.list(PriorityStyle, { maxLength: 5 })), { docs: 'Each priority\'s colour and icon.' }),
  markers: g.field(g.optional(MarkerColors), { docs: 'The colours of the overdue, critical and blocked markers.' }),
  relations: g.field(g.optional(g.list(RelationStyle, { maxLength: 6 })), { docs: 'Each relation kind\'s edge colour in the graph and the gantt.' }),
};
export const TaskStyles = g.obj(styleFields);
export type TaskStyles = Infer<typeof TaskStyles>;

// ── Defaults ────────────────────────────────────────────────────────────────

/** A default colour: `[light, dark]`. */
type Pair = readonly [string, string];

/** The built-in look of each state (its node colour in the graph, its label, an icon). */
export const STATE_STYLE_DEFAULTS: Readonly<Record<TaskState, { readonly color: Pair; readonly icon: string; readonly label: string }>> = {
  draft: { color: ['#9aa0ab', '#6b717c'], icon: 'edit', label: 'Draft' },
  open: { color: ['#5b7bd5', '#7d98e6'], icon: 'circle', label: 'Open' },
  active: { color: ['#d08a1e', '#e6a33f'], icon: 'play', label: 'Active' },
  waiting: { color: ['#9a7fd1', '#b29ce3'], icon: 'pause', label: 'Waiting' },
  review: { color: ['#2a9bb5', '#4cb8d1'], icon: 'eye', label: 'In review' },
  failed: { color: ['#c8414a', '#e0626b'], icon: 'error', label: 'Failed' },
  done: { color: ['#2f9467', '#4cb383'], icon: 'success', label: 'Done' },
  cancelled: { color: ['#a3a7b0', '#5d626b'], icon: 'x', label: 'Cancelled' },
};

/** The built-in look of each priority. */
export const PRIORITY_STYLE_DEFAULTS: Readonly<Record<Priority, { readonly color: Pair; readonly icon: string; readonly label: string }>> = {
  urgent: { color: ['#c8414a', '#e0626b'], icon: 'warning', label: 'Urgent' },
  high: { color: ['#d06a2c', '#e68a4f'], icon: 'arrow-up', label: 'High' },
  normal: { color: ['#5b7bd5', '#7d98e6'], icon: 'minus', label: 'Normal' },
  low: { color: ['#7a8090', '#9aa0ab'], icon: 'chevron-down', label: 'Low' },
  none: { color: ['#a3a7b0', '#5d626b'], icon: 'dot', label: 'No priority' },
};

export const MARKERS = ['overdue', 'critical', 'blocked'] as const;
export type Marker = (typeof MARKERS)[number];
/** The built-in look of the markers (overdue: the graph's ring; critical: its double border). */
export const MARKER_STYLE_DEFAULTS: Readonly<Record<Marker, { readonly color: Pair; readonly icon: string; readonly label: string }>> = {
  overdue: { color: ['#d92d3a', '#ff5a66'], icon: 'clock', label: 'Overdue' },
  critical: { color: ['#14161a', '#f5f6f8'], icon: 'timeline', label: 'Critical' },
  blocked: { color: ['#b7791f', '#e0a53a'], icon: 'stop', label: 'Blocked' },
};

/** The built-in look of each relation kind's edges. */
export const RELATION_STYLE_DEFAULTS: Readonly<Record<RelationKind, { readonly color: Pair; readonly icon: string; readonly label: string }>> = {
  blocks: { color: ['#8b909b', '#8a8f9a'], icon: 'arrow-right', label: 'Blocks' },
  parent: { color: ['#8b909b', '#8a8f9a'], icon: 'tree', label: 'Parent of' },
  related: { color: ['#8b909b', '#8a8f9a'], icon: 'link', label: 'Related' },
  duplicate: { color: ['#8b909b', '#8a8f9a'], icon: 'copy', label: 'Duplicates' },
  repeat: { color: ['#8b909b', '#8a8f9a'], icon: 'refresh', label: 'Repeats' },
  discovered: { color: ['#8b909b', '#8a8f9a'], icon: 'search', label: 'Found while doing' },
};

/** A type, a category or a sub-status with no colour of its own. */
export const NEUTRAL_COLOR: Pair = ['#7a8090', '#9aa0ab'];
export const TYPE_ICON_DEFAULT = 'layers';
export const CATEGORY_ICON_DEFAULT = 'hash';

// ── The resolver ────────────────────────────────────────────────────────────

/** What `styleOf` can look up. */
export const STYLE_KINDS = ['state', 'priority', 'marker', 'relation', 'type', 'category', 'subStatus'] as const;
export type StyleKind = (typeof STYLE_KINDS)[number];

/** A type or a category record, as far as its look goes: its id (what a task names) and key. */
export interface Styled {
  readonly id?: string | undefined;
  readonly key: string;
  readonly label?: string | undefined;
  readonly color?: string | undefined;
  readonly icon?: string | undefined;
}

/** Where looks come from: the tasks config (`setup_records` gives its `styles`), and the type and category records. */
export interface StyleSource {
  readonly styles?: TaskStyles | undefined;
  readonly types?: readonly Styled[] | undefined;
  readonly categories?: readonly Styled[] | undefined;
}

/** How something looks. `custom`: the admin (or the record) set its colour; false: the built-in one. */
export interface Style {
  readonly color: string;
  readonly icon: string | undefined;
  readonly label: string;
  readonly custom: boolean;
}

/** Options of `styleOf`: the theme shown (built-in colours have a light and a dark one), and for a sub-status the state it is under. */
export interface StyleOptions {
  readonly dark?: boolean | undefined;
  readonly state?: TaskState | undefined;
}

const isState = (key: string): key is TaskState => TASK_STATES.some((s) => s === key);
const isPriority = (key: string): key is Priority => PRIORITIES.some((p) => p === key);
const isMarker = (key: string): key is Marker => MARKERS.some((m) => m === key);
const isRelation = (key: string): key is RelationKind => RELATION_KINDS.some((r) => r === key);

/** A state's config entry (the first one, if an admin wrote two). */
export function stateStyleOf(styles: TaskStyles | undefined, state: TaskState): StateStyle | undefined {
  return styles?.states?.find((entry) => entry.state === state);
}

/**
 * How one thing looks: a state, a priority, a marker (`overdue`, `critical`, `blocked`), a relation kind, a task type
 * or category (by id, as a task names it, or by key, from `source.types` and `source.categories`), or a sub-status (by text, matched across states;
 * `options.state` prefers that state's entry). The admin's colour, icon and label win; the built-in ones fill the rest.
 * Something unknown reads as neutral, labelled with its key.
 */
export function styleOf(source: StyleSource | undefined, kind: StyleKind, key: string, options: StyleOptions = {}): Style {
  const shade = (pair: Pair): string => pair[options.dark === true ? 1 : 0];
  const make = (given: { color?: string | undefined; icon?: string | undefined; label?: string | undefined }, base: { color: Pair; icon?: string | undefined; label: string }): Style => ({
    color: given.color ?? shade(base.color),
    icon: given.icon ?? base.icon,
    label: given.label ?? base.label,
    custom: given.color !== undefined,
  });
  const styles = source?.styles;
  switch (kind) {
    case 'state': {
      if (!isState(key)) { break; }
      const entry = stateStyleOf(styles, key);
      return make({ color: entry?.color, icon: entry?.icon, label: entry?.label }, STATE_STYLE_DEFAULTS[key]);
    }
    case 'priority': {
      if (!isPriority(key)) { break; }
      const entry = styles?.priorities?.find((p) => p.priority === key);
      return make({ color: entry?.color, icon: entry?.icon }, PRIORITY_STYLE_DEFAULTS[key]);
    }
    case 'marker': {
      if (!isMarker(key)) { break; }
      return make({ color: styles?.markers?.[key] }, MARKER_STYLE_DEFAULTS[key]);
    }
    case 'relation': {
      if (!isRelation(key)) { break; }
      return make({ color: styles?.relations?.find((r) => r.kind === key)?.color }, RELATION_STYLE_DEFAULTS[key]);
    }
    case 'type':
    case 'category': {
      const list = kind === 'type' ? source?.types : source?.categories;
      const record = list?.find((item) => item.id === key) ?? list?.find((item) => item.key === key);
      return make({ color: record?.color, icon: record?.icon, label: record?.label }, { color: NEUTRAL_COLOR, icon: kind === 'type' ? TYPE_ICON_DEFAULT : CATEGORY_ICON_DEFAULT, label: key });
    }
    case 'subStatus': {
      const found = findSubStatus(styles, key, options.state);
      const stateColor = found?.state === undefined ? undefined : styleOf(source, 'state', found.state, options).color;
      return {
        color: found?.def.color ?? stateColor ?? shade(NEUTRAL_COLOR),
        icon: undefined,
        label: found?.def.text ?? key.trim(),
        custom: found?.def.color !== undefined,
      };
    }
  }
  return { color: shade(NEUTRAL_COLOR), icon: undefined, label: key, custom: false };
}

// ── Sub-statuses ────────────────────────────────────────────────────────────

/**
 * A sub-status's grouping key: its text with spaces trimmed (and runs of spaces as one) and case ignored; `''` for
 * none. Two sub-statuses with the same key are one column or lane, whatever state they are under.
 */
export function subStatusKey(text: string | undefined | null): string {
  return text === undefined || text === null ? '' : text.trim().replace(/\s+/g, ' ').toLowerCase();
}

/** A state's sub-statuses, in order, each text once (the first spelling kept). */
export function subStatusesOf(styles: TaskStyles | undefined, state: TaskState): SubStatusDef[] {
  const seen = new Set<string>();
  const out: SubStatusDef[] = [];
  for (const def of stateStyleOf(styles, state)?.subStatuses ?? []) {
    const key = subStatusKey(def.text);
    if (key === '' || seen.has(key)) { continue; }
    seen.add(key);
    out.push({ ...def, text: def.text.trim() });
  }
  return out;
}

/** The configured spelling of a sub-status under a state, or undefined when the state doesn't list it. */
export function matchSubStatus(styles: TaskStyles | undefined, state: TaskState, text: string | undefined): string | undefined {
  const key = subStatusKey(text);
  if (key === '') { return undefined; }
  return subStatusesOf(styles, state).find((def) => subStatusKey(def.text) === key)?.text;
}

/** The sub-status a task gets when it moves into a state: the state's default when it is one of its texts, else none. */
export function defaultSubStatus(styles: TaskStyles | undefined, state: TaskState): string | undefined {
  return matchSubStatus(styles, state, stateStyleOf(styles, state)?.defaultSubStatus);
}

/** Whether a task's sub-status is one its state lists (no sub-status is never unlisted). */
export function isListedSubStatus(styles: TaskStyles | undefined, state: TaskState, text: string | undefined): boolean {
  return subStatusKey(text) === '' || matchSubStatus(styles, state, text) !== undefined;
}

/** Why a sub-status can't be set on a task in a state, in words a model can act on; undefined when it can. */
export function subStatusProblem(styles: TaskStyles | undefined, state: TaskState, text: string): string | undefined {
  if (matchSubStatus(styles, state, text) !== undefined) { return undefined; }
  const listed = subStatusesOf(styles, state).map((def) => `"${def.text}"`);
  const label = styleOf({ styles }, 'state', state).label;
  return listed.length === 0
    ? `A task that is ${state} (${label}) has no sub-statuses: the tasks config lists none for it.`
    : `"${text.trim()}" is not a sub-status of ${state} (${label}); it is one of ${listed.join(', ')}.`;
}

/**
 * The sub-status a task has after it is saved. On a state change it becomes the new state's default (or none),
 * unless the same change sets a different sub-status the new state lists (kept, in its configured spelling). With no
 * state change it is left as it is (an unlisted one too: it is shown as unlisted until the next state change).
 */
export function subStatusAfterMove(
  styles: TaskStyles | undefined,
  before: { readonly state: TaskState; readonly subStatus?: string | undefined } | undefined,
  after: { readonly state: TaskState; readonly subStatus?: string | undefined },
): string | undefined {
  if (before !== undefined && before.state === after.state) { return after.subStatus; }
  const chosen = subStatusKey(after.subStatus);
  if (chosen !== '' && (before === undefined || chosen !== subStatusKey(before.subStatus))) {
    const listed = matchSubStatus(styles, after.state, after.subStatus);
    if (listed !== undefined) { return listed; }
  }
  return defaultSubStatus(styles, after.state);
}

/** A sub-status found by text: its entry and the state it is under (`prefer` first, then the states in order). */
function findSubStatus(styles: TaskStyles | undefined, text: string, prefer?: TaskState): { def: SubStatusDef; state: TaskState } | undefined {
  const key = subStatusKey(text);
  if (key === '') { return undefined; }
  const order = prefer === undefined ? TASK_STATES : [prefer, ...TASK_STATES.filter((s) => s !== prefer)];
  for (const state of order) {
    const def = subStatusesOf(styles, state).find((d) => subStatusKey(d.text) === key);
    if (def !== undefined) { return { def, state }; }
  }
  return undefined;
}

/** One board column or lane of sub-statuses: every state's sub-status with this text. */
export interface SubStatusGroup {
  /** `subStatusKey` of its text; `''` is the group of tasks with no sub-status. */
  readonly key: string;
  /** The first configured spelling (else the first task's), or "No sub-status". */
  readonly label: string;
  /** The first configured colour for it, if any. */
  readonly color: string | undefined;
  /** The states that list it, in order. */
  readonly states: readonly TaskState[];
  /** False when no state lists it (tasks kept a sub-status the config dropped). */
  readonly listed: boolean;
}

/** What "no sub-status" is called. */
export const NO_SUB_STATUS = 'No sub-status';

/**
 * The sub-status groups for a board's columns or lanes: every configured text once, in the states' order and then
 * each state's own order, merging the same text under different states; then texts tasks have that no state lists
 * (from `present`); then "no sub-status" when `present` has a task with none (or always with `withNone`).
 */
export function subStatusGroups(styles: TaskStyles | undefined, present: Iterable<string | undefined> = [], options: { readonly withNone?: boolean } = {}): SubStatusGroup[] {
  const groups = new Map<string, { label: string; color: string | undefined; states: TaskState[]; listed: boolean }>();
  for (const state of TASK_STATES) {
    for (const def of subStatusesOf(styles, state)) {
      const key = subStatusKey(def.text);
      const had = groups.get(key);
      if (had === undefined) { groups.set(key, { label: def.text, color: def.color, states: [state], listed: true }); continue; }
      if (!had.states.includes(state)) { had.states.push(state); }
      had.color ??= def.color;
    }
  }
  let none = options.withNone === true;
  for (const text of present) {
    const key = subStatusKey(text);
    if (key === '') { none = true; continue; }
    if (!groups.has(key)) { groups.set(key, { label: (text ?? '').trim(), color: undefined, states: [], listed: false }); }
  }
  const out: SubStatusGroup[] = [...groups].map(([key, g]) => ({ key, label: g.label, color: g.color, states: g.states, listed: g.listed }));
  if (none) { out.push({ key: '', label: NO_SUB_STATUS, color: undefined, states: [], listed: true }); }
  return out;
}

/** The group a task falls in by its sub-status (its key and label), and whether its state lists it. */
export function subStatusGroupOf(styles: TaskStyles | undefined, task: { readonly state: TaskState; readonly subStatus?: string | undefined }): { key: string; label: string; listed: boolean } {
  const key = subStatusKey(task.subStatus);
  if (key === '') { return { key, label: NO_SUB_STATUS, listed: true }; }
  return { key, label: findSubStatus(styles, task.subStatus ?? '', task.state)?.def.text ?? (task.subStatus ?? '').trim(), listed: isListedSubStatus(styles, task.state, task.subStatus) };
}

/**
 * What is wrong with the config's styles, for the config page: a state or priority written twice, a sub-status
 * written twice under one state, a default that isn't one of its state's sub-statuses.
 */
export function styleProblems(styles: TaskStyles | undefined): Array<{ path: string; message: string }> {
  const problems: Array<{ path: string; message: string }> = [];
  const twice = <T>(items: readonly T[] | undefined, keyOf: (item: T) => string, path: string, what: string): void => {
    const seen = new Set<string>();
    for (const [i, item] of (items ?? []).entries()) {
      const key = keyOf(item);
      if (seen.has(key)) { problems.push({ path: `${path}.${String(i)}`, message: `${what} "${key}" is written twice; the first one is used` }); }
      seen.add(key);
    }
  };
  twice(styles?.states, (s) => s.state, 'states', 'The state');
  twice(styles?.priorities, (p) => p.priority, 'priorities', 'The priority');
  twice(styles?.relations, (r) => r.kind, 'relations', 'The relation kind');
  for (const [i, entry] of (styles?.states ?? []).entries()) {
    twice(entry.subStatuses, (d) => subStatusKey(d.text), `states.${String(i)}.subStatuses`, 'The sub-status');
    if (entry.defaultSubStatus !== undefined && !(entry.subStatuses ?? []).some((d) => subStatusKey(d.text) === subStatusKey(entry.defaultSubStatus))) {
      problems.push({ path: `states.${String(i)}.defaultSubStatus`, message: `"${entry.defaultSubStatus}" is not one of ${entry.state}'s sub-statuses` });
    }
  }
  return problems;
}
