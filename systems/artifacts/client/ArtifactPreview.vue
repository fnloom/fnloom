<script setup lang="ts">
/**
 * An artifact drawn live from its source: a document as its exports look, written by the hub in a frame that runs
 * nothing (`DocumentView`, where the page or card provides a reader), and until that is there, or without a reader, its
 * Markdown with the app's Markdown component (which draws its Mermaid fences and maths); each widget fence drawn live by
 * the widgets system when `widget` is given (the page), else named; a diagram as one Mermaid fence; a sheet as a grid (editable when `setCell` is given, with its rules drawn
 * when `looks` is given); a deck as its
 * slides, each slide's Markdown drawn as a document; a page in its sandboxed frame (it runs, with no network and no
 * way to reach the app). A fence that can't be read says why where it stands.
 */
import { APP_COMPONENTS } from '@fnloom/sdk';
import { computed, inject } from 'vue';
import type { ArtifactKind, CellInput } from '../shared/index.ts';
import DeckSlides from './DeckSlides.vue';
import { DOCUMENT_READER } from './document-frame.ts';
import DocumentView from './DocumentView.vue';
import { previewPieces, type WidgetDraw } from './library.ts';
import PageFrame from './PageFrame.vue';
import SheetGrid, { type RuleCellLook } from './SheetGrid.vue';
import WidgetEmbedView from './WidgetEmbedView.vue';

const props = defineProps<{
  kind: ArtifactKind;
  source: string;
  /** The artifact's id (a sheet's charts read it). */
  id?: string | undefined;
  /** Runs a widget live; absent (the chat card), widgets are named only. */
  widget?: WidgetDraw | undefined;
  /** A sheet's cells' looks under its rules, from the hub; absent, rules are not drawn. */
  looks?: ((sheet: string) => Promise<RuleCellLook[] | { problem: string }>) | undefined;
  /** Keeps one cell of a sheet; absent, the grid is read-only. */
  setCell?: ((sheet: string, cell: string, input: CellInput | null) => Promise<string | undefined>) | undefined;
  /** Small (the chat card): fewer rows and slides, a short frame. */
  compact?: boolean | undefined;
  /** Only the app's own Markdown, whatever is provided: a slide's text. */
  plain?: boolean | undefined;
}>();

const parts = inject(APP_COMPONENTS, undefined);
const reader = inject(DOCUMENT_READER, undefined);
const read = computed(() => (props.kind === 'document' && !props.plain ? reader : undefined));
/** A widget in the text shown until the page is there isn't run: it is run in the page a moment later. */
const waiting: WidgetDraw = () => new Promise(() => undefined);
const pieces = computed(() => (props.kind === 'document' || props.kind === 'diagram' ? previewPieces(props.kind, props.source) : []));
</script>

<template>
  <div class="preview" data-testid="artifact-preview">
    <SheetGrid v-if="kind === 'sheet'" :id="id" :source="source" :set="setCell" :widget="widget" :looks="looks" :rows="compact ? 12 : undefined" />
    <DeckSlides v-else-if="kind === 'deck'" :source="source" :limit="compact ? 2 : undefined">
      <template #default="{ markdown }">
        <ArtifactPreview kind="document" plain :source="markdown" :widget="widget" />
      </template>
    </DeckSlides>
    <PageFrame v-else-if="kind === 'page'" :html="source" :compact="compact === true" />
    <DocumentView v-else-if="read" v-slot="{ failed }" :source="source" :read="read" :widget="widget">
      <div class="preview">
        <template v-for="(piece, index) in pieces" :key="piece.kind === 'widget' ? `${piece.key}:${String(failed)}` : index">
          <component :is="parts.Markdown" v-if="piece.kind === 'markdown' && parts" :source="piece.text" />
          <pre v-else-if="piece.kind === 'markdown'" class="plain">{{ piece.text }}</pre>
          <WidgetEmbedView v-else-if="piece.kind === 'widget'" :embed="piece.embed" :draw="failed || widget === undefined ? widget : waiting" />
          <p v-else class="problem">{{ piece.text }}</p>
        </template>
      </div>
    </DocumentView>
    <template v-for="(piece, index) in pieces" v-else :key="piece.kind === 'widget' ? piece.key : index">
      <component :is="parts.Markdown" v-if="piece.kind === 'markdown' && parts" :source="piece.text" />
      <pre v-else-if="piece.kind === 'markdown'" class="plain">{{ piece.text }}</pre>
      <WidgetEmbedView v-else-if="piece.kind === 'widget'" :embed="piece.embed" :draw="widget" />
      <p v-else class="problem" data-testid="artifact-preview-problem">{{ piece.text }}</p>
    </template>
  </div>
</template>

<style scoped>
.preview { display: grid; gap: var(--space-2); min-width: 0; }
.plain { margin: 0; white-space: pre-wrap; font: inherit; }
.problem { margin: 0; padding: var(--space-2) var(--space-3); border: 1px dashed var(--border); border-radius: var(--radius-md); color: var(--danger); font-size: var(--text-sm); }
</style>
