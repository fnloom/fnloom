<script setup lang="ts">
/**
 * What a plan question's people-only notes add under it: the recommendation (which options and why; it never picks),
 * why the question matters and what follows from it, its pictures, files and links, before/after comparisons with a
 * slider, and each option's pros, cons and repercussions (each option opened on its own).
 */
import type { PlanQuestion, QuestionNotes } from '@fnloom/core';
import { computed } from 'vue';
import { UiIcon, UiImageCompare } from '../../../ui/index.ts';
import { optionNotes, recommendedLabels } from '../../logic/plan-notes.ts';
import PlanAttachments from './PlanAttachments.vue';

const props = defineProps<{ question: Pick<PlanQuestion, 'options'>; notes: QuestionNotes }>();

const recommended = computed(() => recommendedLabels(props.question, props.notes));
const options = computed(() => props.question.options.flatMap((option) => {
  const found = optionNotes(props.notes, option.id);
  return found === undefined ? [] : [{ option, notes: found }];
}));
</script>

<template>
  <div class="notes" data-testid="plan-question-notes">
    <section v-if="notes.recommendation" class="recommend" data-testid="plan-recommendation">
      <p class="lead">
        <UiIcon name="sparkles" :size="14" />
        <strong>{{ recommended.length === 0 ? 'No option stands out yet' : `Recommended: ${recommended.join(', ')}` }}</strong>
      </p>
      <ul class="reasons"><li v-for="(reason, index) in notes.recommendation.reasons" :key="index">{{ reason }}</li></ul>
      <p class="dim">A suggestion only: you decide.</p>
    </section>
    <p v-if="notes.why" class="why" data-testid="plan-why"><span class="tag">Why it matters</span> {{ notes.why }}</p>
    <div v-if="notes.repercussions.length > 0" class="block" data-testid="plan-repercussions">
      <span class="tag">What follows</span>
      <ul class="list"><li v-for="(one, index) in notes.repercussions" :key="index">{{ one }}</li></ul>
    </div>
    <PlanAttachments :attachments="notes.attachments" />
    <UiImageCompare
      v-for="(compare, index) in notes.compares" :key="`compare-${index}`" :before="compare.before" :after="compare.after"
      :before-label="compare.beforeLabel" :after-label="compare.afterLabel" :caption="compare.caption"
    />
    <div v-if="options.length > 0" class="options" data-testid="plan-option-notes">
      <details v-for="entry in options" :key="entry.option.id" class="option" :data-option="entry.option.id" data-testid="plan-option-note">
        <summary>
          <span class="label">{{ entry.option.label }}</span>
          <span class="counts">
            <span v-if="entry.notes.pros.length > 0" class="pro">+{{ entry.notes.pros.length }}</span>
            <span v-if="entry.notes.cons.length > 0" class="con">−{{ entry.notes.cons.length }}</span>
          </span>
        </summary>
        <ul v-if="entry.notes.pros.length > 0" class="list pros" aria-label="Pros"><li v-for="(one, index) in entry.notes.pros" :key="index">{{ one }}</li></ul>
        <ul v-if="entry.notes.cons.length > 0" class="list cons" aria-label="Cons"><li v-for="(one, index) in entry.notes.cons" :key="index">{{ one }}</li></ul>
        <ul v-if="entry.notes.repercussions.length > 0" class="list follows" aria-label="What follows"><li v-for="(one, index) in entry.notes.repercussions" :key="index">{{ one }}</li></ul>
        <PlanAttachments :attachments="entry.notes.attachments" />
        <UiImageCompare
          v-if="entry.notes.compare" :before="entry.notes.compare.before" :after="entry.notes.compare.after"
          :before-label="entry.notes.compare.beforeLabel" :after-label="entry.notes.compare.afterLabel" :caption="entry.notes.compare.caption"
        />
      </details>
    </div>
  </div>
</template>

<style scoped>
.notes { display: grid; gap: var(--space-2); min-width: 0; font-size: var(--text-sm); }
.notes > :deep(.ui-compare) { max-width: 560px; }
.recommend { display: grid; gap: var(--space-1); padding: var(--space-2) var(--space-3); border: 1px solid var(--accent); border-radius: var(--radius); background: var(--accent-soft); }
.lead { display: flex; align-items: center; gap: var(--space-1); margin: 0; color: var(--accent); }
.reasons { margin: 0; padding-left: var(--space-4); }
.why, .dim { margin: 0; }
.dim { color: var(--text-faint); font-size: var(--text-xs); }
.tag { color: var(--text-dim); font-size: var(--text-xs); font-weight: var(--weight-medium); text-transform: uppercase; letter-spacing: 0.04em; }
.block { display: grid; gap: 2px; }
.list { margin: 0; padding-left: var(--space-4); }
.options { display: grid; gap: var(--space-1); }
.option { border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface); }
.option > :not(summary) { margin: 0 var(--space-3) var(--space-2); }
summary { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); min-height: 36px; padding: var(--space-1) var(--space-3); cursor: pointer; }
summary:focus-visible { outline: none; box-shadow: var(--ring); border-radius: var(--radius); }
.label { overflow-wrap: anywhere; }
.counts { display: inline-flex; gap: var(--space-2); font-size: var(--text-xs); font-variant-numeric: tabular-nums; }
.pro { color: var(--ok); }
.con { color: var(--danger); }
.pros li::marker { content: '+ '; color: var(--ok); }
.cons li::marker { content: '− '; color: var(--danger); }
.follows li::marker { content: '→ '; color: var(--text-faint); }
</style>
