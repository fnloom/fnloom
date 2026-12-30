<script setup lang="ts">
/**
 * The tree view: tasks under their parents, open or collapsed, each with its progress, its estimate (a parent's
 * children's added up), how many under it are done, and Blocked or Ready. Drag a task onto another to move it under
 * that one, or onto "Top level" to take it out (on a phone, Move… asks where): the move is checked first (never under
 * itself or its own child, never a loop in the order), then made with `tasks/unrelate` and `tasks/relate`, and the
 * old parent is put back if the new one is refused.
 */
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import type { TaskRow } from '../../shared/index.ts';
import { useTasks } from '../context.ts';
import { assigneeLabel, durationWords, percent } from '../logic/format.ts';
import { parentsIn, reparent, treeOf, visibleRows } from '../logic/tree.ts';
import { useFilters, useTaskGraph } from '../loaders.ts';
import FilterBar from './FilterBar.vue';
import StateBadge from './StateBadge.vue';

const tasks = useTasks();
const { host, setup, me, now, actions } = tasks;
const { Button, LoadState, Icon, Dialog, Select } = host.components;
const filters = useFilters();
const graph = useTaskGraph(filters);
const roots = computed(() => treeOf(graph.tasks.value, graph.relations.value, now.value));
const collapsed = ref(new Set<string>());
const rows = computed(() => visibleRows(roots.value, collapsed.value));
const toggle = (id: string) => { const next = new Set(collapsed.value); if (next.has(id)) { next.delete(id); } else { next.add(id); } collapsed.value = next; };
const count = computed(() => (graph.loaded.value ? `${String(graph.tasks.value.length)} tasks${graph.more.value ? '+' : ''}` : ''));

/** Move a task under another (or to the top), checked first; the old parent comes back if the new link is refused. */
async function moveUnder(task: TaskRow, parent: string | undefined): Promise<void> {
  if (!setup.canEdit(task.board)) { host.notify.error('You can only look at this board', 'Ask its admin to make you an editor.'); return; }
  const plan = reparent(task.id, parent, graph.tasks.value, graph.relations.value);
  if ('problem' in plan) { host.notify.error(`"${task.name}" can't move there`, plan.problem); return; }
  if (plan.remove !== undefined) {
    const removed = await actions.run('tasks/unrelate', plan.remove, `Took ${task.name} out of its parent`, { quiet: plan.add !== undefined });
    if (!removed.ok) { tasks.changed(); return; }
  }
  if (plan.add !== undefined) {
    const added = await actions.run('tasks/relate', plan.add, `Moved ${task.name}`);
    if (!added.ok && plan.remove !== undefined) { await actions.run('tasks/relate', plan.remove, `Put ${task.name} back`, { quiet: true }); }
  }
  tasks.changed();
}

const dragging = ref<TaskRow | undefined>(undefined);
/** While a row is dragged, the page's live reads wait (the tree isn't redrawn under the drag). */
let release: (() => void) | undefined;
watch(dragging, (drag) => {
  if (drag !== undefined && release === undefined) { release = tasks.hold(); }
  if (drag === undefined) { release?.(); release = undefined; }
});
onBeforeUnmount(() => { release?.(); });
const over = ref<string>('');
function drop(target: string | undefined): void {
  const task = dragging.value;
  dragging.value = undefined;
  over.value = '';
  if (task !== undefined && task.id !== target) { void moveUnder(task, target); }
}

// Move… (a phone, a keyboard): pick the new parent from the tasks shown
const moving = ref<TaskRow | undefined>(undefined);
const target = ref('');
const targets = computed(() => [{ value: '', label: 'Top level' }, ...graph.tasks.value.filter((t) => t.id !== moving.value?.id).map((t) => ({ value: t.id, label: t.name }))]);
const startMove = (task: TaskRow) => { moving.value = task; target.value = graph.relations.value.find((r) => r.kind === 'parent' && r.to === task.id)?.from ?? ''; };
const moveOpen = computed({ get: () => moving.value !== undefined, set: (v: boolean) => { if (!v) { moving.value = undefined; } } });
async function confirmMove(): Promise<void> {
  const task = moving.value;
  moving.value = undefined;
  if (task !== undefined) { await moveUnder(task, target.value === '' ? undefined : target.value); }
}
</script>

