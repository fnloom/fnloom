<script setup lang="ts">
/** A task's details beside a view (`?task=` in the URL): a side panel on a wide screen, a sheet over the view on a phone. */
import { useTasks } from '../context.ts';
import TaskDetail from './TaskDetail.vue';

defineProps<{ id: string }>();
const { host } = useTasks();
const close = () => { host.query.set({ task: undefined }); };
</script>

<template>
  <div class="scrim" @click.self="close" />
  <aside class="task-panel" data-testid="task-panel" aria-label="Task" @keydown.esc="close">
    <TaskDetail :id="id" panel @close="close" />
  </aside>
</template>

<style scoped>
.scrim { display: none; }
.task-panel { position: sticky; top: var(--space-3); align-self: start; max-height: calc(100dvh - var(--topbar, 56px) - var(--space-6)); overflow-y: auto; padding: var(--space-4); border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); box-shadow: var(--shadow); min-width: 0; }
@media (max-width: 1100px) {
  .scrim { display: block; position: fixed; inset: 0; z-index: var(--z-drawer, 40); background: var(--overlay); }
  .task-panel { position: fixed; z-index: calc(var(--z-drawer, 40) + 1); inset: auto 0 0 0; top: max(8vh, var(--safe-top, 0px)); max-height: none; border-radius: var(--radius-xl) var(--radius-xl) 0 0; padding-bottom: calc(var(--space-4) + var(--safe-bottom, 0px)); }
}
@media (min-width: 721px) and (max-width: 1100px) { .task-panel { inset: 0 0 0 auto; top: 0; width: min(32rem, 92vw); border-radius: 0; } }
</style>
