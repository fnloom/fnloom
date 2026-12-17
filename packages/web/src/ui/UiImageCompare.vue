<script setup lang="ts">
/**
 * Two pictures compared with a slider: the after picture with the before one over its left part, and a handle on the
 * divider. Drag anywhere on it (mouse, pen or touch), or focus the handle and use the arrow keys (a step; Shift for
 * more), Page Up / Page Down, Home and End. A hub resource's uri (`hub://resources/…`) is drawn from the hub. The labels
 * sit in the corners; a caption under it.
 */
import { ResourceUri } from '@fnloom/core';
import { RESOURCE_LINK } from '@fnloom/sdk';
import { inject, ref, watch } from 'vue';
import { clampPercent, compareAt, compareKey } from './compare.ts';
import { IMAGE_RESOLVER } from './image/actions.ts';

const props = withDefaults(defineProps<{
  before: string;
  after: string;
  beforeLabel?: string;
  afterLabel?: string;
  caption?: string | undefined;
  /** Where the divider starts (percent from the left). */
  start?: number;
}>(), { beforeLabel: 'Before', afterLabel: 'After', caption: undefined, start: 50 });

const resolve = inject(IMAGE_RESOLVER, undefined);
const value = defineModel<number>('value', { default: 50 });
value.value = clampPercent(props.start);
const box = ref<HTMLElement | null>(null);
const sources = ref<{ before: string; after: string }>({ before: '', after: '' });
const failed = ref(false);
let dragging = false;

/** The address the browser draws a picture from: as given, or a hub resource's address. */
async function shown(src: string): Promise<string> {
  if (!RESOURCE_LINK.test(src)) return src;
  const uri = ResourceUri.safeParse(src);
  if (!uri.success || resolve === undefined) throw new Error('no address');
  return resolve(uri.data);
}

watch(() => [props.before, props.after] as const, async ([before, after]) => {
  failed.value = false;
  try {
    const [one, two] = await Promise.all([shown(before), shown(after)]);
    sources.value = { before: one, after: two };
  } catch {
    failed.value = true;
  }
}, { immediate: true });

function moveTo(event: PointerEvent): void {
  const rect = box.value?.getBoundingClientRect();
  if (rect === undefined) return;
  value.value = compareAt(event.clientX, rect.left, rect.width);
}
function onDown(event: PointerEvent): void {
  dragging = true;
  if (event.currentTarget instanceof Element) event.currentTarget.setPointerCapture(event.pointerId);
  moveTo(event);
}
function onMove(event: PointerEvent): void {
  if (dragging) moveTo(event);
}
function onUp(): void {
  dragging = false;
}
function onKey(event: KeyboardEvent): void {
  const next = compareKey(value.value, event.key, event.shiftKey);
  if (next === undefined) return;
  event.preventDefault();
  value.value = next;
}
</script>

<template>
  <figure class="ui-compare" data-testid="image-compare">
    <div
      ref="box" class="frame" :style="{ '--at': `${String(value)}%` }"
      @pointerdown="onDown" @pointermove="onMove" @pointerup="onUp" @pointercancel="onUp"
    >
      <p v-if="failed" class="failed">Couldn't load the pictures.</p>
      <template v-else>
        <img class="after" :src="sources.after || undefined" :alt="afterLabel" draggable="false" referrerpolicy="no-referrer" />
        <img class="before" :src="sources.before || undefined" :alt="beforeLabel" draggable="false" referrerpolicy="no-referrer" />
        <span class="label left">{{ beforeLabel }}</span>
        <span class="label right">{{ afterLabel }}</span>
        <div class="divider" aria-hidden="true" />
        <button
          type="button" class="handle" role="slider" :aria-valuenow="Math.round(value)" aria-valuemin="0" aria-valuemax="100"
          :aria-valuetext="`${String(Math.round(value))}% ${beforeLabel}`" :aria-label="`Compare ${beforeLabel} and ${afterLabel}`" data-testid="image-compare-handle"
          @keydown="onKey"
        >
          <span aria-hidden="true">‹ ›</span>
        </button>
      </template>
    </div>
    <figcaption v-if="caption" class="caption">{{ caption }}</figcaption>
  </figure>
</template>

<style scoped>
.ui-compare { display: grid; gap: var(--space-1); min-width: 0; margin: 0; }
.frame {
  position: relative; overflow: hidden; max-width: 100%; border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface-2);
  touch-action: none; user-select: none; cursor: ew-resize;
}
img { display: block; width: 100%; height: auto; pointer-events: none; }
.before { position: absolute; inset: 0; height: 100%; object-fit: cover; clip-path: inset(0 calc(100% - var(--at)) 0 0); }
.divider { position: absolute; top: 0; bottom: 0; left: var(--at); width: 2px; margin-left: -1px; background: var(--surface); box-shadow: 0 0 0 1px rgb(0 0 0 / 25%); pointer-events: none; }
.handle {
  position: absolute; top: 50%; left: var(--at); display: grid; place-items: center; width: 36px; height: 36px; margin: -18px 0 0 -18px; padding: 0;
  border: 2px solid var(--surface); border-radius: var(--radius-full); background: var(--accent); color: var(--accent-contrast, #fff); font-size: var(--text-sm);
  box-shadow: var(--shadow-md, 0 2px 6px rgb(0 0 0 / 30%)); cursor: ew-resize;
}
.handle:focus-visible { outline: none; box-shadow: var(--ring); }
.label {
  position: absolute; top: var(--space-2); max-width: 45%; padding: 2px var(--space-2); border-radius: var(--radius-sm); background: rgb(0 0 0 / 55%); color: #fff;
  font-size: var(--text-xs); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; pointer-events: none;
}
.label.left { left: var(--space-2); }
.label.right { right: var(--space-2); }
.failed { margin: 0; padding: var(--space-4); color: var(--text-dim); font-size: var(--text-sm); text-align: center; }
.caption { color: var(--text-dim); font-size: var(--text-xs); }
</style>
