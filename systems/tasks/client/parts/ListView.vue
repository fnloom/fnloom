<script setup lang="ts">
/**
 * The list view: the tasks under the filters a page at a time (`tasks/search`), most urgent first unless another sort
 * is chosen (`?sort=`, `?page=`). A table that scrolls sideways inside itself on a wide screen, a card per task on a
 * phone; each row opens the task's panel, with its quick actions (move it on, claim it, assign it) at the end.
 */
import { computed, ref } from 'vue';
import { SORTS, type TaskBrief } from '../../shared/index.ts';
import { useTasks } from '../context.ts';
import { SORT_LABELS, type ListSort } from '../logic/filters.ts';
import { assigneeLabel, dueWords, isAgentAssignee } from '../logic/format.ts';
import { LIST_PAGE, useFilters, useTaskList } from '../loaders.ts';
import { useWidth } from '../size.ts';
import FilterBar from './FilterBar.vue';
import QuickActions from './QuickActions.vue';
import ScrollX from './ScrollX.vue';
import StateBadge from './StateBadge.vue';

const tasks = useTasks();
const { host, setup, me, now } = tasks;
const { Select, Button, LoadState, Icon } = host.components;
const filters = useFilters();
const sortText = host.query.bind('sort', '');
const sort = computed((): ListSort | undefined => SORTS.find((s) => s === sortText.value));
const pageText = host.query.bind('page', '0');
const page = computed(() => Math.max(0, Number(pageText.value) || 0));
const list = useTaskList(filters, sort, page);
const sorts = SORTS.map((s) => ({ value: s === 'urgency' ? '' : s, label: SORT_LABELS[s] }));
const count = computed(() => {
  const shown = list.tasks.value.length;
  if (shown === 0) { return list.loaded.value ? 'No tasks' : ''; }
  const first = page.value * LIST_PAGE + 1;
  return `${String(first)}–${String(first + shown - 1)}${list.hasMore.value ? '+' : ''}`;
});
const box = ref<HTMLElement | null>(null);
const { narrow } = useWidth(box);
const boardName = (task: TaskBrief) => setup.boardName(task.board) ?? '';
const goPage = (n: number) => { host.query.set({ page: n <= 0 ? undefined : String(n) }); };
</script>

