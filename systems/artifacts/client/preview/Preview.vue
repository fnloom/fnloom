<script setup lang="ts">
/**
 * Deck slides as the app draws them, for the screenshot check (`npm run preview:shots -w @fnloom/system-artifacts`):
 * the styling tour (`?only=tour`, `?only=tour-fonts` with custom colours, fonts and scale) and every theme
 * (`?only=themes`). Each slide's Markdown is drawn with the app's own Markdown component.
 */
import { APP_COMPONENTS, type SharedComponents } from '@fnloom/sdk';
import { provide } from 'vue';
import UiMarkdown from '../../../../packages/web/src/ui/markdown/UiMarkdown.vue';
import ArtifactPreview from '../ArtifactPreview.vue';
import { THEME_DECKS, tour } from './sample.ts';

// the preview draws Markdown only: the other shared components are never reached
// eslint-disable-next-line @typescript-eslint/consistent-type-assertions
provide(APP_COMPONENTS, { Markdown: UiMarkdown } as unknown as SharedComponents);

const only = new URLSearchParams(location.search).get('only');
const custom = tour('forest', 'accent: "#b45309"\nfont: rounded\nheadingFont: condensed\nscale: large\n');
</script>

<template>
  <main class="preview">
    <section v-if="only === null || only === 'tour'" class="group" aria-label="Tour" data-section="tour">
      <h2>Styling tour</h2>
      <ArtifactPreview kind="deck" :source="tour('light')" />
    </section>
    <section v-if="only === null || only === 'tour-fonts'" class="group" aria-label="Tour with custom look" data-section="tour-fonts">
      <h2>Custom accent, rounded body, condensed headings, large</h2>
      <ArtifactPreview kind="deck" :source="custom" />
    </section>
    <section v-if="only === null || only === 'themes'" class="group themes" aria-label="Themes" data-section="themes">
      <h2>Themes</h2>
      <div v-for="deck in THEME_DECKS" :key="deck.theme" class="theme">
        <ArtifactPreview kind="deck" :source="deck.source" />
      </div>
    </section>
  </main>
</template>

<style scoped>
.preview { box-sizing: border-box; display: grid; gap: 24px; width: 100%; max-width: 1100px; margin: 0 auto; padding: 16px; }
.group { display: grid; gap: 12px; }
.themes { grid-template-columns: repeat(auto-fill, minmax(min(100%, 320px), 1fr)); }
.themes h2 { grid-column: 1 / -1; }
h2 { margin: 0; font-size: var(--text-lg); }
</style>
