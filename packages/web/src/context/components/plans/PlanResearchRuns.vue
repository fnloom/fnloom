<script setup lang="ts">
/**
 * A plan's research runs, under its staged context: each with how it ended, what it cost, the questions it added and
 * its summary.
 */
import { formatCost, type ContextPlan } from '@fnloom/core';

defineProps<{ plan: Pick<ContextPlan, 'research'> }>();

const STATUS_WORDS = { waiting: 'Waiting for your approval', running: 'Researching', done: 'Done', failed: 'Failed', stopped: 'Stopped' } as const satisfies Record<ContextPlan['research'][number]['status'], string>;
</script>

<template>
  <section v-if="plan.research.length > 0" class="runs" data-testid="plan-research-runs">
    <h3 class="title">Research</h3>
    <ul class="list">
      <li v-for="one in plan.research" :key="one.run" class="run" data-testid="plan-research-run">
        <p class="line">
          {{ STATUS_WORDS[one.status] }}<template v-if="one.stop"> ({{ one.stop }})</template> · {{ formatCost(one.cost) }}
          <template v-if="one.questions.length > 0"> · {{ one.questions.length }} question{{ one.questions.length === 1 ? '' : 's' }} added</template>
        </p>
        <p v-if="one.summary" class="summary">{{ one.summary }}</p>
      </li>
    </ul>
  </section>
</template>

<style scoped>
.runs { display: grid; gap: var(--space-2); min-width: 0; }
.title { margin: 0; font-size: var(--text-sm); font-weight: var(--weight-medium); }
.list { display: grid; gap: var(--space-2); margin: 0; padding: 0; list-style: none; }
.run { display: grid; gap: 2px; min-width: 0; }
.line { margin: 0; font-size: var(--text-sm); }
.summary { margin: 0; color: var(--text-dim); font-size: var(--text-xs); overflow-wrap: anywhere; }
</style>
