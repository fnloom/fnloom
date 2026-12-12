<script setup lang="ts">
/**
 * The tasks home (`/s/tasks/home`, Tasks in the sidebar): a quick add, one tap to the List, Tree, Board, Graph and
 * Gantt views of the board chosen, and what matters now, from one read of the person's tasks: theirs, ready now, due
 * soon, overdue, and what waits on them (tasks in review to accept, and claims: theirs to finish, others' running).
 * Each section's See all opens the list with the same filter.
 */
import type { PageViewOf } from '@fnloom/sdk';
import { computed, onBeforeUnmount, ref } from 'vue';
import { isClosed, type TaskRow, type TasksContract } from '../shared/index.ts';
import { provideTasks } from './context.ts';
import { assigneeLabel, dueWords, isAgentAssignee, isOverdue } from './logic/format.ts';
import { useFilters, useTaskGraph } from './loaders.ts';
import PromptDialog from './parts/PromptDialog.vue';
import QuickActions from './parts/QuickActions.vue';
import StateBadge from './parts/StateBadge.vue';
import TaskForm from './parts/TaskForm.vue';
import TaskPanel from './parts/TaskPanel.vue';
import ViewSwitch from './parts/ViewSwitch.vue';

const props = defineProps<PageViewOf<TasksContract>>();
const host = props.host;
const tasks = provideTasks(host, (id) => { host.query.set({ task: id }, { push: true }); });
const { setup, me, now } = tasks;
const { Frame, Button, Input, Select, LoadState, Icon } = host.components;
onBeforeUnmount(() => { tasks.actions.close(); });

const DAY = 86_400_000;
const board = computed(() => host.query.get('board'));
const filters = useFilters();
// everything not finished, and what finished in the last week for the counts
const graph = useTaskGraph(computed(() => ({ ...filters.value, states: ['open', 'active', 'waiting', 'review', 'failed'] })), () => ({ limit: 1000 }));
const open = computed(() => graph.tasks.value.filter((t) => !isClosed(t.state)));
const mine = (t: TaskRow) => t.assignee?.kind === 'person' && t.assignee.id === me;
const byUrgency = (a: TaskRow, b: TaskRow) => (a.due?.getTime() ?? Infinity) - (b.due?.getTime() ?? Infinity) || a.name.localeCompare(b.name);

interface Section { readonly key: string; readonly title: string; readonly icon: string; readonly empty: string; readonly items: readonly TaskRow[]; readonly all: Record<string, string> }
const sections = computed((): Section[] => {
  const t = open.value;
  const n = now.value;
  return [
    { key: 'mine', title: 'Yours', icon: 'user', empty: 'Nothing is assigned to you.', items: t.filter(mine).sort(byUrgency), all: { assignee: 'me' } },
    { key: 'ready', title: 'Ready now', icon: 'play', empty: 'Nothing is ready to start.', items: t.filter((x) => x.ready && (x.assignee === undefined || mine(x))).sort(byUrgency), all: { ready: 'yes' } },
    { key: 'soon', title: 'Due soon', icon: 'calendar', empty: 'Nothing is due this week.', items: t.filter((x) => x.due !== undefined && !isOverdue(x, n) && x.due.getTime() < n + 7 * DAY).sort(byUrgency), all: { due: 'week' } },
    { key: 'overdue', title: 'Overdue', icon: 'warning', empty: 'Nothing is late.', items: t.filter((x) => isOverdue(x, n)).sort(byUrgency), all: { due: 'overdue' } },
    { key: 'review', title: 'Waiting for your review', icon: 'eye', empty: 'Nothing waits for review.', items: t.filter((x) => x.state === 'review' && setup.canEdit(x.board)).sort(byUrgency), all: { state: 'review' } },
    { key: 'claims', title: 'Claimed', icon: 'hand', empty: 'No one holds a task now.', items: t.filter((x) => x.claimedBy !== undefined).sort((a, b) => Number(b.claimedBy === me) - Number(a.claimedBy === me) || byUrgency(a, b)), all: { state: 'active' } },
  ];
});
const SHOWN = 5;
const seeAll = (all: Record<string, string>) => { host.go({ page: 'list', query: { ...(board.value === undefined ? {} : { board: board.value }), ...all } }); };

