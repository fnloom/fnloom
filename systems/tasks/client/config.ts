/**
 * tasks' config page's logic (`TasksConfig.vue`): the config it starts from, a limit set or left out for its default,
 * which executor targets people may use, how states, priorities, markers and relations look, each state's sub-statuses
 * (`withSubStatus`), and the problems to fix before saving (by field path, in words). Every limit
 * is optional; a blank one is left out of the config, so the default (`LIMIT_DEFAULTS`) applies and follows later
 * versions.
 */
import type { ConfigOf } from '@fnloom/sdk';
import type { ConfigProblems } from '@fnloom/sdk/client-ui/state';
import { EXECUTOR_TARGETS, LIMIT_DEFAULTS, styleProblems, subStatusKey, type ExecutorTargetKind, type Marker, type Priority, type RelationKind, type TaskState, type TasksContract } from '../shared/index.ts';

/** tasks' config. */
export type TasksConfig = ConfigOf<TasksContract['defs']>;

/** Every limit at its default. */
export const EMPTY_CONFIG: TasksConfig = {};

/** The limits set by a number (a count, or a time in milliseconds). */
export type NumberLimit = 'lease' | 'agentChangesPerRun' | 'agentChangesPerDay' | 'tasksPerCall' | 'tasksPerBoard' | 'relationsPerTask' | 'levelParallel' | 'levelWait';

/** A limit set, or left out (blank) for its default. */
export function withLimit(config: TasksConfig, key: NumberLimit, value: number | undefined): TasksConfig {
  const { [key]: _old, ...rest } = config;
  return value === undefined ? rest : { ...rest, [key]: value };
}

/** Each executor target in words. */
export const TARGET_WORDS: Readonly<Record<ExecutorTargetKind, { label: string; help: string }>> = {
  fn: { label: 'An agent fn', help: 'The task goes to an agent fn on this hub, which works on it as its owner.' },
  chat: { label: 'A chat', help: 'The task is sent into a chat, where its agent works on it with the people in it.' },
  claude: { label: 'A Claude Code session', help: 'The task goes to Claude Code on a machine linked to the hub, in a folder its owner picks.' },
  hub: { label: 'Another hub', help: 'The task goes to another hub’s MCP endpoint (fnloom Enterprise).' },
};

/** The executor targets allowed: the config's, else every one. */
export function targetsOf(config: TasksConfig): readonly ExecutorTargetKind[] {
  return config.executorTargets ?? LIMIT_DEFAULTS.executorTargets;
}

/** Allow or refuse one target; every one allowed is left out (the default, which grows with the edition). */
export function withTarget(config: TasksConfig, target: ExecutorTargetKind, on: boolean): TasksConfig {
  const now = targetsOf(config);
  const next = EXECUTOR_TARGETS.filter((t) => (t === target ? on : now.includes(t)));
  const { executorTargets: _old, ...rest } = config;
  return next.length === EXECUTOR_TARGETS.length ? rest : { ...rest, executorTargets: next };
}

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** The problems to fix before saving: whole numbers in range, times in range, a day's cap no lower than a run's. */
export function tasksProblems(config: TasksConfig): ConfigProblems {
  const out: Record<string, string[]> = {};
  const whole = (key: NumberLimit, max?: number) => {
    const value = config[key];
    if (value === undefined) { return; }
    if (value < 1 || !Number.isInteger(value)) { out[key] = ['A whole number, 1 or more.']; } else if (max !== undefined && value > max) { out[key] = [`At most ${max.toLocaleString('en')}.`]; }
  };
  whole('agentChangesPerRun'); whole('agentChangesPerDay'); whole('tasksPerCall', 1_000); whole('tasksPerBoard'); whole('relationsPerTask'); whole('levelParallel', 64);
  if (config.lease !== undefined && (config.lease < MINUTE || config.lease > DAY)) { out['lease'] = ['Between a minute and a day: shorter claims run out mid-task, longer ones hold up tasks nobody is working on.']; }
  if (config.levelWait !== undefined && (config.levelWait < MINUTE || config.levelWait > 7 * DAY)) { out['levelWait'] = ['Between a minute and a week.']; }
  const perRun = config.agentChangesPerRun ?? LIMIT_DEFAULTS.agentChangesPerRun;
  const perDay = config.agentChangesPerDay ?? LIMIT_DEFAULTS.agentChangesPerDay;
  if (out['agentChangesPerDay'] === undefined && out['agentChangesPerRun'] === undefined && perDay < perRun) { out['agentChangesPerDay'] = [`At least the changes one run may make (${perRun.toLocaleString('en')}).`]; }
  return { ...out, ...styleProblemsOf(config) };
}

// ── styles and sub-statuses ──────────────────────────────────────────────────

/** A state's config entry, as the page edits it. */
export type StateEntry = NonNullable<TasksConfig['states']>[number];
type PriorityEntry = NonNullable<TasksConfig['priorities']>[number];
type RelationEntry = NonNullable<TasksConfig['relations']>[number];
type SubStatusEntry = NonNullable<StateEntry['subStatuses']>[number];

/** An object without its undefined fields (a cleared colour or icon is left out, so the default applies). */
function defined<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T; // eslint-disable-line @typescript-eslint/consistent-type-assertions -- the same object, less its undefined fields
}

