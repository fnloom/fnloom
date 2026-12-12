<script setup lang="ts">
/**
 * A strip of items that scrolls sideways when it doesn't fit, its scrollbar hidden: by touch, by a mouse wheel (a
 * plain vertical one too) and by arrow buttons that sit beside the strip (never over an item), shown only at an end
 * with more beyond it, where the strip also fades. It stops on whole items. The chosen item (the one marked
 * `aria-selected="true"` or `aria-current="page"`) stays in view, clear of the arrows: when it changes (`active`), and
 * as the strip opens or resizes, where it starts at its left when the item shows there and otherwise centres it.
 *
 * The default slot holds the items: links (a nav, with `tag="ul"` and `li`s) or tab buttons (pass `role="tablist"`,
 * `aria-label` and `data-roving`; attributes other than `class` and `style` go to the scrolling list, so the tabs' own keyboard handling works).
 * Give items the `ui-pill` class for the pill look (and wrap a run of them in `ui-pill-group` to show they belong
 * together), or style them yourself. `--strip-pad-x`, `--strip-pad-y` and `--strip-bleed` set the list's padding
 * and how far it reaches past the strip's box (room for focus rings).
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useAttrs, watch, type StyleValue } from 'vue';
import UiIcon from './UiIcon.vue';
import { useMoreEdges } from './edges.ts';
import { arrowScroll, openingScroll, revealScroll, wheelScroll } from './strip.ts';

defineOptions({ inheritAttrs: false });

const props = withDefaults(defineProps<{
  /** What the strip holds, for the arrows' names ("Scroll tabs back"). */
  noun?: string;
  /** The arrows' test ids: `<testid>-back` and `<testid>-on`. */
  testid?: string;
  /** The list's element: `ul` for a list of links. */
  tag?: 'div' | 'ul';
  /** The chosen item's key: when it changes, the strip scrolls just enough to show it. */
  active?: string | number | undefined;
  /** How many items there are: when it changes, the strip settles again on the chosen item. */
  count?: number | undefined;
  /** The arrows' shape: round beside pills, square beside underlined tabs. */
  arrows?: 'round' | 'square';
}>(), { noun: 'items', testid: 'strip', tag: 'div', active: undefined, count: undefined, arrows: 'round' });

/** `class` and `style` go to the strip; every other attribute to the scrolling list. */
const attrs = useAttrs();
const listAttrs = computed(() => {
  const { class: _class, style: _style, ...rest } = attrs;
  return rest;
});
const list = ref<HTMLElement | null>(null);
const edges = useMoreEdges(list);

/** Move the strip to `left`, gliding unless asked not to. */
function scrollTo(left: number, behavior: ScrollBehavior = 'smooth'): void {
  const el = list.value;
  if (el === null || left === el.scrollLeft) { return; }
  if (typeof el.scrollTo === 'function') { el.scrollTo({ left, behavior }); } else { el.scrollLeft = left; }
}

/**
 * Keep the chosen item in view, clear of the edge arrows: a newly chosen one scrolls just into view; on opening and as
 * the strip resizes (`settle`) the strip starts at its left when the item shows there, else centres it.
 */
function reveal(behavior: ScrollBehavior = 'smooth', settle = false): void {
  const el = list.value;
  const item = el?.querySelector<HTMLElement>('[aria-selected="true"], [aria-current="page"]');
  if (!el || !item) { return; }
  const box = { left: item.offsetLeft, width: item.offsetWidth };
  scrollTo(settle ? openingScroll(box, el) : revealScroll(box, el), behavior);
}

/** A vertical mouse wheel scrolls the strip sideways; at its end the wheel goes on to scroll the page. */
function wheel(event: WheelEvent): void {
  const el = list.value;
  const left = el === null ? undefined : wheelScroll(event, el);
  if (el === null || left === undefined) { return; }
  event.preventDefault();
  el.scrollLeft = left;
}

/** An edge arrow: page the strip towards its start (-1) or end (1). */
function page(direction: -1 | 1): void {
  if (list.value !== null) { scrollTo(arrowScroll(direction, list.value)); }
}

watch(() => props.active, () => { void nextTick(() => { reveal(); }); });
watch(() => props.count, () => { void nextTick(() => { reveal('auto', true); }); });
let sizer: ResizeObserver | undefined;
onMounted(() => {
  reveal('auto', true);
  if (typeof ResizeObserver !== 'undefined' && list.value !== null) {
    sizer = new ResizeObserver(() => { reveal('auto', true); });
    sizer.observe(list.value);
  }
});
onBeforeUnmount(() => { sizer?.disconnect(); });

