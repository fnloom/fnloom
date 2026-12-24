<script setup lang="ts">
/**
 * A deck drawn as slides: each slide a box of the deck's shape (16:9 or 4:3) in its look (theme colours, custom
 * accent, background and text, fonts, scale), laid out as its layout says (columns, comparison panels, a big number,
 * an agenda, a title with a picture), with its own background, dimming, text colour and alignment, full-bleed and
 * split pictures, panels, callouts, table looks, and the deck's footer, number and logo. Each piece's Markdown is
 * drawn by the caller's slot (the document preview, so diagrams and widgets draw too); its layout and id are named,
 * and its speaker notes are under it. Fonts are the deck's when the device has them, else a close stand-in: the exact
 * look of a slide (Typst's own, as in the PDF and PNG) is the page's Exact look.
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { pictureRoom, titleOn } from '../shared/deck-look.ts';
import { cssFill, type SlideView, type ViewBlock } from './deck-view.ts';
import { deckSlides } from './library.ts';

const props = defineProps<{
  source: string;
  /** At most this many slides (the card shows a few). */
  limit?: number | undefined;
}>();

const deck = computed(() => deckSlides(props.source));
const slides = computed(() => deck.value.slides.slice(0, props.limit ?? deck.value.slides.length));
const ratio = computed(() => (deck.value.size === '4:3' ? '4 / 3' : '16 / 9'));
/** The width the slide's CSS pixels are measured against (the HTML export's slide width). */
const basis = computed(() => (deck.value.size === '4:3' ? 960 : 1280));

/** The slide width a live chart keeps its own size at; on a narrower one (a phone) it shrinks with the slide. */
const CHART_BASIS = 860;
const root = ref<HTMLElement | null>(null);
const chartZoom = ref(1);
let sized: ResizeObserver | undefined;
onMounted(() => {
  if (root.value === null || typeof ResizeObserver === 'undefined') { return; }
  sized = new ResizeObserver(([entry]) => {
    const width = entry?.contentRect.width ?? 0;
    if (width > 0) { chartZoom.value = Math.min(1, Math.round((width / CHART_BASIS) * 100) / 100); }
  });
  sized.observe(root.value);
});
onBeforeUnmount(() => { sized?.disconnect(); });

/** A slide's colours and fonts as CSS variables (the document preview inside reads the app's own variables). */
function faceStyle(view: SlideView): Record<string, string> {
  const look = view.look;
  return {
    aspectRatio: ratio.value,
    background: cssFill(view.fill ?? look.fill),
    color: look.text,
    fontFamily: look.font.css,
    '--deck-heading': look.heading.css,
    '--deck-title': titleOn(look, view.color),
    '--deck-accent': look.accent,
    '--deck-on-accent': look.onAccent,
    '--deck-code': look.code,
    '--deck-stripe': look.stripe,
    '--deck-scale': String(look.scale),
    '--deck-basis': String(basis.value),
    '--deck-room': String(pictureRoom(look.scale, view.title !== '')),
    // the app's other colours (a chart's, a button's) follow the slide's light or dark, not the page's
    colorScheme: look.dark ? 'dark' : 'light',
    '--surface': look.base,
    '--text': look.text,
    '--text-dim': look.dim,
    '--text-faint': look.dim,
    '--border': look.rule,
    '--border-strong': look.accent,
    '--surface-2': look.code,
    '--surface-3': look.code,
    '--accent': look.accent,
  };
}

/** Where a split slide's content sits: beside its picture. */
function contentStyle(view: SlideView): Record<string, string> {
  if (view.split === undefined) { return {}; }
  return { [view.split.side === 'left' ? 'marginLeft' : 'marginRight']: `${String(Math.round(view.split.share * 100))}%` };
}

/** Where a split slide's picture sits: its side, its share of the width. */
function splitStyle(view: SlideView): Record<string, string> {
  if (view.split === undefined) { return {}; }
  return { [view.split.side ?? 'right']: '0', width: `${String(Math.round(view.split.share * 100))}%` };
}

