<script setup lang="ts">
/**
 * Runs moved to the background, as a thin strip above the composer: each one chip with its live status dot, its fn's
 * name and its time. Tapping a chip goes to that call in the chat (or opens its run when the call isn't on screen),
 * never the fn's window. It scrolls sideways rather than grow; on a phone, more than one collapses to "2 running", which
 * opens the chips in a few rows.
 */
import type { RunId } from '@fnloom/core';
import { computed, ref } from 'vue';
import { UiIcon } from '../../ui/index.ts';
import { formatDuration } from '../logic/format.ts';
import { fnLabel } from '../logic/labels.ts';
import { runElapsed, runText, shownStatus, type RunView } from '../logic/runs.ts';
import RunDot from './RunDot.vue';
import SubagentOpenLink from './limits/SubagentOpenLink.vue';

const props = withDefaults(defineProps<{
  runs: readonly RunView[];
  now: number;
  /** A phone: several runs fold to one "N running" chip. */
  compact?: boolean;
}>(), { compact: false });
const emit = defineEmits<{ open: [run: RunId] }>();

const expanded = ref(false);
const folded = computed(() => props.compact && props.runs.length > 1 && !expanded.value);
</script>

<template>
  <div v-if="runs.length > 0" class="strip" :class="{ wrap: compact && expanded }" role="region" aria-label="Background work" data-testid="background-strip">
    <span class="label">Background</span>
    <button v-if="folded" type="button" class="chip" data-testid="background-folded" :aria-expanded="'false'" @click="expanded = true">
      <RunDot :status="shownStatus(runs[0]!)" />
      <span class="name">{{ runs.length }} running</span>
      <UiIcon name="chevron-up" :size="12" />
    </button>
    <ul v-else class="runs">
      <li v-for="run in runs" :key="run.id">
        <button type="button" class="chip" :data-run="run.id" :title="`${fnLabel(run.fn)}: ${runText(run)}`" :aria-label="`Go to ${fnLabel(run.fn)}: ${runText(run)}`" @click="emit('open', run.id)">
          <RunDot :status="shownStatus(run)" />
          <span class="name">{{ fnLabel(run.fn) }}</span>
          <span v-if="runElapsed(run, now) !== undefined" class="time">{{ formatDuration(runElapsed(run, now) ?? 0) }}</span>
        </button>
        <!-- a subagent's chip opens its chat too -->
        <SubagentOpenLink :run="run.id" :fn="run.fn" />
      </li>
      <li v-if="compact && expanded && runs.length > 1">
        <button type="button" class="chip less" aria-label="Fold the background runs" @click="expanded = false"><UiIcon name="chevron-down" :size="12" /></button>
      </li>
    </ul>
  </div>
</template>

<style scoped>
.strip { display: flex; align-items: center; gap: var(--space-2); min-width: 0; }
.label { flex: none; color: var(--text-faint); font-size: var(--text-xs); text-transform: uppercase; letter-spacing: 0.04em; }
.runs { display: flex; gap: var(--space-1); min-width: 0; margin: 0; padding: 2px; overflow-x: auto; list-style: none; scrollbar-width: none; }
.wrap .runs { flex-wrap: wrap; overflow-x: visible; }
.chip {
  display: inline-flex; align-items: center; gap: var(--space-2); max-width: 240px; height: 30px; padding: 0 var(--space-3); border: 1px solid var(--border);
  border-radius: var(--radius-full); background: var(--surface); color: var(--text); font-size: var(--text-sm); white-space: nowrap; cursor: pointer;
}
.chip:hover { background: var(--surface-2); }
.chip:focus-visible { outline: none; box-shadow: var(--ring); }
.chip.less { padding: 0 var(--space-2); color: var(--text-dim); }
.name { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.time { color: var(--text-faint); font-size: var(--text-xs); font-variant-numeric: tabular-nums; }
</style>
