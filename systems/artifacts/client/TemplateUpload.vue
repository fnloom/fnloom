<script setup lang="ts">
/**
 * What a template keeps of a file, asked before it is uploaded from the Templates tab: only its look, or the whole of
 * it with its slots. Files dropped on the page wait here for the answer; without any, the answer opens the file picker.
 */
import type { SharedComponents } from '@fnloom/sdk';
import { useTemplateRef } from 'vue';
import { TEMPLATE_EXTENSIONS, type TemplateKeeps } from './importing.ts';

const props = defineProps<{ files: readonly File[]; components: Pick<SharedComponents, 'Button' | 'Icon'> }>();
const emit = defineEmits<{ take: [files: readonly File[], keeps: TemplateKeeps]; cancel: [] }>();
const CHOICES = [
  { keeps: 'look', icon: 'palette', title: 'Only its look', body: 'Its fonts, colours, page, logo, header and footer, for documents you write yourself. None of its words.' },
  { keeps: 'both', icon: 'file', title: 'The whole file', body: 'Its text too. Word merge fields and {{name}} written in it become slots to fill in.' },
] as const;
const pickers = useTemplateRef<HTMLInputElement[]>('pickers');

function choose(at: number, keeps: TemplateKeeps): void {
  if (props.files.length > 0) { emit('take', props.files, keeps); return; }
  pickers.value?.[at]?.click();
}
function picked(event: Event, keeps: TemplateKeeps): void {
  if (!(event.target instanceof HTMLInputElement)) { return; }
  const files = [...event.target.files ?? []];
  event.target.value = '';
  if (files.length > 0) { emit('take', files, keeps); }
}
</script>

<template>
  <section class="upload" aria-labelledby="template-upload-title" data-testid="template-upload">
    <header>
      <h2 id="template-upload-title">What should the template keep?</h2>
      <component :is="components.Button" size="sm" variant="ghost" icon="x" aria-label="Cancel" data-testid="template-upload-cancel" @click="emit('cancel')" />
    </header>
    <p v-if="files.length > 0" class="files">{{ files.map((file) => file.name).join(', ') }}</p>
    <div class="choices">
      <template v-for="(choice, index) in CHOICES" :key="choice.keeps">
        <button type="button" class="choice" :data-testid="`template-keeps-${choice.keeps}`" @click="choose(index, choice.keeps)">
          <component :is="components.Icon" :name="choice.icon" :size="20" class="icon" />
          <span class="words"><span class="title">{{ choice.title }}</span><span class="body">{{ choice.body }}</span></span>
        </button>
        <input ref="pickers" type="file" multiple hidden :accept="TEMPLATE_EXTENSIONS[choice.keeps].join(',')" :aria-label="choice.title" :data-testid="`template-files-${choice.keeps}`" @change="picked($event, choice.keeps)">
      </template>
    </div>
  </section>
</template>

<style scoped>
.upload { display: grid; gap: var(--space-3); margin-bottom: var(--space-4); padding: var(--space-4); border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); }
header { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); }
h2 { margin: 0; font-size: var(--text-md, 1rem); }
.files { margin: 0; color: var(--text-dim); font-size: var(--text-sm); overflow-wrap: anywhere; }
.choices { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 16rem), 1fr)); gap: var(--space-3); }
.choice {
  display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: start; gap: var(--space-3); min-width: 0; padding: var(--space-3); border: 1px solid var(--border); border-radius: var(--radius-md);
  background: var(--surface-2); color: inherit; font: inherit; text-align: left; cursor: pointer;
}
.choice:hover { border-color: var(--accent); }
.choice:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.icon { margin-top: 2px; color: var(--accent); }
.words { display: grid; gap: 2px; min-width: 0; }
.title { font-weight: var(--weight-medium); }
.body { color: var(--text-dim); font-size: var(--text-sm); line-height: 1.45; }
@media (max-width: 760px) { .upload { padding: var(--space-3); } }
</style>
