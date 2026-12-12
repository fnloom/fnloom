<script setup lang="ts">
/** A task's state as the app's badge, with "Blocked" or "Ready" beside an open task, and a mark on the critical path. */
import type { TaskState } from '../../shared/index.ts';
import { useTasks } from '../context.ts';
import { STATE_LABELS, STATE_TONES } from '../logic/format.ts';

defineProps<{ state: TaskState; blocked?: boolean | undefined; ready?: boolean | undefined; critical?: boolean | undefined; hideState?: boolean }>();
const { host } = useTasks();
const { Badge } = host.components;
</script>

<template>
  <span class="state-badges">
    <component :is="Badge" v-if="!hideState" :tone="STATE_TONES[state]" :dot="true" :live="state === 'active'">{{ STATE_LABELS[state] }}</component>
    <component :is="Badge" v-if="blocked && state !== 'done' && state !== 'cancelled'" tone="warn" data-testid="badge-blocked">Blocked</component>
    <component :is="Badge" v-else-if="ready && state === 'open'" tone="ok" data-testid="badge-ready">Ready</component>
    <component :is="Badge" v-if="critical" tone="danger" data-testid="badge-critical">Critical</component>
  </span>
</template>

<style scoped>
.state-badges { display: inline-flex; flex-wrap: wrap; gap: var(--space-1); align-items: center; }
</style>
