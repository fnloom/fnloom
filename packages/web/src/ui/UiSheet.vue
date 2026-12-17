<script setup lang="ts">
/**
 * A bottom sheet (`v-model:open`) for a phone: a modal panel up from the bottom with a grab handle, a title, a close
 * button and the body (default slot), which scrolls. It opens part of the way up; dragging its handle (or title) up
 * takes it to the whole screen, and down shrinks it or closes it (`sheetAfterDrag`). The handle is a button too:
 * Enter or Space switches between part and full screen. Escape, a press on the backdrop, the close button and the
 * device's Back (where the browser has a `CloseWatcher`) close it; focus stays inside while it is open and goes back
 * after (`UiModal`).
 */
import { computed, onBeforeUnmount, ref, useId, useTemplateRef, watch } from 'vue';
import UiIconButton from './UiIconButton.vue';
import UiModal from './UiModal.vue';
import { sheetAfterDrag, watchBack, type SheetSize } from './sheet.ts';

defineOptions({ inheritAttrs: false });

withDefaults(defineProps<{ title: string; description?: string }>(), { description: '' });
const open = defineModel<boolean>('open', { required: true });
const slots = defineSlots<{ default?: () => unknown }>();

const id = useId();
const size = ref<SheetSize>('half');
/** How far the current drag has gone (px, down positive); undefined while not dragging. */
const dragged = ref<number | undefined>(undefined);
const sheet = useTemplateRef<HTMLElement>('sheet');
let drag: { pointer: number; from: number; height: number; onGrab: boolean } | undefined;
let stopBack: (() => void) | undefined;

watch(open, (now) => {
  stopBack?.();
  stopBack = undefined;
  if (now) {
    size.value = 'half';
    stopBack = watchBack(() => { open.value = false; });
  }
}, { immediate: true });
onBeforeUnmount(() => { stopBack?.(); });

/** Px a press may move and still be a tap. */
const TAP = 6;
const viewport = (): number => (typeof window === 'undefined' ? 800 : window.innerHeight);

function onDown(event: PointerEvent): void {
  if (event.button !== 0 || drag !== undefined) { return; }
  // the close button is pressed, not dragged
  if (event.target instanceof Element && event.target.closest('button:not(.grab)') !== null) { return; }
  const height = sheet.value?.parentElement?.getBoundingClientRect().height ?? 0;
  drag = { pointer: event.pointerId, from: event.clientY, height, onGrab: event.target instanceof Element && event.target.closest('.grab') !== null };
  dragged.value = 0;
  // the drag goes on when the finger leaves the header (not every browser can capture: jsdom)
  if (event.currentTarget instanceof Element && typeof event.currentTarget.setPointerCapture === 'function') { event.currentTarget.setPointerCapture(event.pointerId); }
}

function onMove(event: PointerEvent): void {
  if (drag?.pointer !== event.pointerId) { return; }
  dragged.value = event.clientY - drag.from;
}

function onUp(event: PointerEvent): void {
  if (drag?.pointer !== event.pointerId) { return; }
  const dy = dragged.value ?? 0;
  const tapped = drag.onGrab && Math.abs(dy) <= TAP;
  drag = undefined;
  dragged.value = undefined;
  // a tap on the handle (the pointer was captured, so its click lands on the header, not the handle)
  if (tapped) { toggleSize(); return; }
  const next = sheetAfterDrag(size.value, dy, viewport());
  if (next === 'closed') { open.value = false; } else { size.value = next; }
}

function onCancel(): void {
  drag = undefined;
  dragged.value = undefined;
}

/** A tap on the handle (no drag) or Enter/Space on it: between part and full screen. */
function toggleSize(): void {
  size.value = size.value === 'full' ? 'half' : 'full';
}
/** The handle's click from the keyboard (Enter, Space: `detail` 0); a pointer's tap is `onUp`'s. */
function onGrabClick(event: MouseEvent): void {
  if (event.detail === 0) { toggleSize(); }
}

