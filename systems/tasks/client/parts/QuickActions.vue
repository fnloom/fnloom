<script setup lang="ts">
/**
 * A task's quick actions in a list row or a card: move it to another state (the moves its state and type allow),
 * claim it when it is ready, and assign it. Read-only on a board where the person is a viewer.
 */
import { computed, ref } from 'vue';
import { TASK_STATES, type Assignee, type TaskState } from '../../shared/index.ts';
import { useTasks } from '../context.ts';
import { nextStates } from '../logic/board.ts';
import { STATE_LABELS } from '../logic/format.ts';
import AssignDialog from './AssignDialog.vue';

const props = defineProps<{ task: { id: string; name: string; state: TaskState; board: string; type?: string | undefined; ready?: boolean | undefined; claimedBy?: string | undefined; assignee?: Assignee | undefined } }>();
const tasks = useTasks();
const { Select, Button } = tasks.host.components;
const editable = computed(() => tasks.setup.canEdit(props.task.board));
const moves = computed(() => [{ value: '', label: 'Move to…' }, ...nextStates(props.task.state, tasks.setup.statesOf(props.task.type)).map((s) => ({ value: s, label: STATE_LABELS[s] }))]);
const picked = ref('');
const assigning = ref(false);
const busy = computed(() => tasks.actions.phase.value !== 'idle');

async function pick(value: string): Promise<void> {
  picked.value = value;
  const to = TASK_STATES.find((state) => state === value);
  if (to !== undefined) { await tasks.move(props.task, to); }
  picked.value = '';
}
</script>

<template>
  <div v-if="editable" class="quick" data-testid="task-quick" @click.stop>
    <component :is="Select" :model-value="picked" :options="moves" label="Move to" hide-label size="sm" :disabled="busy" data-testid="quick-state" @update:model-value="pick" />
    <component :is="Button" v-if="task.ready && task.state === 'open' && task.claimedBy === undefined" size="sm" variant="secondary" icon="hand" :disabled="busy" data-testid="quick-claim" @click="tasks.claim(task)">Claim</component>
    <component :is="Button" size="sm" variant="ghost" icon="user" :disabled="busy" data-testid="quick-assign" @click="assigning = true">Assign</component>
    <AssignDialog v-model:open="assigning" :task-name="task.name" :current="task.assignee" @assign="(a) => tasks.assign(task, a)" />
  </div>
</template>

<style scoped>
.quick { display: flex; flex-wrap: wrap; gap: var(--space-1); align-items: center; }
.quick :deep(select) { max-width: 9rem; }
</style>
