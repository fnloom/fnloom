<script setup lang="ts">
/**
 * Spend grouped by provider, model, person or chat (`by`), over a period the person picks (today, the last 7 days, the last 30
 * days, all time), from the model calls' recorded costs: each group's spend, its calls (and how many failed), its
 * tokens, its trend as a small line, and its share of the whole; sortable, so the costliest stand out. `mine` reads
 * the person's own spending instead (Settings › Account).
 */
import type { SpendBy, SpendLine, SpendPeriod } from '@fnloom/core';
import { computed, ref, watch } from 'vue';
import { formatCost, formatTokens } from '../../chat/logic/format.ts';
import { useStores } from '../../state/stores.ts';
import { UiScrollX, UiSegmented, UiSkeleton } from '../../ui/index.ts';
import { sortSpend, sparkline, SPEND_PERIODS, type SpendSort } from '../logic/spending.ts';

const props = withDefaults(defineProps<{ by: SpendBy; title: string; description?: string; mine?: boolean }>(), { description: '', mine: false });

const { spending } = useStores();
const source = spending.report();
const period = ref<SpendPeriod>('month');
const sort = ref<SpendSort>('cost');
watch([() => props.by, period], () => { void source.load(props.by, period.value, props.mine); }, { immediate: true });

const report = computed(() => source.loaded.value.value);
const lines = computed(() => sortSpend(report.value?.lines ?? [], sort.value));
const nameOf = (line: SpendLine): string => line.label ?? line.key;
const SORTS: readonly { value: SpendSort; label: string }[] = [{ value: 'cost', label: 'Spend' }, { value: 'calls', label: 'Calls' }, { value: 'tokens', label: 'Tokens' }, { value: 'failed', label: 'Failed' }];
</script>

<template>
  <section class="spend" :data-testid="`spend-${by}`">
    <header class="head">
      <div>
        <h3 class="title">{{ title }}</h3>
        <p v-if="description" class="dim">{{ description }}</p>
      </div>
      <UiSegmented v-model="period" :options="SPEND_PERIODS" label="Period" />
    </header>
    <UiSkeleton v-if="source.loaded.loading.value && report === undefined" shape="lines" :lines="3" />
    <p v-else-if="source.loaded.problem.value !== ''" class="problem">{{ source.loaded.problem.value }}</p>
    <template v-else-if="report">
      <p class="total" data-testid="spend-total">{{ formatCost(report.total) }} in {{ report.calls }} model call{{ report.calls === 1 ? '' : 's' }}</p>
      <p v-if="lines.length === 0" class="dim">Nothing spent in this period.</p>
      <UiScrollX v-else :label="title">
        <table class="table">
          <thead>
            <tr>
              <th scope="col">{{ by === 'person' ? 'Person' : by === 'chat' ? 'Chat' : by === 'provider' ? 'Provider' : 'Model' }}</th>
              <th v-for="column in SORTS" :key="column.value" scope="col" class="num" :aria-sort="sort === column.value ? 'descending' : 'none'">
                <button type="button" class="sort" :class="{ on: sort === column.value }" :data-testid="`spend-sort-${column.value}`" @click="sort = column.value">{{ column.label }}</button>
              </th>
              <th scope="col" class="num">Share</th>
              <th scope="col">Trend</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="line in lines" :key="line.key" data-testid="spend-row" :data-key="line.key">
              <th scope="row" class="name" :title="line.key">{{ nameOf(line) }}</th>
              <td class="num" data-testid="spend-cost">{{ formatCost(line.cost) }}</td>
              <td class="num">{{ line.calls }}</td>
              <td class="num">{{ formatTokens(line.tokens) }}</td>
              <td class="num" :class="{ warn: line.failed > 0 }">{{ line.failed }}</td>
              <td class="num">{{ report.total > 0 ? `${Math.round((line.cost / report.total) * 100)}%` : '' }}</td>
              <td>
                <svg class="trend" viewBox="0 0 60 16" preserveAspectRatio="none" role="img" :aria-label="`Trend: ${line.trend.map(formatCost).join(', ')}`">
                  <polyline :points="sparkline(line.trend, 60, 16)" fill="none" stroke="currentColor" stroke-width="1.5" vector-effect="non-scaling-stroke" />
                </svg>
              </td>
            </tr>
          </tbody>
        </table>
      </UiScrollX>
    </template>
  </section>
</template>

<style scoped>
.spend { display: grid; gap: var(--space-2); min-width: 0; }
.head { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: var(--space-2); }
.title { margin: 0; font-size: var(--text-md, 1rem); }
.dim { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.problem { margin: 0; color: var(--danger); }
.total { margin: 0; font-size: var(--text-sm); color: var(--text-dim); }
.table { width: 100%; border-collapse: collapse; font-size: var(--text-sm); }
.table th, .table td { padding: 6px var(--space-2); border-bottom: 1px solid var(--border); text-align: left; white-space: nowrap; }
.table thead th { color: var(--text-faint); font-weight: var(--weight-medium); font-size: var(--text-xs); }
.num { text-align: right !important; font-variant-numeric: tabular-nums; }
.name { font-weight: normal; max-width: 260px; overflow: hidden; text-overflow: ellipsis; }
.sort { border: 0; background: transparent; color: inherit; font: inherit; cursor: pointer; padding: 0; }
.sort.on { color: var(--text); text-decoration: underline; }
.warn { color: var(--warn); }
.trend { width: 60px; height: 16px; color: var(--accent); display: block; }
</style>