/** A sized picture's width or height, in the slide's own pixels. */
function pictureStyle(block: Extract<ViewBlock, { kind: 'picture' }>): Record<string, string> {
  const px = (value: number) => `calc(${String(value)} / var(--deck-basis) * 100cqw)`;
  if (block.width !== undefined) { return { width: px(block.width) }; }
  if (block.height !== undefined) { return { height: px(block.height) }; }
  return { width: '100%' };
}

/** The number of columns a layout has. */
function columnsOf(layout: string): number {
  return layout === 'three-column' ? 3 : layout === 'two-column' || layout === 'comparison' ? 2 : 1;
}

/** Whether the brand (footer, number, logo) shows on a slide. */
function branded(layout: string): boolean {
  return !(deck.value.brand.skipTitle && (layout === 'title' || layout === 'title-image'));
}
</script>

<template>
  <div ref="root" class="deck" :style="{ '--deck-chart-zoom': String(chartZoom) }" :class="`theme-${deck.theme}`" data-testid="deck-slides">
    <figure v-for="(slide, index) in slides" :key="`${slide.id}:${String(index)}`" class="slide" :data-slide="slide.id">
      <div class="face" :class="[`layout-${slide.layout}`, `align-${slide.view.align}`]" :style="faceStyle(slide.view)">
        <div v-if="slide.view.backdrop" class="picture backdrop" :class="`fit-${slide.view.backdrop.fit}`" data-testid="deck-backdrop">
          <slot :markdown="slide.view.backdrop.markdown" />
        </div>
        <div v-if="slide.view.backdrop && slide.view.dim > 0" class="dim" :style="{ opacity: String(slide.view.dim) }" />
        <div
          v-if="slide.view.split" class="picture split" :class="`fit-${slide.view.split.fit}`" data-testid="deck-split"
          :style="splitStyle(slide.view)"
        >
          <slot :markdown="slide.view.split.markdown" />
        </div>
        <div class="content" :style="contentStyle(slide.view)">
          <div v-if="slide.view.title !== ''" class="slide-title">
            <!-- the caller draws each piece's Markdown (the document preview), so diagrams and widgets draw too -->
            <slot :markdown="slide.view.title" />
          </div>
          <div class="columns" :style="{ gridTemplateColumns: `repeat(${String(columnsOf(slide.layout))}, minmax(0, 1fr))` }">
            <div v-for="(column, at) in slide.view.columns.slice(0, columnsOf(slide.layout))" :key="at" class="column">
              <template v-for="(block, n) in (at === columnsOf(slide.layout) - 1 ? slide.view.columns.slice(at).flat() : column)" :key="n">
                <div v-if="block.kind === 'box'" class="box" :style="{ background: block.fill, color: block.text }" data-testid="deck-box">
                  <template v-for="(inner, m) in block.blocks" :key="m">
                    <div v-if="inner.kind === 'callout'" class="callout" :style="{ '--c': inner.color, '--f': inner.fill }"><p class="callout-label">{{ inner.label }}</p><slot :markdown="inner.markdown" /></div>
                    <div v-else-if="inner.kind === 'table'" class="table" :class="`table-${inner.look}`"><slot :markdown="inner.markdown" /></div>
                    <div v-else-if="inner.kind === 'picture'" class="sized" :style="pictureStyle(inner)"><slot :markdown="inner.markdown" /></div>
                    <slot v-else-if="inner.kind === 'markdown'" :markdown="inner.markdown" />
                  </template>
                </div>
                <div v-else-if="block.kind === 'callout'" class="callout" :style="{ '--c': block.color, '--f': block.fill }" data-testid="deck-callout">
                  <p class="callout-label">{{ block.label }}</p>
                  <slot :markdown="block.markdown" />
                </div>
                <div v-else-if="block.kind === 'table'" class="table" :class="`table-${block.look}`" data-testid="deck-table"><slot :markdown="block.markdown" /></div>
                <div v-else-if="block.kind === 'picture'" class="sized" :style="pictureStyle(block)"><slot :markdown="block.markdown" /></div>
                <slot v-else :markdown="block.markdown" />
              </template>
            </div>
          </div>
        </div>
        <template v-if="branded(slide.layout)">
          <span v-if="deck.brand.footer" class="footer" :class="{ shifted: deck.brand.logo && deck.brand.logoAt === 'bottom-left' }">{{ deck.brand.footer }}</span>
          <span v-if="deck.brand.numbers" class="page" :class="{ shifted: deck.brand.logo && deck.brand.logoAt === 'bottom-right' }">{{ index + 1 }}</span>
          <div v-if="deck.brand.logo" class="logo" :class="`logo-${deck.brand.logoAt}`" data-testid="deck-logo"><slot :markdown="`![](${deck.brand.logo})`" /></div>
        </template>
      </div>
      <figcaption>
        <span class="number">{{ index + 1 }}</span>
        <span class="id">{{ slide.id }}</span>
        <span class="layout">{{ slide.layout }}</span>
        <span v-if="slide.notes !== ''" class="notes">{{ slide.notes }}</span>
      </figcaption>
    </figure>
    <p v-if="slides.length < deck.slides.length" class="more">{{ deck.slides.length - slides.length }} more slides</p>
  </div>
