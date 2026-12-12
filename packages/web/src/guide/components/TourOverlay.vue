<script setup lang="ts">
/**
 * The tour running now (`guide/state/guide.ts`), over every page: it opens each step's page, finds the element the step
 * points at, scrolls it into view and rings it, and shows the step in a card at the edge of the screen (the end away
 * from the element). Back, Next, End; Escape ends it. A step whose element isn't on the page says so and still goes on;
 * a step fnloom Pro or Enterprise brings says what unlocks it when this hub lacks it. The ring and the shade around it
 * never take a click: the page stays usable while the tour runs.
 *
 * With no tour running, a "Take me there" from the Setup guide leaves a chip on the page it opened, leading back.
 */
import { computed, nextTick, onBeforeUnmount, onMounted, shallowRef, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { links, ROUTES } from '../../app/routes.ts';
import { useExtensions } from '../../extensions/inject.ts';
import { EDITIONS, FEATURES } from '../../pro/catalog.ts';
import { isReal } from '../../pro/missing.ts';
import { useStores } from '../../state/stores.ts';
import { UiBadge, UiButton, UiIconButton, UiMarkdown } from '../../ui/index.ts';
import { stepOf } from '../logic/steps.ts';
import { PAGE_HEAD } from '../logic/tours.ts';

const { guide } = useStores();
const route = useRoute();
const router = useRouter();
const extensions = useExtensions();

const active = guide.active;
const step = computed(() => (active.value === undefined ? undefined : active.value.steps[active.value.index]));
/** The feature a locked step needs, when this hub lacks it. */
const locked = computed(() => {
  const id = step.value?.feature;
  const feature = id === undefined ? undefined : FEATURES.find((one) => one.id === id);
  return feature === undefined || isReal(feature, extensions) ? undefined : feature;
});

/** Where the step's element is on screen; undefined while looking, `null` when it isn't on the page. */
const box = shallowRef<DOMRect | null | undefined>(undefined);
let looking = 0;
let element: Element | null = null;

/** The first element with the test id that is drawn. */
function findTarget(id: string): Element | null {
  for (const el of document.querySelectorAll(`[data-testid="${id}"]`)) {
    const rect = el.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) { return el; }
  }
  return null;
}

/** Measure the element again (it scrolled, or the page moved). */
function measure(): void {
  if (element === null) { return; }
  if (!element.isConnected) { element = null; box.value = null; return; }
  box.value = element.getBoundingClientRect();
}

/** Open the step's page, then look for its element for a few seconds (the page may still be loading). */
async function showStep(): Promise<void> {
  const now = step.value;
  const search = ++looking;
  element = null;
  box.value = undefined;
  if (now === undefined) { return; }
  const path = now.to === undefined ? undefined : router.resolve(now.to).fullPath;
  if (now.to !== undefined && path !== route.fullPath) { await router.push(now.to).catch(() => undefined); }
  if (now.target === undefined) { box.value = null; return; }
  const deadline = Date.now() + 5_000;
  let tries = 0;
  while (search === looking && Date.now() < deadline) {
    await nextTick();
    // a navigation another one cut short (the page was still settling) is made again
    if (now.to !== undefined && path !== route.fullPath && ++tries % 5 === 0) { await router.push(now.to).catch(() => undefined); }
    const found = findTarget(now.target);
    if (found !== null) {
      element = found;
      found.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
      // the ring follows once the page has settled after the scroll
      await new Promise((resolve) => { requestAnimationFrame(resolve); });
      if (search === looking) { measure(); }
      return;
    }
    await new Promise((resolve) => { setTimeout(resolve, 120); });
  }
  if (search === looking) { box.value = null; }
}

watch(() => [active.value?.tour.id, active.value?.index], () => { void showStep(); }, { immediate: true });

/** The card goes to the end of the screen away from the element. */
const cardTop = computed(() => box.value !== undefined && box.value !== null && box.value.top + box.value.height / 2 > window.innerHeight / 2);
const ring = computed(() => {
  const rect = box.value;
  if (rect === undefined || rect === null) { return undefined; }
  const pad = 6;
  return { left: `${rect.left - pad}px`, top: `${rect.top - pad}px`, width: `${rect.width + pad * 2}px`, height: `${rect.height + pad * 2}px` };
});
/** What a missing element means, in words. */
const missing = computed(() => (step.value?.target === PAGE_HEAD ? 'This page isn’t open here.' : 'That part isn’t on this page here: it may need a wider screen, or something this hub doesn’t have yet.'));

function onKey(event: KeyboardEvent): void {
  if (event.key === 'Escape' && active.value !== undefined) { guide.end(); }
}
let timer: ReturnType<typeof setInterval> | undefined;
onMounted(() => {
  window.addEventListener('scroll', measure, true);
  window.addEventListener('resize', measure);
  window.addEventListener('keydown', onKey);
  // the page can move under the element (a list loading above it)
  timer = setInterval(measure, 500);
});
onBeforeUnmount(() => {
  window.removeEventListener('scroll', measure, true);
  window.removeEventListener('resize', measure);
  window.removeEventListener('keydown', onKey);
  clearInterval(timer);
});

