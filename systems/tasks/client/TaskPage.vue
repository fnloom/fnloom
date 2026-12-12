<script setup lang="ts">
/** One task on its own page (`/s/tasks/task/<id>`): its details in full, with a way back to the views. */
import type { PageViewOf } from '@fnloom/sdk';
import { computed, onBeforeUnmount } from 'vue';
import type { TasksContract } from '../shared/index.ts';
import { provideTasks } from './context.ts';
import PromptDialog from './parts/PromptDialog.vue';
import TaskDetail from './parts/TaskDetail.vue';

const props = defineProps<PageViewOf<TasksContract>>();
const host = props.host;
const tasks = provideTasks(host);
const { Frame, Button, Empty } = host.components;
onBeforeUnmount(() => { tasks.actions.close(); });
const id = computed(() => props.path[0]);
</script>

<template>
  <component :is="Frame" title="Task" width="readable">
    <template #crumb>
      <a :href="host.href({ page: 'home' })" @click.prevent="host.go({ page: 'home' })">Tasks</a>
    </template>
    <template #actions>
      <component :is="Button" variant="ghost" icon="list" @click="host.go({ page: 'list' })">All tasks</component>
    </template>
    <TaskDetail v-if="id" :id="id" />
    <component :is="Empty" v-else title="No task named" body="Open a task from the list." icon="check" />
    <PromptDialog />
  </component>
</template>
