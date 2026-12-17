<script setup lang="ts">
/**
 * What a model role gets you (`ROLE_PITCH`): what it powers, when its model is called and how often, with it, without
 * it, and a good pick. `brief` leaves out what it powers (the roles list already says it, above).
 */
import type { ModelRole } from '@fnloom/core';
import { computed } from 'vue';
import { ROLE_PITCH } from '../logic/roles.ts';

const props = withDefaults(defineProps<{ role: ModelRole; brief?: boolean }>(), { brief: false });
const pitch = computed(() => ROLE_PITCH[props.role]);
</script>

<template>
  <dl class="pitch" data-testid="role-pitch" :data-role="role">
    <div v-if="!brief"><dt>Powers</dt><dd>{{ pitch.powers }}</dd></div>
    <div><dt>When it’s called</dt><dd data-testid="role-calls">{{ pitch.calls }}</dd></div>
    <div><dt>With a model here</dt><dd>{{ pitch.withIt }}</dd></div>
    <div><dt>Without one</dt><dd>{{ pitch.without }}</dd></div>
    <div><dt>Good pick</dt><dd>{{ pitch.pick }}</dd></div>
  </dl>
</template>

<style scoped>
.pitch { display: grid; gap: var(--space-2); margin: 0; padding: var(--space-3); border-radius: var(--radius); background: var(--accent-soft); font-size: var(--text-sm); }
.pitch > div { display: grid; grid-template-columns: 9rem minmax(0, 1fr); gap: var(--space-3); }
dt { color: var(--text-dim); font-weight: var(--weight-medium); }
dd { margin: 0; }
@media (max-width: 480px) { .pitch > div { grid-template-columns: minmax(0, 1fr); gap: 0; } }
</style>