/** The way back to the Setup guide, while a "Take me there" page is open. */
const returnStep = computed(() => (active.value === undefined && route.name !== ROUTES.setupGuide ? guide.returnTo.value : undefined));
</script>

<template>
  <template v-if="active && step">
    <div v-if="ring" class="ring" :style="ring" aria-hidden="true" data-testid="tour-spotlight" />
    <section
      class="card" :class="{ top: cardTop }" role="dialog" aria-modal="false" aria-labelledby="tour-title" data-layer
      data-testid="tour-card" :data-tour="active.tour.id" :data-step="active.index" :data-found="box === null ? 'no' : box === undefined ? 'looking' : 'yes'"
      :data-steps="active.steps.length" :data-expect="step.target !== undefined && !locked ? 'yes' : 'no'"
    >
      <header class="head">
        <p class="where">{{ active.tour.title }} · {{ active.index + 1 }} of {{ active.steps.length }}</p>
        <UiIconButton icon="x" label="End the tour" size="sm" data-testid="tour-end" @click="guide.end()" />
      </header>
      <h2 id="tour-title" class="title">{{ step.title }}</h2>
      <div class="body" aria-live="polite">
        <UiMarkdown :source="step.body" />
        <p v-if="locked" class="locked" data-testid="tour-locked">
          <UiBadge tone="accent">{{ EDITIONS[locked.edition].name }}</UiBadge>
          <span>{{ locked.name }} comes with {{ EDITIONS[locked.edition].name }}.</span>
          <a :href="EDITIONS[locked.edition].link" target="_blank" rel="noopener">{{ EDITIONS[locked.edition].action }}</a>
        </p>
        <p v-else-if="box === null && step.target !== undefined" class="dim" data-testid="tour-missing">{{ missing }}</p>
      </div>
      <footer class="foot">
        <UiButton variant="ghost" size="sm" :disabled="active.index === 0" data-testid="tour-back" @click="guide.back()">Back</UiButton>
        <UiButton variant="primary" size="sm" :icon-right="active.index === active.steps.length - 1 ? 'check' : 'arrow-right'" data-testid="tour-next" @click="guide.next()">
          {{ active.index === active.steps.length - 1 ? 'Finish' : 'Next' }}
        </UiButton>
      </footer>
    </section>
  </template>
  <div v-else-if="returnStep" class="back-chip" data-layer data-testid="guide-return">
    <RouterLink :to="links.setupGuide(returnStep)" class="back-link" @click="guide.returnTo.value = undefined">
      Back to the Setup guide: {{ stepOf(returnStep).title }}
    </RouterLink>
    <UiIconButton icon="x" label="Close" size="sm" @click="guide.returnTo.value = undefined" />
  </div>
</template>

<style scoped>
.ring {
  position: fixed; z-index: var(--z-toast); pointer-events: none; border-radius: var(--radius-lg);
  box-shadow: 0 0 0 3px var(--accent), 0 0 0 9999px color-mix(in oklab, black 38%, transparent);
  transition: left var(--medium) var(--ease), top var(--medium) var(--ease), width var(--medium) var(--ease), height var(--medium) var(--ease);
}
.card {
  position: fixed; z-index: var(--z-toast); right: var(--space-5); bottom: max(var(--space-5), var(--safe-bottom)); display: grid; gap: var(--space-2);
  width: min(380px, calc(100vw - 2 * var(--space-4))); max-height: 50vh; overflow: auto; padding: var(--space-4);
  background: var(--surface); color: var(--text); border: 1px solid var(--border); border-radius: var(--radius-lg); box-shadow: var(--shadow-lg);
  animation: ui-rise-in var(--medium) var(--ease);
}
.card.top { top: var(--space-5); bottom: auto; }
.head { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); }
.where { margin: 0; color: var(--text-dim); font-size: var(--text-xs); }
.title { margin: 0; font-size: var(--text-md, 1.05rem); }
.body { font-size: var(--text-sm); }
.body :deep(p) { margin: 0; }
.locked { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); margin: var(--space-2) 0 0; }
.dim { margin: var(--space-2) 0 0; color: var(--text-dim); }
.foot { display: flex; justify-content: space-between; gap: var(--space-2); }
.back-chip {
  position: fixed; z-index: var(--z-toast); left: 50%; bottom: max(var(--space-5), var(--safe-bottom)); transform: translateX(-50%); display: flex; align-items: center; gap: var(--space-1);
  max-width: calc(100vw - 2 * var(--space-4)); padding: var(--space-1) var(--space-1) var(--space-1) var(--space-4);
  background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius-full); box-shadow: var(--shadow-lg); font-size: var(--text-sm);
}
.back-link { color: var(--accent); font-weight: var(--weight-medium); text-decoration: none; overflow-wrap: anywhere; }
.back-link:hover { text-decoration: underline; }
@media (max-width: 759px) {
  .card { left: var(--space-3); right: var(--space-3); width: auto; bottom: max(var(--space-3), var(--safe-bottom)); }
  .card.top { top: var(--space-3); }
}
@media (prefers-reduced-motion: reduce) { .ring { transition: none; } .card { animation: none; } }
</style>
