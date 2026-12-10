<script setup lang="ts">
/**
 * A run's cost on its row (the run tree, a run card): its own model calls and, for a fn an agent called, its share of
 * the agent's model calls (its args and its result while carried), "~" when estimated; the tooltip says what it is made
 * of and, given `of`, its share of the whole. Nothing for a run that truly cost nothing.
 */
import type { Run, RunToolCost } from '@fnloom/core';
import { computed } from 'vue';
import { runCostLine } from '../logic/costs.ts';

const props = withDefaults(defineProps<{
  run: Pick<Run, 'cost' | 'totalCost'> & { readonly toolCost?: RunToolCost | undefined };
  of?: number | undefined;
  /** Show "$0" for a run that cost nothing (a tree's rows keep their column). */
  zero?: boolean;
}>(), { of: undefined, zero: false });
const line = computed(() => runCostLine(props.run, props.of));
</script>

<template>
  <span v-if="line" class="run-cost" :class="{ estimated: line.estimated }" data-testid="run-cost" :title="line.title">{{ line.text }}</span>
  <span v-else-if="zero" class="run-cost" data-testid="run-cost" title="It cost nothing: no model call of its own, and nothing of it reached a model">$0</span>
</template>

<style scoped>
.run-cost { font-variant-numeric: tabular-nums; }
.estimated { font-style: italic; }
</style>
