<script setup lang="ts">
/**
 * The Dense Detail level's one line over an answer (`logic/dense.ts`): one summary of everything it did and the
 * latest fn with its live status. It is one line always: both halves are cut short with an ellipsis rather than
 * wrap, and its height is fixed, so an answer still arriving updates it in place and nothing below it moves. Tapping
 * it opens the answer's work (Grouped with reasoning) under it; the open state is the caller's, remembered per answer.
 */
import type { RunStatus } from '@fnloom/core';
import { computed } from 'vue';
import { UiIcon } from '../../ui/index.ts';
import { denseLabel, type DenseLatest } from '../logic/dense.ts';
import RunDot from './RunDot.vue';

const props = defineProps<{ summary: string; latest: DenseLatest | undefined; status: RunStatus | undefined; streaming: boolean }>();
const open = defineModel<boolean>('open', { required: true });
const label = computed(() => denseLabel(props.summary, props.latest));
</script>

<template>
  <button
    type="button" class="dense touch-target" :class="{ open, needs: latest?.status === 'awaiting-approval' || latest?.status === 'waiting' }" :aria-expanded="open ? 'true' : 'false'"
    :title="label" data-testid="dense-line" @click="open = !open"
  >
    <RunDot v-if="status" :status="status" :size="8" />
    <UiIcon v-else class="spark" name="sparkles" :size="14" />
    <span class="summary" data-testid="dense-summary">{{ summary }}</span>
    <span v-if="latest" class="latest" data-testid="dense-latest"><span class="sep" aria-hidden="true">·</span>{{ latest.text }}</span>
    <UiIcon class="chevron" :name="open ? 'chevron-down' : 'chevron-right'" :size="14" />
  </button>
</template>

<style scoped>
/* one line, a fixed height: what it says changes in place, never its size (no reflow while the answer arrives) */
.dense {
  display: flex; align-items: center; gap: var(--space-2); width: 100%; min-width: 0; height: 36px; min-height: 36px; padding: 0 var(--space-3);
  border: 1px solid var(--border); border-radius: var(--radius-full); background: var(--surface); color: var(--text); font-size: var(--text-sm);
  text-align: left; white-space: nowrap; overflow: hidden;
}
.dense:hover { background: var(--surface-2); }
.dense:focus-visible { outline: none; box-shadow: var(--ring); }
.dense.open { border-radius: var(--radius-lg); }
.dense.needs { border-color: var(--warn); }
.spark { flex: none; color: var(--accent); }
.summary { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; font-weight: var(--weight-medium); }
.latest { flex: 1 1 0; min-width: 0; overflow: hidden; text-overflow: ellipsis; color: var(--text-dim); }
.sep { margin-right: var(--space-2); color: var(--text-faint); }
.chevron { flex: none; margin-left: auto; color: var(--text-faint); }
</style>
