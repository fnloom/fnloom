/**
 * The views' reads, kept live: each watches the page's filters (the URL) and the context's `version` (a change made
 * on the page), reads again, and drops an answer that a newer read has overtaken.
 *
 * - `useTaskGraph`: `tasks/graph` (the tree, board and graph views, and the home page).
 * - `useTaskTable`: `tasks/table` (the gantt).
 * - `useTaskList`: `tasks/search`, sorted and a page at a time (the list view).
 */
import type { ResultTable } from '@fnloom/core';
import { computed, ref, shallowRef, watch, type Ref } from 'vue';
import type { TaskBrief, TaskRow } from '../shared/index.ts';
import { useTasks } from './context.ts';
import { argsOf, filtersOf, keepsOnPage, searchArgsOf, type ListSort, type TaskFilters } from './logic/filters.ts';
import { problemText, readTasks, type ReadResult } from './state.ts';

/** A relation as `tasks/graph` gives it. */
export type ViewRelation = ReadResult<'graph'>['relations'][number];

/** A read's state. */
export interface Loaded {
  readonly loading: Ref<boolean>;
  readonly loaded: Ref<boolean>;
  readonly problem: Ref<string>;
  reload(): void;
}

/** Read `read` now and again whenever `key` changes, keeping only the newest answer. */
function live<T>(key: () => unknown, read: () => Promise<T>, apply: (value: T) => void, fallback: string): Loaded {
  const loading = ref(true);
  const loaded = ref(false);
  const problem = ref('');
  let turn = 0;
  const reload = () => {
    const mine = ++turn;
    loading.value = !loaded.value;
    read().then((value) => {
      if (mine !== turn) { return; }
      apply(value);
      problem.value = '';
      loaded.value = true;
    }).catch((error: unknown) => {
      if (mine === turn) { problem.value = problemText(error, fallback); }
    }).finally(() => {
      if (mine === turn) { loading.value = false; }
    });
  };
  watch(key, reload, { immediate: true });
  return { loading, loaded, problem, reload };
}

/** The filters the page's URL holds, with fixed ones laid over them (the home page's own). */
export function useFilters(fixed: Partial<TaskFilters> = {}): Readonly<Ref<TaskFilters>> {
  const { host } = useTasks();
  return computed(() => ({ ...filtersOf(host.query.values), ...fixed }));
}

/** A scope's tasks and their relations, under the page's filters. */
export function useTaskGraph(filters: Readonly<Ref<TaskFilters>>, extra: () => Record<string, unknown> = () => ({})): Loaded & { tasks: Ref<readonly TaskRow[]>; relations: Ref<readonly ViewRelation[]>; more: Ref<boolean> } {
  const { host, version, now } = useTasks();
  const tasks = shallowRef<readonly TaskRow[]>([]);
  const relations = shallowRef<readonly ViewRelation[]>([]);
  const more = ref(false);
  const state = live(
    () => [JSON.stringify(argsOf(filters.value, 0)), filters.value.due, JSON.stringify(extra()), version.value],
    () => readTasks(host, 'graph', { ...argsOf(filters.value, now.value), ...extra() }),
    (answer) => {
      tasks.value = answer.tasks.filter((task) => keepsOnPage(filters.value, task));
      relations.value = answer.relations;
      more.value = answer.more;
    },
    'The tasks could not be read.',
  );
  return { ...state, tasks, relations, more };
}

/** The gantt's table of the scope's tasks. */
export function useTaskTable(filters: Readonly<Ref<TaskFilters>>): Loaded & { table: Ref<ResultTable | undefined> } {
  const { host, version, now } = useTasks();
  const table = shallowRef<ResultTable | undefined>(undefined);
  const state = live(
    () => [JSON.stringify(argsOf(filters.value, 0)), filters.value.due, version.value],
    () => readTasks(host, 'table', argsOf(filters.value, now.value)),
    (answer) => { table.value = answer; },
    'The plan could not be read.',
  );
  return { ...state, table };
}

/** How many rows a page of the list holds. */
export const LIST_PAGE = 50;

/** One page of the list, sorted. */
export function useTaskList(filters: Readonly<Ref<TaskFilters>>, sort: Readonly<Ref<ListSort | undefined>>, page: Readonly<Ref<number>>): Loaded & { tasks: Ref<readonly TaskBrief[]>; hasMore: Ref<boolean> } {
  const { host, version, now } = useTasks();
  const tasks = shallowRef<readonly TaskBrief[]>([]);
  const hasMore = ref(false);
  const state = live(
    () => [JSON.stringify(argsOf(filters.value, 0)), filters.value.due, sort.value, page.value, version.value],
    () => readTasks(host, 'search', searchArgsOf(filters.value, now.value, { sort: sort.value, offset: page.value * LIST_PAGE, limit: LIST_PAGE })),
    (answer) => {
      tasks.value = answer.tasks.filter((task) => keepsOnPage(filters.value, task));
      hasMore.value = answer.cursor !== undefined;
    },
    'The tasks could not be read.',
  );
  return { ...state, tasks, hasMore };
}
