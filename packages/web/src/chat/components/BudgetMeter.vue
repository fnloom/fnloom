<script setup lang="ts">
/**
 * The chat's whole cost so far (its subagents, summaries and background work too, from the hub; it only goes up),
 * ticking up as model calls settle, beside a small bar for the tightest budget (amber near it, red at it), labelled
 * as such. Tapping it shows what the total is made of (this turn, the last turn, subagents, summaries, background work,
 * retries, the costliest tools) and every budget that applies, marking the tightest. Hidden when the hub shows this
 * person no spending. `compact` (a phone, or a row out of room) leaves the retries to the breakdown and draws a shorter bar, so the cost and its bar fit a phone's row.
 */
import type { SessionCost } from '@fnloom/core';
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { UiIcon, UiPopover } from '../../ui/index.ts';
import { formatCost } from '../logic/format.ts';
import type { BudgetMeter } from '../logic/session.ts';
import { costBreakdown } from '../logic/session.ts';

const props = withDefaults(defineProps<{ spent: number; meter?: BudgetMeter | undefined; compact?: boolean; cost?: SessionCost | undefined }>(), { meter: undefined, compact: false, cost: undefined });

/** The cost as shown: it eases to the real value instead of jumping. */
const shown = ref(props.spent);
let frame = 0;
watch(() => props.spent, (target) => {
  cancelAnimationFrame(frame);
  const from = shown.value;
  const start = performance.now();
  const step = (at: number): void => {
    const t = Math.min(1, (at - start) / 400);
    shown.value = from + (target - from) * (1 - (1 - t) ** 3);
    if (t < 1) { frame = requestAnimationFrame(step); }
  };
  if (typeof requestAnimationFrame === 'function' && !matchMedia('(prefers-reduced-motion: reduce)').matches) { frame = requestAnimationFrame(step); } else { shown.value = target; }
});
onBeforeUnmount(() => { cancelAnimationFrame(frame); });

const open = ref(false);
const anchor = ref<HTMLElement | null>(null);
/** The budgets, unless the hub shows this person their spend but not their limits. */
const budgets = computed(() => (props.cost?.limitsHidden === true ? undefined : props.meter));
const width = computed(() => `${Math.round(Math.min(1, budgets.value?.fraction ?? 0) * 100)}%`);
const breakdown = computed(() => costBreakdown(props.cost));
const retries = computed(() => props.cost?.retries ?? 0);
/** What the bar measures, for its label and tooltip. */
const barText = computed(() => (budgets.value === undefined ? '' : `Budget used: ${Math.round(Math.min(1, budgets.value.fraction) * 100)}% of ${budgets.value.label}`));
</script>

