<script setup lang="ts">
/**
 * A document's pages as they come out: each page of its PDF as the picture the hub draws, one under another, drawn as
 * it is scrolled to. Each opens large with a picture's actions. They are the pages of the version that is saved.
 */
import { APP_COMPONENTS } from '@fnloom/sdk';
import { inject, onBeforeUnmount, onMounted, ref, shallowRef, useTemplateRef, watch } from 'vue';
import type { RenderedPage } from './library.ts';

const props = defineProps<{
  title: string;
  version: number;
  /** Whether there are changes that aren't saved, which the pages don't have. */
  changed: boolean;
  /** Draw one page (1 is the first). */
  draw: (page: number) => Promise<RenderedPage>;
}>();

const parts = inject(APP_COMPONENTS, undefined);
/** An A4 page, until the first one says how it lies. */
const A4 = { width: 210, height: 297 };
const list = useTemplateRef<HTMLElement>('list');
const count = ref(1);
const drawn = shallowRef<ReadonlyMap<number, RenderedPage>>(new Map());
const problem = ref('');
const wanted = new Set<number>();
let round = 0;

async function show(page: number): Promise<void> {
  if (wanted.has(page) || page > count.value) { return; }
  wanted.add(page);
  const mine = round;
  try {
    const got = await props.draw(page);
    if (mine !== round) { return; }
    count.value = got.pages;
    drawn.value = new Map([...drawn.value, [page, got]]);
  } catch (error) {
    if (mine !== round) { return; }
    problem.value = error instanceof Error ? error.message : 'the hub didn\'t say why';
  }
}

/** Draw them afresh: the first page says how many there are, the ones near the screen follow. */
async function start(): Promise<void> {
  round += 1;
  wanted.clear();
  problem.value = '';
  await show(1);
  watchPages();
}

/** The shape of a page: its own once drawn, else the first one's. */
function shapeOf(page: number): string {
  const { width, height } = drawn.value.get(page) ?? drawn.value.get(1) ?? A4;
  return `${String(width || A4.width)} / ${String(height || A4.height)}`;
}

/** The pages near the screen are drawn; where that can't be told, all of them. */
let seen: IntersectionObserver | undefined;
function watchPages(): void {
  if (seen === undefined) {
    for (let page = 2; page <= count.value; page += 1) { void show(page); }
    return;
  }
  seen.disconnect();
  for (const element of list.value?.querySelectorAll('[data-page]') ?? []) { seen.observe(element); }
}
onMounted(() => {
  if (typeof IntersectionObserver !== 'undefined') {
    seen = new IntersectionObserver((entries) => {
      for (const { isIntersecting, target } of entries) { if (isIntersecting && target instanceof HTMLElement) { void show(Number(target.dataset['page'])); } }
    }, { rootMargin: '400px' });
  }
  void start();
});
watch(count, watchPages, { flush: 'post' });
watch(() => props.version, () => { void start(); });
onBeforeUnmount(() => { round += 1; seen?.disconnect(); });
</script>

<template>
  <div ref="list" class="pages" data-testid="document-pages">
    <p v-if="changed" class="note" role="status">These are the pages as last saved. Save to see your changes here.</p>
    <div v-if="problem !== ''" class="note bad" role="alert">
      The pages couldn't be drawn: {{ problem }}
      <component :is="parts.Button" v-if="parts" size="sm" variant="ghost" icon="refresh" data-testid="document-pages-retry" @click="start">Try again</component>
    </div>
    <figure v-for="page in count" :key="page" class="page" :data-page="page" :style="{ aspectRatio: shapeOf(page) }">
      <component
        :is="parts.Image" v-if="parts && drawn.get(page)" :src="drawn.get(page)?.uri" :uri="drawn.get(page)?.uri" where="artifact" size="full" mime="image/png"
        :name="`${title} page ${String(page)}.png`" :alt="`${title}, page ${String(page)} of ${String(count)}`"
      />
      <span v-else class="soon">{{ problem === '' ? `Drawing page ${String(page)}…` : `Page ${String(page)}` }}</span>
    </figure>
  </div>
</template>

<style scoped>
.pages { display: grid; justify-items: center; align-content: start; gap: var(--space-4); min-width: 0; }
.page { display: grid; width: min(100%, 820px); margin: 0; overflow: hidden; border-radius: 2px; background: #fff; box-shadow: 0 1px 6px rgb(0 0 0 / 22%); color: #59636e; }
.page :deep(img) { width: 100%; }
.soon { place-self: center; font-size: var(--text-sm); }
.note { justify-self: stretch; margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.note.bad { color: var(--danger); }
</style>
