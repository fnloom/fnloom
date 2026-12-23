<script setup lang="ts">
/**
 * The files being imported on the Artifacts page, a card each: how far its upload is, that it is being read, then the
 * artifact it became with what the import kept, changed and left out (`ImportReport`) and what may be done next
 * (`ImportNext`), or why it was refused. One that became a template says which slots were found in it.
 */
import type { RunId } from '@fnloom/core';
import type { SharedComponents } from '@fnloom/sdk';
import ImportNext from './ImportNext.vue';
import ImportReport from './ImportReport.vue';
import { canTidy, type ImportJob } from './importing.ts';
import { kindLabel } from './library.ts';

defineProps<{ jobs: readonly ImportJob[]; components: Pick<SharedComponents, 'Badge' | 'Button' | 'Icon'> }>();
const emit = defineEmits<{ open: [id: string]; remove: [id: number]; look: [run: RunId]; tidy: [artifact: { readonly id: string; readonly title: string }] }>();

/** The slots a template has, in a line: the ones inside a list or group go with it. */
function slotLine(slots: readonly string[]): string {
  const names = slots.filter((path) => !/[.[]/.test(path));
  if (names.length === 0) { return 'No slots found. Write {{name}} in its text where a value goes, or let the agent write it.'; }
  return `${String(names.length)} ${names.length === 1 ? 'slot' : 'slots'} to fill: ${names.slice(0, 8).join(', ')}${names.length > 8 ? ` and ${String(names.length - 8)} more` : ''}. Check their types in Template settings.`;
}

/** What a card says of a file on its way. */
function progressWords(job: ImportJob): string {
  switch (job.state) {
    case 'waiting': return 'Waiting for the one before it';
    case 'uploading': return `Uploading, ${String(Math.round(job.progress * 100))}%`;
    case 'reading': return 'Reading the file';
    case 'done': case 'failed': return '';
  }
}
</script>

<template>
  <ul class="cards" aria-label="Imports" aria-live="polite" data-testid="import-cards">
    <li v-for="job in jobs" :key="job.id" class="card" :class="job.state" :data-state="job.state" data-testid="import-card">
      <header>
        <component :is="components.Icon" :name="job.state === 'failed' ? 'warning' : job.state === 'done' ? 'check' : 'upload'" :size="16" class="lead" />
        <div class="words">
          <p class="name">{{ job.artifact?.title ?? job.name }}</p>
          <p v-if="job.state === 'done'" class="from">
            <component :is="components.Badge" v-if="job.artifact" tone="neutral">{{ kindLabel(job.artifact.kind) }}</component>
            <component :is="components.Badge" v-if="job.keeps" tone="neutral">{{ job.keeps === 'look' ? 'Look only' : 'Template' }}</component>
            <span>from {{ job.name }}</span>
          </p>
          <p v-else-if="job.state === 'failed'" class="problem" role="alert">{{ job.problem }}</p>
          <template v-else>
            <p class="from">{{ progressWords(job) }}</p>
            <div class="bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" :aria-label="`Importing ${job.name}`" :aria-valuenow="job.state === 'uploading' ? Math.round(job.progress * 100) : undefined">
              <span :class="{ reading: job.state === 'reading' }" :style="{ width: job.state === 'reading' ? '100%' : `${job.progress * 100}%` }" />
            </div>
          </template>
        </div>
        <div class="buttons">
          <component :is="components.Button" v-if="job.artifact" size="sm" variant="secondary" data-testid="import-open" @click="emit('open', job.artifact.id)">Open</component>
          <component
            :is="components.Button" v-if="job.state !== 'reading'" size="sm" variant="ghost" icon="x" :aria-label="`${job.state === 'done' || job.state === 'failed' ? 'Dismiss' : 'Stop importing'} ${job.name}`"
            data-testid="import-remove" @click="emit('remove', job.id)"
          />
        </div>
      </header>
      <p v-if="job.keeps === 'both' && job.slots" class="slots report" data-testid="import-slots">{{ slotLine(job.slots) }}</p>
      <ImportReport v-if="job.report" :report="job.report" class="report" />
      <ImportNext
        v-if="job.artifact && job.keeps !== 'look' && (job.waiting || canTidy(job.artifact.kind, job.name, job.report))" :waiting="job.waiting" :components="components" class="report"
        @look="job.waiting && emit('look', job.waiting.run)" @tidy="emit('tidy', job.artifact)"
      />
    </li>
  </ul>
</template>

<style scoped>
.cards { display: grid; gap: var(--space-2); margin: 0 0 var(--space-4); padding: 0; list-style: none; }
.card { display: grid; gap: var(--space-2); min-width: 0; padding: var(--space-3) var(--space-4); border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); }
header { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; align-items: start; gap: var(--space-3); }
.lead { margin-top: 2px; color: var(--text-faint); }
.done .lead { color: var(--ok, var(--text-faint)); }
.failed .lead { color: var(--danger); }
.words { display: grid; gap: var(--space-1); min-width: 0; }
p { margin: 0; }
.name { font-weight: var(--weight-medium); overflow-wrap: anywhere; }
.from { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); min-width: 0; color: var(--text-dim); font-size: var(--text-sm); overflow-wrap: anywhere; }
.from > span { min-width: 0; }
.slots { color: var(--text-dim); font-size: var(--text-sm); overflow-wrap: anywhere; }
.problem { color: var(--danger); font-size: var(--text-sm); overflow-wrap: anywhere; }
.bar { height: 4px; border-radius: 2px; background: var(--border); overflow: hidden; }
.bar > span { display: block; height: 100%; background: var(--accent); transition: width 0.2s ease; }
.bar > .reading { animation: reading 1.4s ease-in-out infinite alternate; }
@keyframes reading { from { opacity: 0.35; } to { opacity: 1; } }
@media (prefers-reduced-motion: reduce) { .bar > .reading { animation: none; } }
.buttons { display: flex; align-items: center; gap: var(--space-1); }
.report { padding-left: calc(16px + var(--space-3)); }
@media (max-width: 760px) {
  .card { padding: var(--space-3); }
  .report { padding-left: 0; }
}
</style>