/** The panel's size: part or full screen, following a drag as it goes (up grows it, down slides it). */
const panelStyle = computed(() => {
  const dy = dragged.value;
  const full = size.value === 'full';
  const style: Record<string, string> = { maxHeight: '100dvh', height: full ? '100dvh' : 'auto' };
  if (!full) { style['maxHeight'] = 'var(--sheet-half, 62dvh)'; }
  if (dy !== undefined && drag !== undefined) {
    style['transition'] = 'none';
    if (dy < 0) {
      style['height'] = `min(100dvh, ${Math.round(drag.height - dy)}px)`;
      style['maxHeight'] = '100dvh';
    } else {
      style['transform'] = `translateY(${Math.round(dy)}px)`;
    }
  }
  return style;
});
</script>

<template>
  <UiModal
    v-model:open="open" placement="bottom" :labelled-by="`${id}-title`" :described-by="description === '' ? undefined : `${id}-desc`"
    class="ui-sheet-panel" :class="{ full: size === 'full' }" :style="panelStyle" v-bind="$attrs"
  >
    <div ref="sheet" class="ui-sheet" :data-size="size">
      <header class="head" @pointerdown="onDown" @pointermove="onMove" @pointerup="onUp" @pointercancel="onCancel">
        <button
          type="button" class="grab" :aria-label="size === 'full' ? 'Shrink the sheet' : 'Expand the sheet to full screen'" :aria-expanded="size === 'full' ? 'true' : 'false'"
          data-testid="sheet-grab" @click="onGrabClick"
        >
          <span class="bar" aria-hidden="true" />
        </button>
        <div class="titles">
          <h2 :id="`${id}-title`" class="title">{{ title }}</h2>
          <p v-if="description !== ''" :id="`${id}-desc`" class="description">{{ description }}</p>
        </div>
        <UiIconButton icon="x" label="Close" size="sm" data-testid="sheet-close" @click="open = false" />
      </header>
      <div v-if="slots.default" class="body"><slot /></div>
    </div>
  </UiModal>
</template>

<style scoped>
.ui-sheet { display: flex; flex-direction: column; flex: 1; min-height: 0; }
.head {
  display: grid; grid-template-columns: 1fr auto; grid-template-areas: 'grab grab' 'titles close'; align-items: center; gap: 0 var(--space-2);
  padding: 0 var(--space-4) var(--space-2); border-bottom: 1px solid var(--border); touch-action: none; user-select: none; cursor: grab;
}
.grab {
  grid-area: grab; display: grid; place-items: center; width: 100%; height: 24px; padding: 0; border: 0; background: transparent; cursor: grab; touch-action: none;
}
.grab:focus-visible { outline: none; box-shadow: var(--ring); border-radius: var(--radius); }
.bar { width: 40px; height: 4px; border-radius: var(--radius-full); background: var(--border-strong, var(--text-faint)); }
.titles { grid-area: titles; min-width: 0; }
.title { margin: 0; font-size: var(--text-md, var(--text-base)); font-weight: var(--weight-strong); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.description { margin: 2px 0 0; color: var(--text-dim); font-size: var(--text-sm); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.head > :last-child { grid-area: close; }
.body { flex: 1; min-height: 0; overflow: auto; overscroll-behavior: contain; padding: var(--space-3) var(--space-4) var(--space-5); }
</style>

<style>
/* the panel UiModal draws (outside this component's scope): its height follows the sheet's size, smoothly */
.ui-modal.bottom .panel.ui-sheet-panel { transition: transform var(--slow) var(--ease), opacity var(--medium) var(--ease), height var(--medium) var(--ease), max-height var(--medium) var(--ease), border-radius var(--medium) var(--ease); }
.ui-modal.bottom .panel.ui-sheet-panel.full { border-radius: 0; padding-top: var(--safe-top); }
</style>
