<script setup lang="ts">
/**
 * A picture, the one way the app draws one (the SDK's `SharedComponents.Image`): a thumbnail, fitted, or at its own
 * width, with saved marks drawn over it when given. Clicking it opens it large with its action bar under it; the corner
 * button (or a long press on a phone) opens the same actions as a menu without opening it. The actions come from the
 * app (`IMAGE_ACTIONS`: its own and the loaded systems'), knowing where the picture is shown (`where`) and the chat
 * around it (`IMAGE_CHAT`). `actions: false` draws it plain, opening large only.
 */
import { ResourceUri, type ContentRef, type Markup, type RunId, type SessionId } from '@fnloom/core';
import { RESOURCE_LINK, type ImageWhere } from '@fnloom/sdk';
import { computed, inject, onBeforeUnmount, ref, shallowRef, watch } from 'vue';
import UiIcon from '../UiIcon.vue';
import UiImageViewer from '../UiImageViewer.vue';
import UiModal from '../UiModal.vue';
import UiPopover from '../UiPopover.vue';
import UiImageMarkup from '../markup/UiImageMarkup.vue';
import { overlayId, overlaySvg } from '../markup/render.ts';
import { useLongPress } from '../press.ts';
import { IMAGE_RESOLVER, type ImageActionContext, type ImageActionItem } from './actions.ts';
import { SAMPLE_DRAWING, SAMPLE_PICTURE } from './sample.ts';
import { pictureFileName, usePictureActions } from './use.ts';
import UiImageActionBar from './UiImageActionBar.vue';

const props = withDefaults(defineProps<{
  /** Its address; a hub resource's uri (`hub://resources/…`) is drawn from the hub. */
  src: string;
  alt?: string | undefined;
  name?: string | undefined;
  mime?: string | undefined;
  uri?: ResourceUri | undefined;
  contentRef?: ContentRef | undefined;
  where: ImageWhere;
  session?: SessionId | undefined;
  run?: RunId | undefined;
  markup?: Markup | undefined;
  size?: 'thumb' | 'fit' | 'full' | undefined;
  actions?: boolean | undefined;
  /** From another host and not in the hub yet (actions import it first). */
  outside?: boolean | undefined;
  /** A picture staged in the composer: its marks, and setting them (Mark up there changes the chip). */
  staged?: ImageActionContext['staged'] | undefined;
}>(), {
  alt: '', name: undefined, mime: undefined, uri: undefined, contentRef: undefined, session: undefined, run: undefined, markup: undefined,
  size: 'fit', actions: true, outside: false, staged: undefined,
});

const resolve = inject(IMAGE_RESOLVER, undefined);
const uid = overlayId();

const natural = ref<{ width: number; height: number } | undefined>(undefined);
const failed = ref(false);
/** A hub resource's uri given as the address, else undefined. */
const asResource = (src: string): ResourceUri | undefined => (RESOURCE_LINK.test(src) ? ResourceUri.safeParse(src).data : undefined);
/** The address the browser draws from: `src`, or a hub resource's presigned address. */
const shownSrc = ref('');
/** The hub resource it is: given, or its `src` when that is a resource's uri. */
const resource = computed(() => props.uri ?? asResource(props.src));
async function find(src: string): Promise<void> {
  failed.value = false;
  if (src === SAMPLE_PICTURE) { shownSrc.value = SAMPLE_DRAWING; return; }
  const uri = asResource(src);
  if (uri === undefined) { shownSrc.value = src; return; }
  shownSrc.value = '';
  if (resolve === undefined) { failed.value = true; return; }
  try {
    shownSrc.value = await resolve(uri);
  } catch {
    failed.value = true;
  }
}
/** The waits before a hub picture that didn't arrive is asked for again: a busy hub turns some requests away. */
const AGAIN = [1000, 3000, 8000] as const;
let tries = 0;
let again: ReturnType<typeof setTimeout> | undefined;
watch(() => props.src, async (src) => {
  clearTimeout(again);
  tries = 0;
  await find(src);
}, { immediate: true });
onBeforeUnmount(() => { clearTimeout(again); });
function onError(): void {
  const wait = AGAIN[tries];
  if (asResource(props.src) === undefined || wait === undefined) { failed.value = true; return; }
  tries += 1;
  shownSrc.value = '';
  again = setTimeout(() => { void find(props.src); }, wait);
}
const large = ref(false);
const menuOpen = ref(false);
const corner = ref<HTMLElement | null>(null);
/** Where the menu hangs from: the corner button, or the picture after a long press. */
const anchor = ref<HTMLElement | null>(null);
const shown = shallowRef<readonly ImageActionItem[]>([]);

