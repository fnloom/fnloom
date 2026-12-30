<script setup lang="ts">
/**
 * Markdown, rendered safely (no HTML from the source reaches the page) and styled for reading: comfortable spacing,
 * code and tables that scroll inside themselves, long words that wrap. Images open large in a viewer. Handles text
 * that is still streaming in. Images from outside the hub wait for a click while the admin's setting says to ask
 * (`images.ts`); a picture that is a hub resource (`hub://resources/…`) is drawn from the hub.
 *
 * Text that grows (an answer streaming in) is parsed again only from its last unsettled block (`MarkdownParser`), and
 * each block draws as a component of its own (`MarkdownBlock`), so a token redraws the last block, not the document.
 */
import { RESOURCE_LINK } from '@fnloom/sdk';
import { computed, h, inject, reactive, type FunctionalComponent, type VNode } from 'vue';
import { DEFAULT_OUTSIDE_IMAGES, OUTSIDE_IMAGES, outsideHost } from './images.ts';
import { MarkdownParser } from './parse.ts';
import MarkdownBlock from './MarkdownBlock.vue';
import type { RenderHooks } from './render.ts';

const props = withDefaults(defineProps<{
  source: string;
  /** Handle links inside the app (`/…`), such as with the router. */
  navigate?: ((href: string) => void) | undefined;
  /** Draw a cite's marker in an answer, by its index among the message's cites (a chat's `[n]` chip). */
  cite?: ((index: number) => VNode | undefined) | undefined;
}>(), { navigate: undefined, cite: undefined });

const emit = defineEmits<{ copied: [ok: boolean] }>();
const parser = new MarkdownParser();
const blocks = computed(() => parser.parse(props.source));
const outsideImages = inject(OUTSIDE_IMAGES, DEFAULT_OUTSIDE_IMAGES);
/** Outside images clicked to load here. */
const released = reactive(new Set<string>());
/** Another host's picture (a hub resource's address is the hub's). */
const outside = (src: string): boolean => !RESOURCE_LINK.test(src) && outsideHost(src, window.location.origin) !== undefined;
const held = (src: string): string | undefined => (outsideImages() === 'always' || released.has(src) || !outside(src) ? undefined : outsideHost(src, window.location.origin));
/** The same object until a hook given changes, so settled blocks aren't drawn again. */
const hooks = computed((): RenderHooks => ({
  navigate: props.navigate, copied: (ok) => { emit('copied', ok); }, outside,
  held, release: (src) => { released.add(src); }, cite: props.cite,
}));
/** Each block as a component of its own, keyed by its place. */
const Blocks: FunctionalComponent = () => blocks.value.map((node, index) => h(MarkdownBlock, { key: index, node, hooks: hooks.value }));
</script>

<template>
  <div class="ui-markdown">
    <Blocks />
  </div>
</template>

<style scoped>
.ui-markdown { min-width: 0; overflow-wrap: anywhere; line-height: var(--leading); }
.ui-markdown > :deep(:first-child) { margin-top: 0; }
.ui-markdown > :deep(:last-child) { margin-bottom: 0; }
.ui-markdown :deep(p), .ui-markdown :deep(ul), .ui-markdown :deep(ol), .ui-markdown :deep(blockquote), .ui-markdown :deep(.md-block), .ui-markdown :deep(.md-table) { margin: 0 0 var(--space-3); }
.ui-markdown :deep(h1), .ui-markdown :deep(h2), .ui-markdown :deep(h3), .ui-markdown :deep(h4), .ui-markdown :deep(h5), .ui-markdown :deep(h6) { margin: var(--space-5) 0 var(--space-2); font-weight: var(--weight-strong); }
.ui-markdown :deep(h1) { font-size: var(--text-2xl); }
.ui-markdown :deep(h2) { font-size: var(--text-xl); }
.ui-markdown :deep(h3) { font-size: var(--text-lg); }
.ui-markdown :deep(h4), .ui-markdown :deep(h5), .ui-markdown :deep(h6) { font-size: var(--text-md); }
.ui-markdown :deep(ul), .ui-markdown :deep(ol) { padding-left: 1.5em; }
.ui-markdown :deep(li) { margin: 2px 0; }
.ui-markdown :deep(li > p) { margin: 0; }
.ui-markdown :deep(li > ul), .ui-markdown :deep(li > ol) { margin: 2px 0 0; }
.ui-markdown :deep(.md-tasks) { list-style: none; padding-left: 0.25em; }
.ui-markdown :deep(.md-task) { display: flex; align-items: baseline; gap: var(--space-2); }
.ui-markdown :deep(.md-task input) { accent-color: var(--accent); margin: 0; transform: translateY(1px); }
.ui-markdown :deep(blockquote) { padding: 2px 0 2px var(--space-4); border-left: 3px solid var(--border-strong); color: var(--text-dim); }
.ui-markdown :deep(hr) { margin: var(--space-5) 0; border: 0; border-top: 1px solid var(--border); }
.ui-markdown :deep(.md-code) { padding: 1px 5px; border-radius: 5px; background: var(--surface-3); font: 0.88em var(--mono); }
.ui-markdown :deep(a) { text-decoration: underline; text-decoration-color: color-mix(in oklab, var(--accent) 40%, transparent); text-underline-offset: 2px; }
.ui-markdown :deep(a:hover) { text-decoration-color: var(--accent); }
.ui-markdown :deep(.md-image) { display: block; width: fit-content; max-width: 100%; }
.ui-markdown :deep(.md-image-held) { display: inline-grid; gap: 2px; max-width: 100%; padding: var(--space-2) var(--space-3); border: 1px dashed var(--border-strong); border-radius: var(--radius); background: var(--surface-2); color: var(--text); font: inherit; font-size: var(--text-sm); text-align: left; cursor: pointer; }
.ui-markdown :deep(.md-image-held:hover) { border-color: var(--accent); }
.ui-markdown :deep(.md-image-held:focus-visible) { outline: none; box-shadow: var(--ring); }
.ui-markdown :deep(.md-image-held-alt) { color: var(--text-dim); font-size: var(--text-xs); overflow-wrap: anywhere; }
.ui-markdown :deep(.md-resource) { text-decoration: none; }
.ui-markdown :deep(.md-resource .md-code) { color: var(--accent); }
.ui-markdown :deep(.md-table) { max-width: 100%; overflow-x: auto; border: 1px solid var(--border); border-radius: var(--radius); }
.ui-markdown :deep(table) { width: 100%; border-collapse: collapse; font-size: var(--text-sm); overflow-wrap: normal; }
.ui-markdown :deep(th), .ui-markdown :deep(td) { padding: var(--space-2) var(--space-3); border-bottom: 1px solid var(--border); text-align: left; vertical-align: top; }
.ui-markdown :deep(th) { background: var(--surface-2); font-weight: var(--weight-medium); white-space: nowrap; }
.ui-markdown :deep(tr:last-child td) { border-bottom: 0; }
.ui-markdown :deep(.md-math) { font-size: 1.05em; }
.ui-markdown :deep(.md-math-wrap) { max-width: 100%; overflow-x: auto; padding: var(--space-2) 0; }
.ui-markdown :deep(.md-math-wrap:focus-visible) { outline: none; box-shadow: var(--ring); border-radius: var(--radius); }
.ui-markdown :deep(.md-math-block) { font-size: 1.15em; }
.ui-markdown :deep(.md-math-unknown) { color: var(--danger); }
</style>