<template>
  <section class="tree-view" data-testid="tasks-tree">
    <FilterBar :count="count">
      <component :is="Button" size="sm" variant="ghost" icon="chevrons-down-up" data-testid="tree-collapse" @click="collapsed = new Set(parentsIn(roots))">Collapse all</component>
      <component :is="Button" size="sm" variant="ghost" icon="chevrons-up-down" data-testid="tree-expand" @click="collapsed = new Set()">Expand all</component>
    </FilterBar>
    <component :is="LoadState" :loading="graph.loading.value" :problem="graph.problem.value" :ready="graph.loaded.value" :empty="rows.length === 0" empty-title="No tasks here" empty-body="Nothing matches these filters." empty-icon="tree" @retry="graph.reload">
      <div v-if="dragging" class="top" :class="{ over: over === '~top' }" data-testid="tree-top" @dragover.prevent="over = '~top'" @dragleave="over = ''" @drop.prevent="drop(undefined)">Drop here to move it to the top level</div>
      <ul class="rows" role="tree" aria-label="Tasks by parent">
        <li
          v-for="row in rows" :key="row.node.task.id" class="row" role="treeitem" :aria-expanded="row.hasChildren ? row.open : undefined" :aria-level="row.node.depth + 1"
          :class="{ over: over === row.node.task.id, done: row.node.task.state === 'done' || row.node.task.state === 'cancelled' }" :style="{ '--depth': row.node.depth }"
          :draggable="setup.canEdit(row.node.task.board)" data-testid="tree-row"
          @dragstart="dragging = row.node.task" @dragend="dragging = undefined; over = ''" @dragover.prevent="over = row.node.task.id" @dragleave="over = ''" @drop.prevent="drop(row.node.task.id)"
        >
          <button v-if="row.hasChildren" type="button" class="twist" :aria-label="row.open ? 'Collapse' : 'Expand'" data-testid="tree-toggle" @click="toggle(row.node.task.id)"><component :is="Icon" :name="row.open ? 'chevron-down' : 'chevron-right'" :size="16" /></button>
          <span v-else class="twist" />
          <div class="main">
            <button type="button" class="name" @click="tasks.openTask(row.node.task.id)">{{ row.node.task.name }}</button>
            <div class="facts">
              <StateBadge :state="row.node.task.state" :blocked="row.node.task.blocked" :ready="row.node.task.ready" :critical="row.node.task.critical" :sub-status="row.node.task.subStatus" :unlisted="row.node.task.subStatusUnlisted" />
              <span class="who">{{ assigneeLabel(row.node.task.assignee, me) }}</span>
              <span v-if="row.hasChildren" class="done-count">{{ row.node.rolled.done }} of {{ row.node.rolled.total }} done</span>
            </div>
          </div>
          <div class="nums">
            <div class="bar" role="progressbar" :aria-valuenow="Math.round(row.node.rolled.progress * 100)" aria-valuemin="0" aria-valuemax="100" :aria-label="`${row.node.task.name} progress`"><span :style="{ width: percent(row.node.rolled.progress) }" /></div>
            <span class="pct">{{ percent(row.node.rolled.progress) }}</span>
            <span class="est" :title="row.hasChildren ? 'Its children\'s estimates added up' : 'Estimate'">{{ durationWords(row.node.rolled.estimate) }}</span>
          </div>
          <component :is="Button" v-if="setup.canEdit(row.node.task.board)" size="sm" variant="ghost" icon="more" class="move" :aria-label="`Move ${row.node.task.name}`" data-testid="tree-move" @click="startMove(row.node.task)">Move</component>
        </li>
      </ul>
    </component>
    <component :is="Dialog" v-model:open="moveOpen" :title="`Move ${moving?.name ?? ''}`" data-testid="tree-move-dialog">
      <component :is="Select" v-model="target" :options="targets" label="Put it under" />
      <template #footer>
        <component :is="Button" variant="ghost" @click="moving = undefined">Cancel</component>
        <component :is="Button" variant="primary" data-testid="tree-move-ok" @click="confirmMove">Move</component>
      </template>
    </component>
  </section>
</template>

<style scoped>
.tree-view { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-3); min-width: 0; }
.rows { display: grid; margin: 0; padding: 0; list-style: none; border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); overflow: hidden; }
.row { display: grid; grid-template-columns: auto minmax(0, 1fr) auto auto; gap: var(--space-2); align-items: center; padding: var(--space-2) var(--space-3) var(--space-2) calc(var(--space-2) + min(var(--depth), 6) * 20px); border-bottom: 1px solid var(--border); min-width: 0; }
.row:last-child { border-bottom: 0; }
.row.over { background: var(--accent-soft); outline: 2px dashed var(--accent); outline-offset: -2px; }
.row.done .name { color: var(--text-dim); }
.twist { display: inline-grid; place-items: center; width: 24px; height: 24px; padding: 0; border: 0; border-radius: var(--radius-sm); background: none; color: var(--text-dim); cursor: pointer; }
.twist:hover { background: var(--surface-2); }
.main { display: grid; gap: 4px; min-width: 0; }
.name { justify-self: start; padding: 0; border: 0; background: none; color: var(--text); font: inherit; font-weight: var(--weight-medium); text-align: start; cursor: pointer; overflow-wrap: anywhere; }
.name:hover { color: var(--accent); text-decoration: underline; }
.facts { display: flex; flex-wrap: wrap; gap: var(--space-2); align-items: center; font-size: var(--text-sm); color: var(--text-dim); }
.nums { display: grid; grid-template-columns: 6rem 3rem 3.5rem; gap: var(--space-2); align-items: center; font-size: var(--text-sm); color: var(--text-dim); }
.bar { height: 6px; border-radius: var(--radius-full); background: var(--surface-3); overflow: hidden; }
.bar span { display: block; height: 100%; background: var(--ok); }
.pct, .est { text-align: end; white-space: nowrap; }
.top { padding: var(--space-3); border: 2px dashed var(--border-strong); border-radius: var(--radius); color: var(--text-dim); text-align: center; }
.top.over { border-color: var(--accent); color: var(--accent); }
@media (max-width: 720px) {
  .row { grid-template-columns: auto minmax(0, 1fr) auto; padding-inline-start: calc(var(--space-1) + min(var(--depth), 4) * 14px); }
  .nums { grid-column: 2 / -1; grid-template-columns: minmax(0, 1fr) auto auto; }
  .move { grid-row: 1; grid-column: 3; }
}
</style>
