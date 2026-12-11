<script setup lang="ts">
/**
 * What opens above the message box (a picker, a panel): placed just above it, as wide as it, and never taller than the
 * room there is above it on screen (`useRoomAbove`: the keyboard and the page's own top counted), down to `max`. Its
 * content gets that height as `--room` and scrolls inside it, so nothing is cut off. It floats over the thread on
 * purpose, so it is an overlay (`data-layer`): what it covers is not counted as overlapping it.
 */
import { ref } from 'vue';
import { useRoomAbove } from './room-above.ts';

withDefaults(defineProps<{ /** The most it grows to, in px, when there is more room. */ max?: number }>(), { max: 420 });
const slot = ref<HTMLElement | null>(null);
const room = useRoomAbove(slot);
</script>

<template>
  <div ref="slot" class="ui-above-input" data-layer :style="{ '--room': `${String(Math.min(room ?? max, max))}px` }" data-testid="above-input">
    <slot />
  </div>
</template>

<style scoped>
.ui-above-input { position: absolute; left: 0; right: 0; bottom: calc(100% + var(--space-2)); z-index: var(--z-popover); display: grid; max-height: var(--room); }
</style>
