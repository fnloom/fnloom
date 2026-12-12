<script setup lang="ts">
/**
 * A box that scrolls its content sideways inside itself (a wide table, a board's columns, a chart), as the app's
 * `UiScrollX` does: the page never scrolls sideways, an end with more beyond it fades (the app's `edge-fade`), and it
 * takes focus, so a keyboard scrolls it too. `both` lets it scroll up and down as well (a board whose column headers
 * stick to its top), marked `data-scroll="both"` so the page checks know it is the content's scroller, not the page's.
 */
import { onBeforeUnmount, onMounted, ref } from 'vue';

defineProps<{ label: string; both?: boolean }>();
const box = ref<HTMLElement | null>(null);
const more = ref<'' | 'start' | 'end' | 'both'>('');
let observer: ResizeObserver | undefined;

function measure(): void {
  const el = box.value;
  if (el === null) { return; }
  const start = el.scrollLeft > 1;
  const end = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
  more.value = start && end ? 'both' : start ? 'start' : end ? 'end' : '';
}

onMounted(() => {
  measure();
  observer = new ResizeObserver(measure);
  if (box.value !== null) { observer.observe(box.value); if (box.value.firstElementChild !== null) { observer.observe(box.value.firstElementChild); } }
});
onBeforeUnmount(() => { observer?.disconnect(); });
</script>

<template>
  <div ref="box" class="scroll-x edge-fade" :class="{ both }" :data-scroll="both ? 'both' : undefined" :data-more="more || undefined" :tabindex="more === '' ? undefined : 0" role="region" :aria-label="label" @scroll.passive="measure">
    <slot />
  </div>
</template>

<style scoped>
.scroll-x { position: relative; max-width: 100%; min-width: 0; overflow-x: auto; overflow-y: hidden; overscroll-behavior-x: contain; }
.scroll-x.both { overflow: auto; overscroll-behavior: contain; }
.scroll-x:focus-visible { outline: none; box-shadow: var(--ring); border-radius: var(--radius); }
</style>
