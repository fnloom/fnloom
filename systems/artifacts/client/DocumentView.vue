<script setup lang="ts">
/**
 * A document as its exports look: the hub's HTML of it in a frame that runs nothing (`document-frame.ts`), as tall as
 * what is in it, in the app's light or dark. The app draws its live parts over their places in it: widgets and
 * diagrams at their own height, the hub's pictures at the size the document gives them (opened large with their
 * actions, as anywhere), pictures from elsewhere asked about first, and Copy on code. Links to a heading scroll there,
 * links to the app's pages open in it, others in a tab of their own.
 *
 * Until the first page is ready, and whenever the hub can't write one, the slot shows (the document in the app's own
 * Markdown), so a document is never blank and never waits; then the page takes its place at once, already drawn.
 */
import { APP_COMPONENTS, CHAT_HOST } from '@fnloom/sdk';
import { computed, inject, onBeforeUnmount, onMounted, reactive, ref, shallowRef, useTemplateRef, watch, type ComponentPublicInstance } from 'vue';
import { readWidgetFence, type WidgetEmbed } from '../shared/index.ts';
import { blankPicture, copyText, DOCUMENT_CSP, DOCUMENT_SANDBOX, DOCUMENT_SHELL, fenced, linkTarget, putDocument, type DocumentPart, type DocumentReader, type WrittenDocument } from './document-frame.ts';
import type { WidgetDraw } from './library.ts';
import WidgetEmbedView from './WidgetEmbedView.vue';

const props = defineProps<{ source: string; read: DocumentReader; widget?: WidgetDraw | undefined }>();
defineSlots<{
  /** The document until its page is ready; `failed` when it won't come. */
  default(state: { failed: boolean }): unknown;
}>();

/** How long the first page waits for its fonts and pictures before it shows without them, in milliseconds. */
const SETTLE = 1_200;
/** How far outside the screen a document is written, so it is there when it is scrolled to. */
const NEAR = '600px';

const parts = inject(APP_COMPONENTS, undefined);
const chat = inject(CHAT_HOST, undefined);
const root = useTemplateRef<HTMLElement>('root');
const frame = useTemplateRef<HTMLIFrameElement>('frame');
const near = ref(false);
const ready = ref(false);
const failed = ref(false);
const height = ref(0);
const written = shallowRef<WrittenDocument | undefined>(undefined);
const places = shallowRef<readonly DocumentPart[]>([]);
interface Box { readonly left: number; readonly top: number; readonly width: number; readonly height: number }
const boxes = reactive(new Map<string, Box>());
const copied = ref('');
/** The live parts' heights, kept over a change of the text. */
const tall = new Map<string, number>();
/** The pictures' places at their own sizes, by part. */
const shapes = new Map<string, string>();
let unloaded = new Set<string>();
let picturesIn = (): void => undefined;
let loaded = false;
let gone = false;

/** The frame's page, once it is there. */
function page(): Document | undefined {
  return loaded ? frame.value?.contentDocument ?? undefined : undefined;
}

// ── Reading ──
let asked = 0;
watch(() => [props.source, near.value] as const, async ([source, wanted]) => {
  if (!wanted) { return; }
  asked += 1;
  const mine = asked;
  try {
    const got = await props.read(source);
    if (mine === asked) { failed.value = false; written.value = got; }
  } catch {
    // the hub couldn't (the system is away, or older): the app's own Markdown stays
    if (mine === asked) { failed.value = true; ready.value = false; loaded = false; written.value = undefined; }
  }
}, { immediate: true });

// ── The page ──
const bodySize = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(soon);
let measuring = 0;
/** Measure in the next frame: a size changed while sizes are being told would be told again at once, without end. */
function soon(): void {
  if (measuring === 0) { measuring = requestAnimationFrame(() => { measuring = 0; measure(); }); }
}

/** Make the frame as tall as its page, and put each part over its place. */
function measure(): void {
  const doc = page();
  if (doc === undefined) { return; }
  for (const { key, place } of places.value) {
    const high = tall.get(key);
    if (high !== undefined) { place.style.minHeight = '0'; place.style.height = `${String(high)}px`; }
  }
  // a page wider than its frame scrolls sideways, and the bar takes room too
  const bar = (frame.value?.clientHeight ?? 0) - doc.documentElement.clientHeight;
  height.value = Math.ceil(doc.body.getBoundingClientRect().height) + (bar > 0 && bar < 30 ? bar : 0);
  const keys = new Set<string>();
  for (const { key, place } of places.value) {
    keys.add(key);
    const { left, top, width, height: high } = place.getBoundingClientRect();
    const had = boxes.get(key);
    if (had?.left !== left || had.top !== top || had.width !== width || had.height !== high) { boxes.set(key, { left, top, width, height: high }); }
  }
  for (const key of [...boxes.keys()]) { if (!keys.has(key)) { boxes.delete(key); } }
}

