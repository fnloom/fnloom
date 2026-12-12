<script setup lang="ts">
/** The five views as tabs (links): one tap moves to another view of the same board and filters (the query goes along). */
import { computed } from 'vue';
import { TASK_VIEWS, type TaskViewName } from '../../shared/index.ts';
import { useTasks } from '../context.ts';

defineProps<{ current?: TaskViewName | undefined }>();
const { host } = useTasks();
const { Icon } = host.components;
const LABELS: Readonly<Record<TaskViewName, { label: string; icon: string }>> = {
  list: { label: 'List', icon: 'list' }, tree: { label: 'Tree', icon: 'tree' }, board: { label: 'Board', icon: 'columns' }, graph: { label: 'Graph', icon: 'graph' }, gantt: { label: 'Gantt', icon: 'timeline' },
};
/** The query that goes along: the filters, not one view's own keys (the list's page, a panel's task). */
const kept = computed(() => {
  const { page: _page, task: _task, new: _new, lanes: _lanes, kinds: _kinds, sort: _sort, ...rest } = host.query.values;
  return rest;
});
const hrefOf = (view: TaskViewName) => host.href({ page: view, query: kept.value });
function go(event: MouseEvent, view: TaskViewName): void {
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) { return; }
  event.preventDefault();
  host.go({ page: view, query: kept.value });
}
</script>

<template>
  <nav class="views" aria-label="Views" data-testid="tasks-views">
    <a v-for="view in TASK_VIEWS" :key="view" :href="hrefOf(view)" class="view" :aria-current="current === view ? 'page' : undefined" :data-testid="`view-${view}`" @click="go($event, view)">
      <component :is="Icon" :name="LABELS[view].icon" :size="16" />{{ LABELS[view].label }}
    </a>
  </nav>
</template>

<style scoped>
.views { display: flex; flex-wrap: wrap; gap: 2px; padding: 2px; border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface-2); max-width: 100%; min-width: 0; }
.view { display: inline-flex; align-items: center; gap: 6px; padding: 6px 12px; border-radius: calc(var(--radius) - 2px); color: var(--text-dim); text-decoration: none; font-size: var(--text-sm); white-space: nowrap; }
.view:hover { color: var(--text); }
.view[aria-current='page'] { background: var(--surface); color: var(--text); box-shadow: var(--shadow-sm); }
@media (max-width: 720px) { .views { flex-wrap: nowrap; } .view { padding: 5px 4px; gap: 4px; flex: 1 1 0; min-width: 0; justify-content: center; font-size: var(--text-xs); } }
</style>
