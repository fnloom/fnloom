<script setup lang="ts">
/**
 * The tasks views (`/s/tasks/list`, `tree`, `board`, `graph`, `gantt`): one page component for the five, switched by
 * the tabs above them, all under one filter bar whose filters live in the URL. A task opens in a panel beside the view
 * (`?task=`); New task (`?new=1`) opens the form on the board being looked at; Setup leads to the boards, types and
 * the rest. Changes are the person's own runs; an approval one waits on is answered here.
 */
import type { Json, Remember } from '@fnloom/core';
import type { PageViewOf } from '@fnloom/sdk';
import { computed, onBeforeUnmount } from 'vue';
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
.main { display: grid; align-content: start; gap: var(--space-3); min-width: 0; }
@media (max-width: 1100px) { .page.split { grid-template-columns: minmax(0, 1fr); } }
</style>