function onLoad(): void {
  loaded = true;
  const doc = page();
  if (doc === undefined) { return; }
  setTheme();
  doc.addEventListener('scroll', measure, { capture: true, passive: true });
  doc.addEventListener('keydown', passKey);
  bodySize?.disconnect();
  bodySize?.observe(doc.body);
  void show();
}

/** The app's shortcuts work with the focus in the document too. */
function passKey(event: KeyboardEvent): void {
  if (!event.ctrlKey && !event.metaKey && event.key !== 'Escape') { return; }
  const { key, code, ctrlKey, metaKey, shiftKey, altKey } = event;
  const taken = frame.value?.dispatchEvent(new KeyboardEvent('keydown', { key, code, ctrlKey, metaKey, shiftKey, altKey, bubbles: true, cancelable: true })) === false;
  if (taken) { event.preventDefault(); }
}

/** Put the written document in the page, and show the page once its fonts and pictures are in (or have had their time). */
async function show(): Promise<void> {
  const doc = page();
  const now = written.value;
  if (doc === undefined || now === undefined) { return; }
  const found = putDocument(doc, now);
  for (const { key, kind, place } of found) { if (kind === 'picture') { place.setAttribute('src', shapes.get(key) ?? blankPicture(640, 360)); } }
  for (const link of doc.querySelectorAll<HTMLAnchorElement>('a[href]')) { follow(link); }
  places.value = found;
  measure();
  if (ready.value) { return; }
  unloaded = new Set(found.filter(({ key, kind }) => kind === 'picture' && !shapes.has(key)).map(({ key }) => key));
  const pictures = new Promise<void>((done) => {
    picturesIn = done;
    if (unloaded.size === 0) { done(); }
  });
  const late = new Promise<void>((done) => { setTimeout(done, SETTLE); });
  // where there is no fonts API, they show as they come
  const fonts: Promise<unknown> = 'fonts' in doc ? doc.fonts.ready : Promise.resolve();
  await Promise.race([Promise.all([fonts, pictures]), late]);
  if (gone || written.value === undefined) { return; }
  measure();
  ready.value = true;
}
watch(written, () => { void show(); });

// ── Links ──
function follow(link: HTMLAnchorElement): void {
  const target = linkTarget(link.getAttribute('href') ?? '');
  const go = (event: MouseEvent): void => {
    if (event.button > 1) { return; }
    event.preventDefault();
    if (target === undefined) { return; }
    if (target.to === 'place') { jump(target.id); return; }
    const apart = event.button === 1 || event.ctrlKey || event.metaKey || event.shiftKey;
    if (target.to === 'app' && !apart) {
      if (chat === undefined) { window.location.assign(target.path); } else { chat.navigate(target.path); }
      return;
    }
    window.open(target.to === 'app' ? target.path : target.url, '_blank', 'noopener,noreferrer');
  };
  link.addEventListener('click', go);
  link.addEventListener('auxclick', go);
}

