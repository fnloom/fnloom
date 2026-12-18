<script setup lang="ts">
/**
 * An artifact drawn live from its source: a document's Markdown with the app's Markdown component (which draws its
 * Mermaid fences and maths), each widget fence drawn live by the widgets system when `widget` is given (the page),
 * else named; a diagram as one Mermaid fence; a sheet as a grid (editable when `setCell` is given, with its rules drawn
 * when `looks` is given); a deck as its
 * slides, each slide's Markdown drawn as a document; a page in its sandboxed frame (it runs, with no network and no
 * way to reach the app). A fence that can't be read says why where it stands.
 */
import { APP_COMPONENTS } from '@fnloom/sdk';
import { computed, inject } from 'vue';
import type { ArtifactKind, CellInput, WidgetEmbed } from '../shared/index.ts';
import DeckSlides from './DeckSlides.vue';
import { previewPieces } from './library.ts';
import PageFrame from './PageFrame.vue';
import SheetGrid, { type RuleCellLook } from './SheetGrid.vue';
import WidgetEmbedView from './WidgetEmbedView.vue';
import type { Json } from '@fnloom/core';

const props = defineProps<{
  kind: ArtifactKind;
  source: string;
  /** The artifact's id (a sheet's charts read it). */
  id?: string | undefined;
  /** Runs a widget live; absent (the chat card), widgets are named only. */
  widget?: ((embed: WidgetEmbed) => Promise<{ result: Json; title: string } | { problem: string }>) | undefined;
  /** A sheet's cells' looks under its rules, from the hub; absent, rules are not drawn. */
  looks?: ((sheet: string) => Promise<RuleCellLook[] | { problem: string }>) | undefined;
  /** Keeps one cell of a sheet; absent, the grid is read-only. */
  setCell?: ((sheet: string, cell: string, input: CellInput | null) => Promise<string | undefined>) | undefined;
  /** Small (the chat card): fewer rows and slides, a short frame. */
  compact?: boolean | undefined;
}>();

const parts = inject(APP_COMPONENTS, undefined);
const pieces = computed(() => (props.kind === 'document' || props.kind === 'diagram' ? previewPieces(props.kind, props.source) : []));
</script>

<template>
  <div class="preview" data-testid="artifact-preview">
    <SheetGrid v-if="kind === 'sheet'" :id="id" :source="source" :set="setCell" :widget="widget" :looks="looks" :rows="compact ? 12 : undefined" />
    <DeckSlides v-else-if="kind === 'deck'" :source="source" :limit="compact ? 2 : undefined">
      <template #default="{ markdown }">
        <ArtifactPreview kind="document" :source="markdown" :widget="widget" />
      </template>
    </DeckSlides>
    <PageFrame v-else-if="kind === 'page'" :html="source" :compact="compact === true" />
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