defineExpose({ reveal, list });
</script>

<template>
  <div class="ui-scroll-strip" :class="[`arrows-${arrows}`, $attrs.class]" :style="$attrs.style as StyleValue">
    <component :is="tag" ref="list" v-bind="listAttrs" class="list edge-fade" :data-more="edges" @wheel="wheel">
      <slot />
    </component>
    <!-- touch swipes the strip and the keyboard reaches every item, so the arrows stay out of the tab order -->
    <button v-if="edges === 'start' || edges === 'both'" type="button" class="arrow start" data-layer tabindex="-1" :aria-label="`Scroll ${noun} back`" :data-testid="`${testid}-back`" @click="page(-1)">
      <UiIcon name="chevron-left" :size="16" />
    </button>
    <button v-if="edges === 'end' || edges === 'both'" type="button" class="arrow end" data-layer tabindex="-1" :aria-label="`Scroll ${noun} on`" :data-testid="`${testid}-on`" @click="page(1)">
      <UiIcon name="chevron-right" :size="16" />
    </button>
  </div>
</template>

<style scoped>
.ui-scroll-strip { --strip-pad-x: var(--space-1); --strip-pad-y: var(--space-1); --strip-bleed: var(--space-1); position: relative; display: flex; align-items: stretch; gap: var(--space-1); min-width: 0; }
.list {
  position: relative; flex: 1 1 auto; min-width: 0; display: flex; align-items: center; gap: var(--space-1); list-style: none;
  margin: 0 calc(var(--strip-bleed) * -1); padding: var(--strip-pad-y) var(--strip-pad-x);
  overflow-x: auto; scrollbar-width: none; scroll-snap-type: x mandatory; scroll-padding-inline: var(--strip-pad-x);
}
.list::-webkit-scrollbar { display: none; }
.list > :deep(*) { flex: none; scroll-snap-align: start; }
.arrow {
  flex: none; align-self: center; display: grid; place-items: center; width: 28px; height: 28px; padding: 0; border: 1px solid var(--border);
  border-radius: var(--radius-full); background: var(--surface); color: var(--text-dim); box-shadow: var(--shadow-sm);
  animation: ui-fade-in var(--fast) var(--ease); transition: color var(--fast) var(--ease), background var(--fast) var(--ease);
}
.arrows-square .arrow { height: calc(var(--control) - 4px); border: 0; border-radius: var(--radius-sm); }
.arrow.start { order: -1; }
.arrow.end { order: 1; }
.arrow:hover { color: var(--text); background: var(--surface-2); }
.arrow:active { transform: scale(0.94); }
</style>

<style>
/* The pill look for a strip's items (links or tab buttons), and a group of pills that belong together. */
.ui-pill {
  display: inline-flex; flex: none; scroll-snap-align: start; align-items: center; gap: var(--space-2); height: var(--control-sm); padding: 0 var(--space-3);
  border: 0; border-radius: var(--radius-full); background: transparent; color: var(--text-dim); font: inherit; font-size: var(--text-sm);
  font-weight: var(--weight-medium); white-space: nowrap; text-decoration: none; cursor: pointer;
  transition: background-color var(--fast) var(--ease), color var(--fast) var(--ease);
}
.ui-pill:hover { background: var(--surface-2); color: var(--text); text-decoration: none; }
.ui-pill.active, .ui-pill[aria-selected='true'], .ui-pill[aria-current='page'] { background: var(--accent-soft); color: var(--text); }
.ui-pill.active .ui-icon, .ui-pill[aria-selected='true'] .ui-icon, .ui-pill[aria-current='page'] .ui-icon { color: var(--accent); }
.ui-pill:focus-visible { outline: none; box-shadow: var(--ring); }
.ui-pill-group { display: flex; flex: none; gap: 2px; padding: 0 2px; border-radius: var(--radius-full); background: var(--surface-2); }
.ui-pill-group .ui-pill { height: calc(var(--control-sm) - 4px); }
.ui-pill-group .ui-pill:hover { background: var(--surface); }
.ui-pill-group .ui-pill .ui-icon { color: var(--accent); }
</style>
