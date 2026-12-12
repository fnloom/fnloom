<script setup lang="ts">
/**
 * A box that scrolls its content sideways inside itself, for what really is tabular (a table of figures wider than a
 * phone): the page never scrolls sideways, and an end with more beyond it fades (`edge-fade`), so a table cut at the
 * screen's edge shows that it scrolls. It takes focus, so a keyboard scrolls it too, and is named for screen readers.
 */
import { ref } from 'vue';
import { useMoreEdges } from './edges.ts';

defineProps<{ label: string }>();
const box = ref<HTMLElement | null>(null);
const edges = useMoreEdges(box);
</script>

<template>
  <div ref="box" class="ui-scroll-x edge-fade" :data-more="edges || undefined" :tabindex="edges === '' ? undefined : 0" role="region" :aria-label="label">
    <slot />
  </div>
</template>

<style scoped>
.ui-scroll-x { max-width: 100%; min-width: 0; overflow-x: auto; overscroll-behavior-x: contain; }
.ui-scroll-x:focus-visible { outline: none; box-shadow: var(--ring); border-radius: var(--radius); }
</style>