// quick add: a name and the board, made at once
const boards = computed(() => setup.boards.value.filter((b) => b.role !== 'viewer').map((b) => ({ value: b.id, label: b.value.name })));
const quickName = ref('');
const quickBoard = ref('');
const target = computed(() => quickBoard.value || board.value || boards.value[0]?.value || '');
async function quickAdd(): Promise<void> {
  const name = quickName.value.trim();
  if (name === '' || target.value === '') { return; }
  const outcome = await tasks.actions.run('tasks/create', { tasks: [{ name, board: target.value }] }, `Made ${name}`);
  if (outcome.ok) { quickName.value = ''; }
  tasks.changed();
}
const making = ref(false);
const opened = computed(() => host.query.get('task'));
const allBoards = computed(() => [{ value: '', label: 'Every board' }, ...setup.boards.value.map((b) => ({ value: b.id, label: b.value.name }))]);
</script>

<template>
  <component :is="Frame" title="Tasks" description="What is yours, what is ready, and what is due." width="full">
    <template #actions>
      <component :is="Button" variant="ghost" icon="settings" data-testid="tasks-setup" @click="host.go({ page: 'setup' })">Setup</component>
      <component :is="Button" variant="primary" icon="plus" data-testid="tasks-new" @click="making = true">New task</component>
    </template>
    <div class="page" :class="{ split: opened }">
      <div class="home" data-testid="tasks-home-page">
        <form class="quick" data-testid="quick-add" @submit.prevent="quickAdd">
          <component :is="Input" v-model="quickName" class="quick-name" label="Quick add" hide-label placeholder="Add a task…" icon="plus" data-testid="quick-add-name" />
          <component :is="Select" v-if="boards.length > 1" v-model="quickBoard" :options="[{ value: '', label: setup.boardName(target) ?? 'Board' }, ...boards]" label="Board" hide-label size="sm" />
          <component :is="Button" type="submit" variant="secondary" :disabled="quickName.trim() === '' || tasks.actions.phase.value !== 'idle'" data-testid="quick-add-go">Add</component>
        </form>
        <div class="views-row">
          <ViewSwitch />
          <component :is="Select" :model-value="board ?? ''" :options="allBoards" label="Board" hide-label size="sm" data-testid="home-board" @update:model-value="(v: string) => host.query.set({ board: v === '' ? undefined : v })" />
        </div>
        <component :is="LoadState" :loading="graph.loading.value" :problem="graph.problem.value" :ready="graph.loaded.value" :empty="false" @retry="graph.reload">
          <ul class="tiles" aria-label="At a glance">
            <li v-for="s in sections" :key="s.key">
              <button type="button" class="tile" :class="{ alarm: s.key === 'overdue' && s.items.length > 0 }" :data-testid="`tile-${s.key}`" @click="seeAll(s.all)">
                <span class="n">{{ s.items.length }}</span><span class="t">{{ s.title }}</span>
              </button>
            </li>
          </ul>
          <div class="sections">
            <section v-for="s in sections" :key="s.key" class="section" :data-testid="`home-${s.key}`">
              <header><h2><component :is="Icon" :name="s.icon" :size="16" /> {{ s.title }}</h2><button v-if="s.items.length > 0" type="button" class="all" @click="seeAll(s.all)">See all {{ s.items.length }}</button></header>
              <p v-if="s.items.length === 0" class="empty">{{ s.empty }}</p>
              <ul v-else class="items">
                <li v-for="task in s.items.slice(0, SHOWN)" :key="task.id" class="item">
                  <button type="button" class="name" @click="tasks.openTask(task.id)">{{ task.name }}</button>
                  <div class="meta">
                    <StateBadge :state="task.state" :blocked="task.blocked" :ready="task.ready" :critical="task.critical" :sub-status="task.subStatus" />
                    <span><component :is="Icon" :name="isAgentAssignee(task.assignee) ? 'cpu' : 'user'" :size="13" /> {{ assigneeLabel(task.assignee, me) }}</span>
                    <span v-if="dueWords(task, now)" :class="{ late: dueWords(task, now)?.late }">{{ dueWords(task, now)?.text }}</span>
                    <span v-if="s.key === 'claims'" class="dim">held by {{ task.claimedBy === me ? 'you' : task.claimedBy }}</span>
                  </div>
                  <QuickActions v-if="s.key === 'ready' || s.key === 'review'" :task="task" />
                </li>
              </ul>
            </section>
          </div>
        </component>
      </div>
      <TaskPanel v-if="opened" :id="opened" />
    </div>
    <TaskForm v-model:open="making" :board="board" @made="(id) => host.query.set({ task: id })" />
    <PromptDialog />
  </component>