function onLoad(event: Event): void {
  if (event.target instanceof HTMLImageElement && event.target.naturalWidth > 0) { natural.value = { width: event.target.naturalWidth, height: event.target.naturalHeight }; }
}

const fileName = computed(() => pictureFileName({ name: props.name, uri: resource.value, src: props.src }));
const pictures = usePictureActions(() => ({
  src: shownSrc.value, name: props.name, mime: props.mime, uri: resource.value, contentRef: props.contentRef, where: props.where,
  session: props.session, run: props.run, outside: props.outside, width: natural.value?.width, height: natural.value?.height, staged: props.staged,
}), () => { menuOpen.value = false; large.value = true; });

/** The actions for the picture now (asked when the menu or the large view opens, so they fit what is loaded then). */
function actionsNow(): ImageActionItem[] {
  return props.actions ? pictures.list() : [];
}

function openLarge(): void {
  shown.value = actionsNow().filter((item) => item.id !== 'app:open');
  large.value = true;
}
function openMenu(at: HTMLElement | null): void {
  shown.value = actionsNow();
  anchor.value = at;
  menuOpen.value = shown.value.length > 0;
}

const press = useLongPress((target) => { if (props.actions) { openMenu(target); } });
function onClick(event: MouseEvent): void {
  if (press.consumed(event)) { return; }
  openLarge();
}

const svg = computed(() => (props.markup === undefined || props.markup.shapes.length === 0 ? '' : overlaySvg(props.markup, natural.value?.width ?? props.markup.width, natural.value?.height ?? props.markup.height, uid)));
const label = computed(() => {
  const what = props.alt !== '' ? props.alt : fileName.value;
  const marks = props.markup?.shapes.length ?? 0;
  return `Open picture: ${what}${marks > 0 ? `, ${marks} ${marks === 1 ? 'mark' : 'marks'}` : ''}`;
});
</script>

<template>
  <figure class="ui-image" :class="[size, { plain: !actions, failed }]" data-testid="ui-image" :data-where="where">
    <button
      type="button" class="opener" :aria-label="label" :title="alt || fileName" :disabled="shownSrc === ''"
      v-on="press.handlers" @click="onClick"
    >
      <span v-if="shownSrc === '' && !failed" class="placeholder" aria-hidden="true" />
      <span v-else-if="failed" class="broken"><UiIcon name="image" :size="size === 'thumb' ? 18 : 24" /><span v-if="size !== 'thumb'">The picture couldn't be loaded</span></span>
      <span v-else class="frame">
        <img :src="shownSrc" :alt="alt" loading="lazy" referrerpolicy="no-referrer" draggable="false" @load="onLoad" @error="onError" />
        <!-- eslint-disable-next-line vue/no-v-html -- core's markupSvg, which escapes every text it writes -->
        <span v-if="svg !== ''" class="marks" aria-hidden="true" v-html="svg" />
      </span>
    </button>
    <button
      v-if="actions && shownSrc !== ''" ref="corner" type="button" class="corner" data-layer aria-label="Picture actions" aria-haspopup="menu" :aria-expanded="menuOpen ? 'true' : 'false'"
      data-testid="image-menu" @click.stop="openMenu(corner)"
    >
      <UiIcon name="more" :size="16" />
    </button>
    <UiPopover v-model:open="menuOpen" :anchor="anchor" side="bottom" align="end" role="menu" label="Picture actions">
      <UiImageActionBar :actions="shown" layout="menu" @ran="menuOpen = false" />
    </UiPopover>
    <UiImageViewer v-if="large && svg === ''" v-model:open="large" :src="shownSrc" :alt="alt || fileName">
      <template v-if="shown.length > 0" #actions>
        <UiImageActionBar :actions="shown" @ran="(id) => { if (id !== 'app:download' && id !== 'app:copy') { large = false; } }" />
      </template>
    </UiImageViewer>
    <!-- a marked picture opens with its marks and their notes -->
    <UiModal v-if="large && svg !== '' && markup" v-model:open="large" :label="alt || fileName" width="min(96vw, 1100px)">
      <div class="marked-view" data-testid="image-viewer">
        <div class="marked-head">
          <span class="marked-title">{{ alt || fileName }}</span>
          <button type="button" class="marked-close" aria-label="Close" @click="large = false"><UiIcon name="x" :size="18" /></button>
        </div>
        <UiImageMarkup :src="shownSrc" :markup="markup" mode="look" :alt="alt || fileName" :width="natural?.width" :height="natural?.height" />
        <div v-if="shown.length > 0" class="marked-actions">
          <UiImageActionBar :actions="shown" @ran="(id) => { if (id !== 'app:download' && id !== 'app:copy') { large = false; } }" />
        </div>
      </div>
    </UiModal>
  </figure>