<template>
  <button
    v-if="cost?.hidden !== true"
    ref="anchor" type="button" class="meter" :class="[budgets ? `tone-${budgets.tone}` : 'tone-neutral', { compact }]" data-testid="budget-meter"
    :aria-label="`This chat has spent ${formatCost(spent)}${budgets ? `. ${barText}. ${budgets.text}` : ''}`" :aria-expanded="open ? 'true' : 'false'"
    :title="`This chat has spent ${formatCost(spent)} in all${budgets ? `. The bar: ${barText}` : ''}. Tap for the breakdown.`" @click="open = !open"
  >
    <UiIcon name="coins" :size="14" />
    <span class="cost" data-testid="session-cost">{{ formatCost(shown) }}</span>
    <span v-if="retries > 0 && !compact" class="retry-count" data-testid="session-retries" :title="`${retries} model call${retries === 1 ? ' was' : 's were'} retried or stopped in this chat`">{{ retries }} {{ retries === 1 ? 'retry' : 'retries' }}</span>
    <span v-if="budgets" class="bar" data-testid="budget-bar" :title="barText" :aria-label="barText"><span class="fill" :style="{ width }" /></span>
  </button>
  <UiPopover v-model:open="open" :anchor="anchor" side="top" align="end" label="Budget">
    <div class="details" data-testid="budget-details">
      <p class="total">This chat has spent <strong>{{ formatCost(spent) }}</strong> in all.</p>
      <ul v-if="breakdown.parts.length > 0" class="rows breakdown" data-testid="cost-breakdown">
        <li v-for="row in breakdown.parts" :key="row.key" :data-key="row.key">
          <span>{{ row.label }}</span>
          <span class="left">{{ row.value }}</span>
        </li>
      </ul>
      <template v-if="breakdown.turns.length > 0">
        <p class="head">Of which</p>
        <ul class="rows breakdown" data-testid="cost-turns">
          <li v-for="row in breakdown.turns" :key="row.key" :data-key="row.key">
            <span>{{ row.label }}</span>
            <span class="left">{{ row.value }}</span>
          </li>
        </ul>
      </template>
      <p v-if="retries > 0" class="retries" data-testid="cost-retries">{{ retries }} model call{{ retries === 1 ? ' was' : 's were' }} retried or stopped</p>
      <template v-if="breakdown.tools.length > 0">
        <p class="head">By tool and part <span class="dim">(adds up to the total)</span></p>
        <ul class="rows" data-testid="cost-by-tool">
          <li v-for="row in breakdown.tools" :key="row.key" :data-key="row.key" :title="row.estimated ? 'Estimated: the provider reported no usage for some of its calls' : 'Scaled to what the model calls actually cost'">
            <span :class="{ fn: row.key.startsWith('fn:') }">{{ row.label }}</span>
            <span class="left">{{ row.value }}</span>
          </li>
        </ul>
      </template>
      <p v-if="budgets" class="head">Budgets <span class="dim">(the bar shows the tightest)</span></p>
      <ul v-if="budgets" class="rows">
        <li v-for="row in budgets.rows" :key="row.key" :class="{ tight: row.tightest }">
          <span>{{ row.label }}</span>
          <span class="left">{{ formatCost(row.left) }} left</span>
          <span v-if="row.tightest" class="tag">tightest</span>
        </li>
      </ul>
      <p v-else-if="cost?.limitsHidden !== true" class="none">No budget limits this chat.</p>
    </div>
  </UiPopover>
</template>

<style scoped>
.meter {
  flex: none; display: inline-flex; align-items: center; gap: 6px; height: 28px; padding: 0 var(--space-2); border: 0; border-radius: var(--radius-full);
  background: transparent; color: var(--text-dim); font-size: var(--text-xs); font-variant-numeric: tabular-nums;
}
.meter:hover { background: var(--surface-2); }
.meter:focus-visible { outline: none; box-shadow: var(--ring); }
.meter.compact { gap: 4px; }
.bar { position: relative; width: 40px; height: 4px; border-radius: var(--radius-full); background: var(--surface-3); overflow: hidden; }
.compact .bar { width: 20px; }
.fill { position: absolute; inset: 0 auto 0 0; border-radius: inherit; background: var(--tone); transition: width var(--slow) var(--ease); }
.details { display: grid; gap: var(--space-2); width: min(300px, calc(100vw - 32px)); padding: var(--space-3) var(--space-4); font-size: var(--text-sm); }
.total { margin: 0; }
.rows { display: grid; gap: var(--space-1); margin: 0; padding: 0; list-style: none; }
.rows li { display: flex; align-items: center; gap: var(--space-2); color: var(--text-dim); }
.rows li.tight { color: var(--text); font-weight: var(--weight-medium); }
.left { margin-left: auto; font-variant-numeric: tabular-nums; }
.tag { padding: 0 6px; border-radius: var(--radius-full); background: var(--accent-soft); color: var(--accent); font-size: var(--text-xs); }
.none { margin: 0; color: var(--text-faint); }
.head { margin: var(--space-1) 0 0; color: var(--text-faint); font-size: var(--text-xs); font-weight: var(--weight-medium); text-transform: uppercase; letter-spacing: 0.04em; }
.dim { text-transform: none; letter-spacing: 0; font-weight: normal; }
.breakdown li { color: var(--text-dim); }
.retries { margin: 0; color: var(--warn); font-size: var(--text-xs); }
.retry-count { color: var(--warn); white-space: nowrap; }
.fn { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--mono); font-size: var(--text-xs); }
</style>
