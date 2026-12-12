<script setup lang="ts">
/**
 * The tasks views (`/s/tasks/list`, `tree`, `board`, `graph`, `gantt`): one page component for the five, switched by
 * the tabs above them, all under one filter bar whose filters live in the URL. A task opens in a panel beside the view
 * (`?task=`); New task (`?new=1`) opens the form on the board being looked at; Run ready tasks works a board's (or a
 * parent's) ready tasks through their executors level by level (`tasks/run_level`); Setup leads to the boards, types
 * and the rest. Changes are the person's own runs; an approval one waits on is answered here.
 */
import type { Json, Remember } from '@fnloom/core';
import type { PageViewOf } from '@fnloom/sdk';
import { computed, onBeforeUnmount, ref } from 'vue';
import { TASK_VIEWS, type TasksContract } from '../shared/index.ts';
import { provideTasks } from './context.ts';
import BoardView from './parts/BoardView.vue';
import GanttView from './parts/GanttView.vue';
import GraphView from './parts/GraphView.vue';
import ListView from './parts/ListView.vue';
import PromptDialog from './parts/PromptDialog.vue';
import TaskForm from './parts/TaskForm.vue';
import TaskPanel from './parts/TaskPanel.vue';
import TreeView from './parts/TreeView.vue';
import ViewSwitch from './parts/ViewSwitch.vue';

const props = defineProps<PageViewOf<TasksContract>>();
const host = props.host;
const tasks = provideTasks(host, (id) => { host.query.set({ task: id }, { push: true }); });
const { Frame, Button, Approval } = host.components;
onBeforeUnmount(() => { tasks.actions.close(); });

const view = computed(() => TASK_VIEWS.find((v) => v === props.page) ?? 'list');
const TITLES = { list: 'Tasks', tree: 'Task tree', board: 'Task board', graph: 'Task graph', gantt: 'Task gantt' } as const;
const title = computed(() => {
  const board = host.query.get('board');
  const name = board === undefined ? undefined : tasks.setup.boardName(board);
  return name ?? TITLES[view.value];
});
const opened = computed(() => host.query.get('task'));
const making = computed({ get: () => host.query.get('new') === '1', set: (v: boolean) => { host.query.set({ new: v ? '1' : undefined }); } });
/** A board or a parent to run level by level, when the filters name one. */
const scope = computed((): Record<string, string> | undefined => {
  const parent = host.query.get('parent');
  const board = host.query.get('board');
  if (parent !== undefined) { return { parent }; }
  if (board !== undefined && tasks.setup.canEdit(board)) { return { board }; }
  return undefined;
});
const levelRunning = ref(false);
/** Run the ready tasks through their executors, a level at a time (`tasks/run_level`), after the person says so. */
async function runLevel(): Promise<void> {
  const where = scope.value;
  if (where === undefined) { return; }
  const sure = await tasks.ask('Run the ready tasks?', 'Their executors work through them a level at a time; type "run" to go on', true);
  if (sure?.trim().toLowerCase() !== 'run') { return; }
  levelRunning.value = true;
  const outcome = await tasks.actions.run('tasks/run_level', where, 'Ran the ready tasks', { quiet: true });
  levelRunning.value = false;
  if (outcome.ok) {
    const out = outcome.output;
    const stopped = typeof out === 'object' && out !== null && !Array.isArray(out) && typeof out['stopped'] === 'string' ? out['stopped'] : '';
    host.notify.ok('Ran the ready tasks', stopped);
  }
  tasks.changed();
}
async function decide(approve: boolean, remember: Remember, reason: string, answer: Json | undefined): Promise<void> {
  const runs = tasks.actions.runsRef.value;
  const approval = tasks.actions.approval.value;
  if (runs === undefined || approval === undefined) { return; }
  if (!(await runs.approve(approval, approve, remember, reason, answer))) { host.notify.error("Couldn't send your answer", runs.problem); }
}
</script>

<template>
  <component :is="Frame" :title="title" description="Plans, work and who is doing it." width="full">
    <template #actions>
      <component :is="Button" variant="ghost" icon="check" data-testid="tasks-home" @click="host.go({ page: 'home', query: { board: host.query.get('board') } })">Home</component>
      <component :is="Button" v-if="scope" variant="ghost" icon="play" :loading="levelRunning" :disabled="tasks.actions.phase.value !== 'idle'" data-testid="tasks-run-level" @click="runLevel">Run ready tasks</component>
      <component :is="Button" variant="ghost" icon="settings" data-testid="tasks-setup" @click="host.go({ page: 'setup' })">Setup</component>
      <component :is="Button" variant="primary" icon="plus" data-testid="tasks-new" @click="making = true">New task</component>
    </template>
    <div class="page" :class="{ split: opened }">
      <div class="main">
        <ViewSwitch :current="view" />
        <component :is="Approval" v-if="tasks.actions.approval.value" :approval="tasks.actions.approval.value" in-chat @decide="decide" />
        <ListView v-if="view === 'list'" />
        <TreeView v-else-if="view === 'tree'" />
        <BoardView v-else-if="view === 'board'" />
        <GraphView v-else-if="view === 'graph'" />
        <GanttView v-else />
      </div>
      <TaskPanel v-if="opened" :id="opened" />
    </div>
    <TaskForm v-model:open="making" :board="host.query.get('board')" :parent="host.query.get('parent')" @made="(id) => host.query.set({ task: id, new: undefined })" />
    <PromptDialog />
  </component>
</template>

<style scoped>
.page { display: grid; gap: var(--space-4); min-width: 0; }
.page.split { grid-template-columns: minmax(0, 1fr) minmax(22rem, 30rem); }
.main { display: grid; grid-template-columns: minmax(0, 1fr); align-content: start; gap: var(--space-3); min-width: 0; }
@media (max-width: 1100px) { .page.split { grid-template-columns: minmax(0, 1fr); } }
</style>