</template>

<style scoped>
.ui-image { position: relative; display: inline-block; max-width: 100%; margin: 0; vertical-align: top; line-height: 0; }
.opener {
  display: block; max-width: 100%; padding: 0; border: 0; border-radius: var(--radius); background: transparent; color: inherit; cursor: zoom-in;
  -webkit-touch-callout: none; user-select: none; -webkit-user-select: none;
}
.opener:focus-visible { outline: none; box-shadow: var(--ring); }
.opener:disabled { cursor: default; }
.frame { position: relative; display: block; overflow: hidden; border-radius: var(--radius); }
.frame img { display: block; max-width: 100%; height: auto; }
.marks { position: absolute; inset: 0; pointer-events: none; }
.marks :deep(svg) { display: block; width: 100%; height: 100%; }
.fit .frame img { max-height: min(60dvh, 420px); width: auto; object-fit: contain; }
.thumb .opener, .thumb .frame { width: 96px; height: 96px; }
.thumb .frame { border: 1px solid var(--border); background: var(--surface-2); }
.thumb .frame img { width: 100%; height: 100%; max-width: none; object-fit: cover; }
.thumb .marks :deep(svg) { display: none; }
.thumb .frame:has(.marks)::after {
  content: ''; position: absolute; right: 5px; bottom: 5px; width: 8px; height: 8px; border: 2px solid #fff; border-radius: 50%; background: #e11d48;
}
.placeholder { display: block; width: 96px; height: 96px; border-radius: var(--radius); background: var(--surface-2); background-image: linear-gradient(90deg, transparent, var(--surface-3), transparent); background-size: 200% 100%; animation: ui-shimmer 1.4s infinite; }
.fit .placeholder, .full .placeholder { width: min(320px, 100%); height: 200px; }
.broken { display: inline-flex; align-items: center; justify-content: center; gap: var(--space-2); min-width: 96px; min-height: 96px; padding: var(--space-3); border: 1px dashed var(--border-strong); border-radius: var(--radius); color: var(--text-faint); font-size: var(--text-sm); line-height: var(--leading-tight); }
.corner {
  position: absolute; top: 6px; right: 6px; display: grid; place-items: center; width: 28px; height: 28px; padding: 0; border: 0; border-radius: var(--radius-full);
  background: color-mix(in oklab, var(--surface) 86%, transparent); color: var(--text); box-shadow: var(--shadow-sm); backdrop-filter: blur(6px);
  opacity: 0; transition: opacity var(--fast) var(--ease); cursor: pointer;
}
.thumb .corner { top: 4px; right: 4px; width: 24px; height: 24px; }
.ui-image:hover .corner, .ui-image:focus-within .corner, .corner[aria-expanded='true'] { opacity: 1; }
.corner:focus-visible { outline: none; box-shadow: var(--ring); }
@media (hover: none) { .corner { opacity: 0.92; } }
.marked-view { display: grid; gap: var(--space-3); max-height: 94dvh; padding: var(--space-3); overflow: auto; line-height: normal; }
.marked-head { display: flex; align-items: center; gap: var(--space-2); }
.marked-title { flex: 1; min-width: 0; overflow: hidden; color: var(--text); font-weight: var(--weight-medium); text-overflow: ellipsis; white-space: nowrap; }
.marked-close { display: grid; place-items: center; width: 32px; height: 32px; padding: 0; border: 0; border-radius: var(--radius); background: transparent; color: var(--text-dim); cursor: pointer; }
.marked-close:hover { background: var(--surface-2); color: var(--text); }
.marked-close:focus-visible { outline: none; box-shadow: var(--ring); }
.marked-actions { display: flex; justify-content: center; }
</style>
