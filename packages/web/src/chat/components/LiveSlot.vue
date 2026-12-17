<script setup lang="ts">
/**
 * The place kept at the foot of a response still pending, for what is happening now: the status line once a run
 * reports ("Read file ×3…"), else the typing dots. It has one fixed height (its max) from the moment the turn starts
 * until it ends, so what is inside changes (dots, a line, a longer line, dots again) without moving anything around
 * it; a line too long for it fades at its foot. Gone only when the turn ends.
 */
import { lineHasNews, type StatusLine as Line } from '../logic/runs.ts';
import StatusLine from './StatusLine.vue';
import TypingDots from './TypingDots.vue';

defineProps<{ line: Line; label: string }>();
const emit = defineEmits<{ tree: [] }>();
</script>

<template>
  <div class="live-slot" data-testid="live-slot">
    <StatusLine v-if="lineHasNews(line)" :line="line" @tree="emit('tree')" />
    <TypingDots v-else :label="label" data-testid="live-typing" />
  </div>
</template>

<style scoped>
.live-slot {
  display: flex; align-items: flex-start; height: var(--live-slot-height, 52px); min-width: 0; overflow: hidden;
  mask-image: linear-gradient(to bottom, #000 calc(100% - 8px), transparent);
}
.live-slot > :deep(.typing) { padding: var(--space-2) var(--space-2); }
</style>