</template>

<style scoped>
.page { display: grid; gap: var(--space-4); min-width: 0; }
.page.split { grid-template-columns: minmax(0, 1fr) minmax(22rem, 30rem); }
@media (max-width: 1100px) { .page.split { grid-template-columns: minmax(0, 1fr); } }
.home { display: grid; grid-template-columns: minmax(0, 1fr); align-content: start; gap: var(--space-4); min-width: 0; }
.quick { display: flex; flex-wrap: wrap; gap: var(--space-2); align-items: center; }
.quick-name { flex: 1 1 16rem; min-width: 0; }
.views-row { display: flex; flex-wrap: wrap; gap: var(--space-2); align-items: center; justify-content: space-between; }
.views-row :deep(select) { max-width: 14rem; }
.tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 9rem), 1fr)); gap: var(--space-2); margin: 0; padding: 0; list-style: none; }
.tile { display: grid; gap: 2px; width: 100%; padding: var(--space-3); border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); color: var(--text); font: inherit; text-align: start; cursor: pointer; }
.tile:hover { border-color: var(--border-strong); }
.tile .n { font-size: var(--text-2xl); font-weight: var(--weight-strong); line-height: 1.1; }
.tile .t { color: var(--text-dim); font-size: var(--text-sm); }
.tile.alarm { border-color: var(--danger); background: var(--danger-soft); }
.tile.alarm .n { color: var(--danger); }
.sections { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 22rem), 1fr)); gap: var(--space-3); margin-top: var(--space-3); }
.section { display: grid; align-content: start; gap: var(--space-2); padding: var(--space-3); border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); min-width: 0; }
.section header { display: flex; justify-content: space-between; align-items: center; gap: var(--space-2); }
.section h2 { display: flex; align-items: center; gap: var(--space-1); margin: 0; font-size: var(--text-md); }
.all { padding: 0; border: 0; background: none; color: var(--accent); font: inherit; font-size: var(--text-sm); cursor: pointer; white-space: nowrap; }
.empty { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.items { display: grid; gap: var(--space-2); margin: 0; padding: 0; list-style: none; }
.item { display: grid; gap: 4px; padding-bottom: var(--space-2); border-bottom: 1px solid var(--border); min-width: 0; }
.item:last-child { border-bottom: 0; padding-bottom: 0; }
.name { justify-self: start; padding: 0; border: 0; background: none; color: var(--text); font: inherit; font-weight: var(--weight-medium); text-align: start; cursor: pointer; overflow-wrap: anywhere; }
.name:hover { color: var(--accent); text-decoration: underline; }
.meta { display: flex; flex-wrap: wrap; gap: var(--space-1) var(--space-3); align-items: center; font-size: var(--text-sm); color: var(--text-dim); }
.meta span { display: inline-flex; align-items: center; gap: 4px; }
.late { color: var(--danger); font-weight: var(--weight-medium); }
.dim { color: var(--text-dim); }
</style>