/** A list of entries keyed by `key`, one upserted (and left out when only its key is left); the list left out when empty. */
function upsert<E extends object, K extends keyof E>(list: readonly E[] | undefined, key: K, value: E[K], patch: Partial<E>): E[] | undefined {
  const old = list?.find((e) => e[key] === value);
  const next = defined({ ...(old ?? {}), ...patch, [key]: value } as E); // eslint-disable-line @typescript-eslint/consistent-type-assertions -- the entry, its key kept
  const empty = Object.keys(next).every((k) => k === key || (Array.isArray(next[k as keyof E]) && (next[k as keyof E] as unknown[]).length === 0)); // eslint-disable-line @typescript-eslint/consistent-type-assertions -- keys of the entry itself
  const rest = (list ?? []).filter((e) => e[key] !== value);
  const all = empty ? rest : old === undefined ? [...rest, next] : (list ?? []).map((e) => (e[key] === value ? next : e));
  return all.length === 0 ? undefined : all;
}

/** The config with a list set, or left out when it is undefined. */
function withList<K extends 'states' | 'priorities' | 'relations'>(config: TasksConfig, key: K, list: TasksConfig[K] | undefined): TasksConfig {
  const { [key]: _old, ...rest } = config;
  return list === undefined ? rest : { ...rest, [key]: list };
}

/** A state's entry (or none yet). */
export function stateEntry(config: TasksConfig, state: TaskState): StateEntry | undefined {
  return config.states?.find((e) => e.state === state);
}

/** Change a state's label, colour, icon or sub-statuses; a field set to undefined goes back to its default. */
export function withStateStyle(config: TasksConfig, state: TaskState, patch: Partial<Omit<StateEntry, 'state'>>): TasksConfig {
  return withList(config, 'states', upsert<StateEntry, 'state'>(config.states, 'state', state, patch));
}

/** Change a priority's colour or icon. */
export function withPriorityStyle(config: TasksConfig, priority: Priority, patch: Partial<Omit<PriorityEntry, 'priority'>>): TasksConfig {
  return withList(config, 'priorities', upsert<PriorityEntry, 'priority'>(config.priorities, 'priority', priority, patch));
}

/** Change a relation kind's colour. */
export function withRelationColor(config: TasksConfig, kind: RelationKind, color: string | undefined): TasksConfig {
  return withList(config, 'relations', upsert<RelationEntry, 'kind'>(config.relations, 'kind', kind, { color }));
}

/** Change a marker's colour. */
export function withMarker(config: TasksConfig, marker: Marker, color: string | undefined): TasksConfig {
  const markers = defined({ ...(config.markers ?? {}), [marker]: color });
  const { markers: _old, ...rest } = config;
  return Object.keys(markers).length === 0 ? rest : { ...rest, markers };
}

/** The sub-status edits a state's list takes. */
export type SubStatusEdit =
  | { readonly kind: 'add'; readonly text: string }
  | { readonly kind: 'remove'; readonly at: number }
  | { readonly kind: 'move'; readonly at: number; readonly by: -1 | 1 }
  | { readonly kind: 'text'; readonly at: number; readonly text: string }
  | { readonly kind: 'color'; readonly at: number; readonly color: string | undefined }
  | { readonly kind: 'default'; readonly text: string | undefined };

/**
 * Edit a state's sub-statuses: add one (trimmed; one already there, by text, isn't added twice), remove, move up or
 * down, rename (the default follows it), recolour, or choose the default (undefined: none). Removing the default
 * clears it.
 */
export function withSubStatus(config: TasksConfig, state: TaskState, edit: SubStatusEdit): TasksConfig {
  const entry = stateEntry(config, state);
  const list: SubStatusEntry[] = [...(entry?.subStatuses ?? [])];
  let fallback = entry?.defaultSubStatus;
  switch (edit.kind) {
    case 'add': {
      const text = edit.text.trim();
      if (text === '' || list.some((s) => subStatusKey(s.text) === subStatusKey(text))) { return config; }
      list.push({ text });
      break;
    }
    case 'remove': {
      const gone = list.splice(edit.at, 1)[0];
      if (gone !== undefined && subStatusKey(gone.text) === subStatusKey(fallback)) { fallback = undefined; }
      break;
    }
    case 'move': {
      const to = edit.at + edit.by;
      const item = list[edit.at];
      if (item === undefined || to < 0 || to >= list.length) { return config; }
      list.splice(edit.at, 1);
      list.splice(to, 0, item);
      break;
    }
    case 'text': {
      const old = list[edit.at];
      if (old === undefined) { return config; }
      if (subStatusKey(old.text) === subStatusKey(fallback)) { fallback = edit.text; }
      list[edit.at] = { ...old, text: edit.text };
      break;
    }
    case 'color': {
      const old = list[edit.at];
      if (old === undefined) { return config; }
      list[edit.at] = defined({ text: old.text, color: edit.color });
      break;
    }
    case 'default': fallback = edit.text; break;
  }
  return withStateStyle(config, state, { subStatuses: list.length === 0 ? undefined : list, defaultSubStatus: list.length === 0 ? undefined : fallback });
}

/** The style problems by field path, in words (`styleProblems`, and a sub-status left blank). */
export function styleProblemsOf(config: TasksConfig): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const add = (path: string, message: string) => { out[path] = [...(out[path] ?? []), message]; };
  for (const p of styleProblems(config)) { add(p.path, `${p.message}.`); }
  for (const [i, entry] of (config.states ?? []).entries()) {
    for (const [j, sub] of (entry.subStatuses ?? []).entries()) {
      if (sub.text.trim() === '') { add(`states.${String(i)}.subStatuses.${String(j)}.text`, 'Give the sub-status some words, or remove it.'); }
    }
  }
  return out;
}