<template>
  <section ref="box" class="list-view" data-testid="tasks-list">
    <FilterBar :count="count">
      <template #default="{ sheet }">
        <component :is="Select" :model-value="sortText.value" :options="sorts" label="Sort" :hide-label="!sheet" :size="sheet ? 'md' : 'sm'" data-testid="tasks-sort" @update:model-value="(v: string) => { sortText.value = v; }" />
      </template>
    </FilterBar>
    <component :is="LoadState" :loading="list.loading.value" :problem="list.problem.value" :ready="list.loaded.value" :empty="list.tasks.value.length === 0" empty-title="No tasks here" empty-body="Nothing matches these filters. Clear some, or add a task." empty-icon="check" @retry="list.reload">
      <ul v-if="narrow" class="cards" data-testid="tasks-cards">
        <li v-for="task in list.tasks.value" :key="task.id" class="card" data-testid="task-card" @click="tasks.openTask(task.id)">
          <div class="card-head">
            <button type="button" class="name" @click.stop="tasks.openTask(task.id)">{{ task.name }}</button>
          </div>
          <StateBadge :state="task.state" :blocked="(task.blockedBy?.length ?? 0) > 0" :ready="task.ready" :critical="task.critical" :sub-status="task.subStatus" />
          <p class="meta">
            <span><component :is="Icon" :name="isAgentAssignee(task.assignee) ? 'cpu' : 'user'" :size="14" /> {{ assigneeLabel(task.assignee, me) }}</span>
            <span v-if="dueWords(task, now)" :class="{ late: dueWords(task, now)?.late }">{{ dueWords(task, now)?.text }}</span>
            <span v-if="task.priority === 'urgent' || task.priority === 'high'" class="prio">{{ setup.look('priority', task.priority).label }}</span>
          </p>
          <QuickActions :task="task" />
        </li>
      </ul>
      <ScrollX v-else label="Tasks">
        <table class="table" data-testid="tasks-table">
          <thead>
            <tr><th scope="col">Task</th><th scope="col">State</th><th scope="col">Assigned to</th><th scope="col">Due</th><th scope="col">Priority</th><th v-if="!filters.board" scope="col">Board</th><th scope="col"><span class="sr">Actions</span></th></tr>
          </thead>
          <tbody>
            <tr v-for="task in list.tasks.value" :key="task.id" data-testid="task-row" @click="tasks.openTask(task.id)">
              <th scope="row"><button type="button" class="name" @click.stop="tasks.openTask(task.id)">{{ task.name }}</button></th>
              <td><StateBadge :state="task.state" :blocked="(task.blockedBy?.length ?? 0) > 0" :ready="task.ready" :critical="task.critical" :sub-status="task.subStatus" /></td>
              <td class="who"><component :is="Icon" :name="isAgentAssignee(task.assignee) ? 'cpu' : 'user'" :size="14" /> {{ assigneeLabel(task.assignee, me) }}<span v-if="task.claimedBy" class="claim"> · claimed</span></td>
              <td class="due" :class="{ late: dueWords(task, now)?.late }">{{ dueWords(task, now)?.text ?? '—' }}</td>
              <td>{{ setup.look('priority', task.priority).label }}</td>
              <td v-if="!filters.board" class="board">{{ boardName(task) }}</td>
              <td><QuickActions :task="task" /></td>
            </tr>
          </tbody>
        </table>
      </ScrollX>
      <div v-if="page > 0 || list.hasMore.value" class="pager">
        <component :is="Button" variant="secondary" size="sm" icon="chevron-left" :disabled="page === 0" data-testid="list-prev" @click="goPage(page - 1)">Previous</component>
        <span>Page {{ page + 1 }}</span>
        <component :is="Button" variant="secondary" size="sm" icon-right="chevron-right" :disabled="!list.hasMore.value" data-testid="list-next" @click="goPage(page + 1)">Next</component>
      </div>
    </component>
  </section>
</template>

<style scoped>
.list-view { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-3); min-width: 0; }
.table { width: 100%; min-width: 860px; border-collapse: collapse; font-size: var(--text-sm); }
.table th, .table td { padding: var(--space-2); border-bottom: 1px solid var(--border); text-align: start; vertical-align: middle; }
.table thead th { color: var(--text-dim); font-weight: var(--weight-medium); white-space: nowrap; }
.table tbody tr { cursor: pointer; }
.table tbody tr:hover { background: var(--surface-2); }
.table tbody th { font-weight: var(--weight-medium); max-width: 22rem; }
.name { padding: 0; border: 0; background: none; color: var(--text); font: inherit; font-weight: var(--weight-medium); text-align: start; cursor: pointer; overflow-wrap: anywhere; }
.name:hover { color: var(--accent); text-decoration: underline; }
.who, .board, .due { white-space: nowrap; }
.who, .board { color: var(--text-dim); }
.claim { color: var(--accent); }
.late { color: var(--danger); font-weight: var(--weight-medium); }
.cards { display: grid; gap: var(--space-2); margin: 0; padding: 0; list-style: none; }
.card { display: grid; gap: var(--space-2); padding: var(--space-3); border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); cursor: pointer; min-width: 0; }
.card-head { display: flex; gap: var(--space-2); align-items: start; }
.meta { display: flex; flex-wrap: wrap; gap: var(--space-2) var(--space-3); margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.meta span { display: inline-flex; align-items: center; gap: 4px; }
.prio { color: var(--warn); }
.pager { display: flex; align-items: center; justify-content: center; gap: var(--space-3); color: var(--text-dim); font-size: var(--text-sm); }
.sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
</style>
