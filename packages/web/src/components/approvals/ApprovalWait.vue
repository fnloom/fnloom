<script setup lang="ts">
/**
 * A live "Waiting for approval · 4m 12s" (Phase 1 item 7b), counting from when the card was raised, ticking every
 * second; on hover (and in full where there is room) who it holds up and the time they have left, paused meanwhile.
 * `now` stands in for the clock in tests.
 */
import { computed } from 'vue';
import { UiIcon } from '../../ui/index.ts';
import { useNow } from '../../ui/now.ts';
import { pausedLine, waitingLine } from './waiting.ts';

const props = withDefaults(defineProps<{ since: number; asker?: string; left?: number | undefined; compact?: boolean; now?: number | undefined }>(), { asker: '', left: undefined, compact: false, now: undefined });
const ticking = useNow(1_000);
const line = computed(() => waitingLine(Math.max(0, (props.now ?? ticking.value) - props.since)));
const paused = computed(() => pausedLine(props.asker, props.left));
</script>

<template>
  <span class="wait" :class="{ compact }" :title="paused" data-testid="approval-wait">
    <UiIcon name="clock" :size="12" />
    <span class="line">{{ line }}</span>
    <span v-if="!compact" class="paused">{{ paused }}</span>
  </span>
</template>

<style scoped>
.wait { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 2px var(--space-1); min-width: 0; color: var(--warn); font-size: var(--text-xs); font-variant-numeric: tabular-nums; }
.paused { color: var(--text-faint); }
.compact { flex-wrap: nowrap; white-space: nowrap; }
</style>