/** Scroll to a heading, figure or note, and put the reader there. */
function jump(id: string): void {
  const target = page()?.getElementById(id);
  if (target === null || target === undefined) { return; }
  target.scrollIntoView({ block: 'start', behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  if (!target.hasAttribute('tabindex')) {
    target.tabIndex = -1;
    target.style.outline = 'none';
  }
  target.focus({ preventScroll: true });
}

// ── The parts the app draws ──
const keyOf = new Map<Element, string>();
const elementOf = new Map<string, Element>();
const partSize = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver((entries) => {
  for (const { target } of entries) {
    const key = keyOf.get(target);
    const high = target.getBoundingClientRect().height;
    if (key !== undefined && high > 0) { tall.set(key, high); }
  }
  soon();
});

/** Follow the height of a part that has its own (Vue gives the element, or null when it goes). */
function grows(key: string, element: Element | ComponentPublicInstance | null): void {
  const had = elementOf.get(key);
  if (had === element) { return; }
  if (had !== undefined) { partSize?.unobserve(had); keyOf.delete(had); elementOf.delete(key); }
  if (element instanceof Element) { elementOf.set(key, element); keyOf.set(element, key); partSize?.observe(element); }
}

/** A picture came (or didn't): its place takes its shape. */
function onPicture(event: Event, part: DocumentPart): void {
  if (!(event.target instanceof HTMLImageElement)) { return; }
  const { naturalWidth, naturalHeight } = event.target;
  const blank = naturalWidth > 0 ? blankPicture(naturalWidth, naturalHeight) : blankPicture(320, 120);
  if (shapes.get(part.key) !== blank) {
    shapes.set(part.key, blank);
    part.place.addEventListener('load', () => {
      measure();
      unloaded.delete(part.key);
      if (unloaded.size === 0) { picturesIn(); }
    }, { once: true });
    part.place.setAttribute('src', blank);
  }
}

/** A widget's fence as the widget it names. */
function embedOf(part: DocumentPart): WidgetEmbed | undefined {
  const read = part.kind === 'widget' ? readWidgetFence(part.source) : undefined;
  return read?.ok === true ? read.embed : undefined;
}

/** What stands over the page, each at its place: pictures as tall as theirs, the others as tall as they are. */
const drawn = computed(() => places.value.flatMap((part) => {
  const box = boxes.get(part.key);
  if (box === undefined) { return []; }
  const style = { left: `${String(box.left)}px`, top: `${String(box.top)}px`, width: `${String(box.width)}px`, ...(part.kind === 'picture' ? { height: `${String(box.height)}px` } : {}) };
  return [{ part, style, embed: embedOf(part) }];
}));

/** What the app's Markdown draws at a part's place: a diagram, or a picture from elsewhere (which it asks about first). */
function markdownOf({ kind, source, alt }: DocumentPart): string {
  return kind === 'diagram' ? fenced('mermaid', source) : `![${alt.replace(/[[\]]/g, ' ')}](${source})`;
}

async function copy(part: DocumentPart): Promise<void> {
  if (!await copyText(part.source)) { return; }
  copied.value = part.key;
  setTimeout(() => { if (copied.value === part.key) { copied.value = ''; } }, 1_500);
}

// ── Light and dark ──
function setTheme(): void {
  const doc = page();
  if (doc === undefined) { return; }
  const chosen = document.documentElement.dataset['theme'];
  doc.documentElement.dataset['theme'] = chosen === 'dark' || chosen === 'light' ? chosen : window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}
const themeSet = new MutationObserver(setTheme);
let seen: IntersectionObserver | undefined;
onMounted(() => {
  themeSet.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  if (typeof IntersectionObserver === 'undefined' || root.value === null) { near.value = true; return; }
  seen = new IntersectionObserver((entries) => {
    if (!entries.some((entry) => entry.isIntersecting)) { return; }
    near.value = true;
    seen?.disconnect();
  }, { rootMargin: NEAR });
  seen.observe(root.value);
});
onBeforeUnmount(() => {
  gone = true;
  asked += 1;
  themeSet.disconnect();
  seen?.disconnect();
  bodySize?.disconnect();
  partSize?.disconnect();
  cancelAnimationFrame(measuring);
});
</script>

<template>
  <div ref="root" class="document" data-testid="document-view" :data-ready="ready ? 'true' : 'false'">
    <div v-if="!ready"><slot :failed="failed" /></div>
    <div v-if="written !== undefined" class="page" :class="{ waiting: !ready }">
      <iframe
        ref="frame" class="frame" :srcdoc="DOCUMENT_SHELL" :sandbox="DOCUMENT_SANDBOX" :csp="DOCUMENT_CSP" allow="" referrerpolicy="no-referrer" title="Document"
        :style="{ height: `${String(height)}px` }" data-testid="document-frame" @load="onLoad"
      ></iframe>
      <div v-for="{ part, style, embed } in drawn" :key="part.key" class="part" :class="part.kind" :style="style" :data-part="part.kind">
        <div v-if="part.kind === 'picture'" class="picture-box" @load.capture="onPicture($event, part)" @error.capture="onPicture($event, part)">
          <component :is="parts.Image" v-if="parts" :src="part.source" where="markdown" size="full" :alt="part.alt" />
        </div>
        <template v-else-if="part.kind === 'code'">
          <component :is="parts.Button" v-if="parts" class="copy" size="sm" variant="secondary" :icon="copied === part.key ? 'check' : 'copy'" data-testid="document-copy" @click="copy(part)">{{ copied === part.key ? 'Copied' : 'Copy' }}</component>
          <button v-else type="button" class="copy" data-testid="document-copy" @click="copy(part)">{{ copied === part.key ? 'Copied' : 'Copy' }}</button>
        </template>
        <div v-else :ref="(element) => { grows(part.key, element); }" class="live">
          <WidgetEmbedView v-if="embed" :embed="embed" :draw="widget" />
          <component :is="parts.Markdown" v-else-if="parts" :source="markdownOf(part)" />
          <pre v-else>{{ part.source }}</pre>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.document { position: relative; min-width: 0; }
.page { position: relative; min-width: 0; }
/* drawn where it will stand, out of sight, so it takes the text's place in one step */
.page.waiting { position: absolute; inset: 0; overflow: hidden; visibility: hidden; pointer-events: none; }
.frame { display: block; width: 100%; border: 0; }
.part { position: absolute; pointer-events: none; }
.part > * { pointer-events: auto; }
.live { display: flow-root; min-width: 0; }
.live :deep(.ui-markdown > *) { margin: 0; }
.part.code { display: flex; justify-content: flex-end; }
.part.code > .copy { margin: 4px; opacity: 0.75; }
.part.code > .copy:hover, .part.code > .copy:focus-visible { opacity: 1; }
/* the picture is exactly its place: the document says how large it is */
.picture-box { height: 100%; }
.picture-box :deep(figure), .picture-box :deep(figure > button:first-of-type), .picture-box :deep(span:has(> img)), .picture-box :deep(img) { display: block; width: 100% !important; max-width: none !important; height: 100% !important; max-height: none !important; }
</style>
