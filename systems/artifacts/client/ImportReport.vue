<script setup lang="ts">
/**
 * What an import kept, changed and left out, for the person who gave the file: what was lost first (it is what they
 * must check), then what is there in another form, then what
 * this kind of file can't tell us, then what was kept, folded away. Shown on the Artifacts page's
 * import card and under an import's run in the chat.
 */
import { computed } from 'vue';
import type { ReportView } from './importing.ts';

const props = defineProps<{ report: ReportView }>();
/** The lines shown before the rest is folded away. */
const SHOWN = 5;
const groups = computed(() => [
  { name: 'dropped', title: 'Left out', lines: props.report.dropped },
  { name: 'approximated', title: 'Kept in another form', lines: props.report.approximated },
  { name: 'unsure', title: 'Check against the file', lines: props.report.unsure ?? [] },
].filter((group) => group.lines.length > 0));
</script>

<template>
  <div class="report" data-testid="import-report">
    <p v-if="groups.length === 0" class="all" data-testid="import-report-all">Everything in the file was kept.</p>
    <section v-for="group in groups" :key="group.name" :class="group.name" :data-testid="`import-${group.name}`">
      <h4>{{ group.title }}</h4>
      <ul><li v-for="(line, index) in group.lines.slice(0, SHOWN)" :key="index">{{ line }}</li></ul>
      <details v-if="group.lines.length > SHOWN">
        <summary>{{ group.lines.length - SHOWN }} more</summary>
        <ul><li v-for="(line, index) in group.lines.slice(SHOWN)" :key="index">{{ line }}</li></ul>
      </details>
    </section>
    <details v-if="report.kept.length > 0" data-testid="import-kept">
      <summary>What was kept</summary>
      <ul><li v-for="(line, index) in report.kept" :key="index">{{ line }}</li></ul>
    </details>
  </div>
</template>

<style scoped>
.report { display: grid; gap: var(--space-2); min-width: 0; color: var(--text-dim); font-size: var(--text-sm); }
.all { margin: 0; }
h4 { margin: 0 0 2px; color: var(--text); font-size: var(--text-xs); font-weight: var(--weight-medium); }
.dropped h4 { color: var(--warn, var(--text)); }
ul { display: grid; gap: 2px; margin: 0; padding-left: var(--space-4); }
li { overflow-wrap: anywhere; }
summary { min-height: 1.75rem; padding: 2px 0; color: var(--text-dim); font-size: var(--text-xs); line-height: 1.5rem; cursor: pointer; }
summary:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
@media (pointer: coarse) { summary { min-height: 2.75rem; line-height: 2.5rem; } }
</style>
