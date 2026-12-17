<script setup lang="ts">
/**
 * A strip of a plan note's attachments: pictures as thumbnails (opened large in the image viewer), files as chips that
 * open the file on its system's Files page at its first line (or in the resources browser), and web pages as links.
 */
import type { NoteAttachment, SystemName } from '@fnloom/core';
import { computed } from 'vue';
import { RouterLink } from 'vue-router';
import { links } from '../../../app/routes.ts';
import { UiIcon, UiImage } from '../../../ui/index.ts';
import { attachmentView } from '../../logic/plan-notes.ts';

const props = defineProps<{ attachments: readonly NoteAttachment[] }>();
const views = computed(() => props.attachments.map(attachmentView));
</script>

<template>
  <ul v-if="views.length > 0" class="strip" data-testid="plan-attachments">
    <li v-for="(view, index) in views" :key="index" class="one" :data-kind="view.kind" data-testid="plan-attachment">
      <figure v-if="view.kind === 'image'" class="picture">
        <UiImage :src="view.src" :alt="view.title" :name="view.title" where="page" size="thumb" :actions="false" />
        <figcaption>{{ view.title }}</figcaption>
      </figure>
      <RouterLink
        v-else-if="view.kind === 'files'" class="chip" :to="links.systemPage(view.place.system as SystemName, 'files', [], view.place.query)"
        :title="`Open ${view.place.query.find} on the Files page${view.lines === undefined ? '' : `, ${view.lines}`}`" data-testid="plan-attachment-file"
      >
        <UiIcon name="file" :size="12" />{{ view.title }}<span v-if="view.lines" class="dim">{{ view.lines }}</span>
      </RouterLink>
      <RouterLink v-else-if="view.kind === 'resource'" class="chip" :to="links.resources({ uri: view.uri })" :title="view.uri" data-testid="plan-attachment-resource">
        <UiIcon name="file" :size="12" />{{ view.title }}
      </RouterLink>
      <a v-else class="chip" :href="view.href" target="_blank" rel="noopener noreferrer" :title="view.href" data-testid="plan-attachment-link">
        <UiIcon name="external" :size="12" />{{ view.title }}<span class="dim">{{ view.host }}</span>
      </a>
      <p v-if="view.caption && view.kind !== 'image'" class="caption">{{ view.caption }}</p>
    </li>
  </ul>
</template>

<style scoped>
.strip { display: flex; flex-wrap: wrap; align-items: flex-start; gap: var(--space-2); margin: 0; padding: 0; list-style: none; min-width: 0; }
.one { display: grid; gap: 2px; min-width: 0; max-width: 100%; }
.picture { display: grid; gap: 2px; margin: 0; max-width: 140px; }
.picture figcaption, .caption { margin: 0; color: var(--text-dim); font-size: var(--text-xs); overflow-wrap: anywhere; }
.chip {
  display: inline-flex; align-items: center; gap: 4px; max-width: 100%; min-height: 28px; padding: 2px var(--space-2); border: 1px solid var(--border);
  border-radius: var(--radius-full); color: var(--text); font-size: var(--text-xs); text-decoration: none; overflow-wrap: anywhere;
}
.chip:hover { border-color: var(--accent); color: var(--accent); }
.chip:focus-visible { outline: none; box-shadow: var(--ring); }
.dim { color: var(--text-faint); }
</style>