</template>

<style scoped>
.deck { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-4); width: 100%; min-width: 0; }
.slide { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-1); width: 100%; min-width: 0; margin: 0; }
/* the slide's size in its own pixels (1280 wide), scaled to the box: 1cqw is a hundredth of the slide's width */
.face {
  /* sized by its box, so it has no width of its own: at least a small slide where the box shrinks to its content */
  position: relative; width: 100%; min-width: 200px; overflow: hidden; container-type: inline-size; border: 1px solid var(--border); border-radius: var(--radius);
  box-shadow: 0 1px 3px rgb(0 0 0 / 8%);
}
.content {
  position: relative; box-sizing: border-box; height: 100%; display: flex; flex-direction: column; overflow: hidden;
  padding: calc(48 / var(--deck-basis) * 100cqw) calc(64 / var(--deck-basis) * 100cqw) calc(58 / var(--deck-basis) * 100cqw);
  font-size: calc(26 * var(--deck-scale) / var(--deck-basis) * 100cqw); line-height: 1.4;
  --text-2xl: 1.45em; --text-xl: 1.25em; --text-lg: 1.1em; --text-md: 1em; --text-sm: 0.85em; --text-xs: 0.7em;
  --space-1: 0.15em; --space-2: 0.3em; --space-3: 0.5em; --space-4: 0.7em; --space-5: 0.9em;
}
.content :deep(h1), .content :deep(h2), .content :deep(h3), .content :deep(h4) { font-family: var(--deck-heading); }
.content :deep(th) { background: var(--deck-code); white-space: normal; }
.slide-title { margin-bottom: 0.6em; color: var(--deck-title); font-family: var(--deck-heading); font-weight: 700; font-size: 1.55em; line-height: 1.2; }
.columns { flex: 1; min-height: 0; display: grid; gap: calc(36 / var(--deck-basis) * 100cqw); align-content: start; }
.column { min-width: 0; display: grid; gap: 0.5em; align-content: start; }
.align-center .content { text-align: center; }
.layout-title .content, .layout-title-image .content, .layout-section .content, .layout-quote .content, .layout-big-number .content { justify-content: center; }
.layout-title .columns, .layout-title-image .columns, .layout-section .columns, .layout-quote .columns, .layout-big-number .columns { flex: 0; color: var(--text-dim); }
.layout-title .slide-title, .layout-title-image .slide-title { font-size: 2.2em; color: var(--text); }
.layout-big-number .slide-title { font-size: 5.6em; line-height: 1; color: var(--deck-title); }
.layout-section .slide-title { font-size: 2.1em; color: var(--text); border-left: 0.3em solid var(--deck-accent); padding-left: 0.45em; }
.layout-section .columns { padding-left: 0.75em; }
.layout-quote .columns { font-size: 1.35em; font-style: italic; text-align: center; }
.layout-image .columns { flex: 1; align-content: center; justify-items: center; }
.layout-comparison .column { padding: 0.6em; border-radius: 0.45em; background: var(--deck-code); }
.layout-comparison .column > :deep(:first-child :is(h1, h2, h3, h4):first-child) { margin: 0 0 0.4em; padding: 0.25em 0.5em; border-radius: 0.3em; background: var(--deck-accent); color: var(--deck-on-accent); font-size: 1em; }
.layout-agenda .column :deep(ul), .layout-agenda .column :deep(ol) { list-style: none; counter-reset: agenda; padding: 0; }
.layout-agenda .column :deep(li) { counter-increment: agenda; display: flex; align-items: center; gap: 0.55em; margin: 0 0 0.5em; }
.layout-agenda .column :deep(li)::before { content: counter(agenda); flex: none; display: grid; place-items: center; width: 1.5em; height: 1.5em; border-radius: 50%; background: var(--deck-accent); color: var(--deck-on-accent); font-size: 0.8em; font-weight: 700; }
/* as tall as the exported slide lets a picture be, however small the slide is drawn */
.slide .face .content :deep(img) { max-height: calc(380 / var(--deck-basis) * 100cqw); }
.picture { position: absolute; top: 0; bottom: 0; overflow: hidden; }
.backdrop { left: 0; right: 0; }
/* a placed picture (or the logo) is only its picture: it fills its box, with no frame and no actions button */
/* (above the app picture's own sizing, which keeps a picture in a message under 420px) */
.slide .face .picture :deep(img), .slide .face .logo :deep(img) { position: absolute; inset: 0; display: block; width: 100%; height: 100%; max-width: none; max-height: none; border-radius: 0; object-fit: cover; }
.slide .face .picture.fit-contain :deep(img), .slide .face .logo :deep(img) { object-fit: contain; }
.picture :deep(*:not(img)), .logo :deep(*:not(img)) { position: static; }
.picture :deep(.corner), .logo :deep(.corner) { display: none; }
.content :deep(.widget) { zoom: var(--deck-chart-zoom); }
.dim { position: absolute; inset: 0; background: #000; }
.box { padding: 0.6em 0.8em; border-radius: 0.45em; display: grid; gap: 0.4em; }
.callout { padding: 0.4em 0.65em; border-left: 0.2em solid var(--c); border-radius: 0.25em; background: var(--f); text-align: left; }
.callout-label { margin: 0 0 0.15em; color: var(--c); font-weight: 700; font-size: 0.8em; }
.table :deep(.md-table) { border: 0; border-radius: 0; }
.table-striped :deep(td), .table-striped :deep(th) { border-bottom: 0; }
.table-striped :deep(tr:nth-child(even) td) { background: var(--deck-stripe); }
.table-minimal :deep(th) { background: none; border-bottom: 2px solid currentColor; }
.table-grid :deep(td), .table-grid :deep(th) { border: 1px solid var(--border); }
.table-accent-header :deep(th) { background: var(--deck-accent); color: var(--deck-on-accent); }
.slide .face .sized :deep(img) { width: 100%; height: auto; max-height: calc(var(--deck-room) / var(--deck-basis) * 100cqw); object-fit: contain; }
.footer, .page { position: absolute; bottom: 1.3cqw; color: var(--text-dim); font-size: calc(16 * var(--deck-scale) / var(--deck-basis) * 100cqw); }
.footer { left: 5cqw; }
.footer.shifted { left: 16cqw; }
.page { right: 5cqw; }
.page.shifted { right: 16cqw; }
.logo { position: absolute; width: 10cqw; height: 2.8cqw; overflow: hidden; }
.logo-top-right :deep(img), .logo-bottom-right :deep(img) { object-position: right center; }
.logo-top-left :deep(img), .logo-bottom-left :deep(img) { object-position: left center; }
.logo-top-right { top: 1.3cqw; right: 5cqw; } .logo-top-left { top: 1.3cqw; left: 5cqw; }
.logo-bottom-right { bottom: 1.1cqw; right: 5cqw; } .logo-bottom-left { bottom: 1.1cqw; left: 5cqw; }
figcaption { display: flex; flex-wrap: wrap; align-items: baseline; gap: var(--space-2); color: var(--text-faint); font-size: var(--text-xs); }
.number { font-weight: var(--weight-medium); color: var(--text-dim); }
.notes { flex-basis: 100%; color: var(--text-dim); white-space: pre-wrap; }
.more { margin: 0; color: var(--text-faint); font-size: var(--text-sm); }
</style>
