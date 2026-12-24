<script setup lang="ts">
/**
 * A template's picture in the gallery: its source filled with its sample values and drawn small. Text kinds are drawn
 * here by the page's own preview; a sheet, whose rows and sums the hub works out, is the picture the hub draws. It is
 * only looked at: nothing in it can be clicked, reached by the keyboard or read twice by a screen reader.
 */
import type { ResourceUri } from '@fnloom/core';
import { APP_COMPONENTS } from '@fnloom/sdk';
import { computed, inject, ref, watch } from 'vue';
import ArtifactPreview from './ArtifactPreview.vue';
import type { Opened } from './library.ts';
import { sampleSource } from './templates.ts';

const props = defineProps<{
  template: Opened;
  /** Draws a sheet's picture. */
  draw: (id: string) => Promise<ResourceUri>;
}>();
const parts = inject(APP_COMPONENTS, undefined);
const source = computed(() => sampleSource(props.template.value, props.template.value.source));
const picture = ref<ResourceUri | undefined>(undefined);
const failed = ref(false);
watch(() => `${props.template.id}:${String(props.template.version)}`, async () => {
  if (props.template.value.kind !== 'sheet') { return; }
  try {
    picture.value = await props.draw(props.template.id);
    failed.value = false;
  } catch {
    failed.value = true;
  }
}, { immediate: true });
</script>

<template>
  <div class="glimpse" :class="template.value.kind" aria-hidden="true" inert data-testid="template-thumb">
    <template v-if="template.value.kind === 'sheet'">
      <component :is="parts.Image" v-if="parts && picture !== undefined" :src="picture" :uri="picture" where="artifact" size="full" mime="image/png" :name="`${template.value.title}.png`" alt="" :actions="false" />
      <span v-else-if="failed" class="none">No picture</span>
    </template>
    <div v-else class="paper"><ArtifactPreview :kind="template.value.kind" :source="source" compact /></div>
  </div>
</template>

<style scoped>
/* not named thumb: the app picture sizes itself by that name, and would be a small square in here */
.glimpse { position: relative; height: var(--glimpse, 11rem); overflow: hidden; background: var(--surface-2); pointer-events: none; }
/* drawn wide and made small, so text wraps as it does on a page */
.paper { width: 250%; transform: scale(0.4); transform-origin: 0 0; }
.document .paper { width: 210%; min-height: 26rem; margin: var(--space-3) 0 0 8%; padding: 2.5rem; background: var(--surface); box-shadow: 0 1px 8px rgb(0 0 0 / 14%); }
.diagram .paper { padding: 2rem; }
/* a page fills its card, without its frame's own controls */
.page :deep(.tools) { display: none; }
.page :deep(.frame) { height: 28rem; border: 0; border-radius: 0; }
/* all of a sheet's picture, no larger than it is */
.sheet :deep(img) { max-height: var(--glimpse, 11rem); width: auto; margin: 0 auto; border-radius: 0; }
.sheet :deep(.frame) { border-radius: 0; }
.none { display: grid; height: 100%; place-items: center; color: var(--text-faint); font-size: var(--text-xs); }
</style>
