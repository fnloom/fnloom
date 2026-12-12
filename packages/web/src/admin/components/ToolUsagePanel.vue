<script setup lang="ts">
/**
 * Tool usage (Admin › Fns): which fns cost the most in tokens and money, over a period, narrowed to one system, model
 * or person. One row per fn: its calls, average and total input and output tokens, its cost (its definition while
 * loaded, its args, its results while carried, each scaled to what the model calls actually cost, or "~" estimated)
 * and its share of every model call's cost. Flags say what to fix (large results, a big definition, the same call
 * again and again) and how. The largest single results link to their runs. The rest of the cost (the system prompt,
 * the conversation, reasoning and text) is listed under the table, so the whole adds up.
 */
import { ActorId, type SpendPeriod, type ToolUsageRow } from '@fnloom/core';
import { computed, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { links } from '../../app/routes.ts';
import { formatCost, formatTokens } from '../../chat/logic/format.ts';
import { useStores } from '../../state/stores.ts';
import { UiInput, UiScrollX, UiSegmented, UiSelect, UiSkeleton } from '../../ui/index.ts';
import { FLAG_WORDS, flagFix, sortTools, SPEND_PERIODS, type ToolSort } from '../logic/spending.ts';

const { spending } = useStores();
const router = useRouter();
const source = spending.toolUsage();
const period = ref<SpendPeriod>('month');
const system = ref('');
const model = ref('');
const person = ref('');
const sort = ref<ToolSort>('cost');
watch([period, system, model, person], () => {
  void source.load({
    period: period.value, ...(system.value.trim() === '' ? {} : { system: system.value.trim() }), ...(model.value.trim() === '' ? {} : { model: model.value.trim() }),
    ...(person.value === '' ? {} : { person: ActorId.parse(person.value) }),
  });
}, { immediate: true });
// the people to filter by: everyone who spent anything
const people = spending.report();
void people.load('person', 'all');
const PERSON_OPTIONS = computed(() => [{ value: '', label: 'Anyone' }, ...(people.loaded.value.value?.lines ?? []).map((line) => ({ value: line.key, label: line.label ?? line.key }))]);
/** What a result cost on each later call that read it. */
const perRead = (row: ToolUsageRow): string => (row.resultReads > 0 ? formatCost(row.resultCost / row.resultReads) : '–');

const report = computed(() => source.loaded.value.value);
const rows = computed(() => sortTools(report.value?.rows ?? [], sort.value));
const avg = (total: number, calls: number): string => (calls > 0 ? formatTokens(Math.round(total / calls)) : '–');
</script>

<template>
  <section class="usage" data-testid="tool-usage">
    <header class="head">
      <div>
        <h3 class="title">Tool usage</h3>
        <p class="dim">What each fn costs: its definition on every model call while loaded, its args, and its results on every later call that carries them. Scaled to what the calls actually cost; "~" marks an estimate.</p>
      </div>
      <UiSegmented v-model="period" :options="SPEND_PERIODS" label="Period" />
    </header>
    <div class="filters">
      <UiInput v-model="system" label="System" placeholder="fs" />
      <UiInput v-model="model" label="Model" placeholder="Any model" />
      <UiSelect v-model="person" :options="PERSON_OPTIONS" label="Person" data-testid="tool-person" />
    </div>
    <UiSkeleton v-if="source.loaded.loading.value && report === undefined" shape="lines" :lines="4" />
    <p v-else-if="source.loaded.problem.value !== ''" class="problem">{{ source.loaded.problem.value }}</p>
    <template v-else-if="report">
      <p v-if="rows.length === 0" class="dim">No fn calls in this period.</p>
      <UiScrollX v-else label="Fns by use">
        <table class="table">
          <thead>
            <tr>
              <th scope="col">Fn</th>
              <th scope="col" class="num"><button type="button" class="sort" :class="{ on: sort === 'calls' }" data-testid="tool-sort-calls" @click="sort = 'calls'">Calls</button></th>
              <th scope="col" class="num">Input avg</th>
              <th scope="col" class="num"><button type="button" class="sort" :class="{ on: sort === 'inputTokens' }" data-testid="tool-sort-inputTokens" @click="sort = 'inputTokens'">Input total</button></th>
              <th scope="col" class="num">Output avg</th>
              <th scope="col" class="num"><button type="button" class="sort" :class="{ on: sort === 'outputTokens' }" data-testid="tool-sort-outputTokens" @click="sort = 'outputTokens'">Output total</button></th>
              <th scope="col" class="num"><button type="button" class="sort" :class="{ on: sort === 'cost' }" data-testid="tool-sort-cost" @click="sort = 'cost'">Cost</button></th>
              <th scope="col" class="num" title="What its results cost so far, on every later model call that carried them">Results so far</th>
              <th scope="col" class="num" title="What one of its results cost on each later model call that read it">Per later call</th>
              <th scope="col" class="num"><button type="button" class="sort" :class="{ on: sort === 'share' }" data-testid="tool-sort-share" @click="sort = 'share'">Share</button></th>
              <th scope="col">To fix</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in rows" :key="row.fn" data-testid="tool-row" :data-fn="row.fn">
              <th scope="row" class="name">{{ row.fn }}</th>
              <td class="num">{{ row.calls }}</td>
              <td class="num">{{ avg(row.inputTokens + row.cachedTokens, row.calls) }}</td>
              <td class="num" data-testid="tool-input" :title="`${formatTokens(Math.round(row.cachedTokens))} of it cached`">{{ formatTokens(Math.round(row.inputTokens + row.cachedTokens)) }}</td>
              <td class="num">{{ avg(row.outputTokens, row.calls) }}</td>
              <td class="num" data-testid="tool-output">{{ formatTokens(Math.round(row.outputTokens)) }}</td>
              <td class="num" data-testid="tool-cost" :title="`Definition ${formatCost(row.definitionCost)} · args ${formatCost(row.argsCost)} · results ${formatCost(row.resultCost)}`">{{ row.estimated ? '~' : '' }}{{ formatCost(row.cost) }}</td>
              <td class="num" data-testid="tool-results">{{ formatCost(row.resultCost) }}</td>
              <td class="num" data-testid="tool-per-read">{{ perRead(row) }}</td>
              <td class="num">{{ Math.round(row.share * 1000) / 10 }}%</td>
              <td>
                <div class="flags"><span v-for="flag in row.flags" :key="flag" class="flag" :title="flagFix(flag)" data-testid="tool-flag">{{ FLAG_WORDS[flag] }}</span></div>
              </td>
            </tr>
          </tbody>
        </table>
      </UiScrollX>
      <p class="rest" data-testid="tool-rest">
        The rest of {{ formatCost(report.total) }}: system prompt {{ formatCost(report.other.system) }} · conversation {{ formatCost(report.other.history) }} ·
        reasoning {{ formatCost(report.other.reasoning) }} · text {{ formatCost(report.other.text) }}
      </p>
      <template v-if="report.biggest.length > 0">
        <h4 class="sub">Largest single results</h4>
        <ul class="biggest">
          <li v-for="(one, index) in report.biggest" :key="`${one.agentRun}:${index}`">
            <button type="button" class="link" data-testid="big-result" @click="router.push(links.run(one.run ?? one.agentRun))">{{ one.fn }}</button>
            <span class="dim">{{ formatTokens(one.tokens) }} tokens · {{ formatCost(one.cost) }} on the call that first read it</span>
          </li>
        </ul>
      </template>
    </template>
  </section>
</template>

<style scoped>
.usage { display: grid; gap: var(--space-2); min-width: 0; }
.head { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: var(--space-2); }
.title { margin: 0; font-size: var(--text-md, 1rem); }
.sub { margin: var(--space-2) 0 0; font-size: var(--text-sm); }
.dim { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.filters { display: flex; flex-wrap: wrap; gap: var(--space-2); }
.problem { margin: 0; color: var(--danger); }
.table { width: 100%; border-collapse: collapse; font-size: var(--text-sm); }
.table th, .table td { padding: 6px var(--space-2); border-bottom: 1px solid var(--border); text-align: left; white-space: nowrap; }
.table thead th { color: var(--text-faint); font-weight: var(--weight-medium); font-size: var(--text-xs); }
.num { text-align: right !important; font-variant-numeric: tabular-nums; }
.name { font-weight: normal; font-family: var(--mono); font-size: var(--text-xs); }
.sort { border: 0; background: transparent; color: inherit; font: inherit; cursor: pointer; padding: 0; }
.sort.on { color: var(--text); text-decoration: underline; }
.flags { display: flex; flex-wrap: wrap; gap: 4px; }
.flag { padding: 0 6px; border-radius: var(--radius-full); background: var(--warn-soft); color: var(--warn); font-size: var(--text-xs); cursor: help; }
.rest { margin: 0; color: var(--text-dim); font-size: var(--text-xs); }
.biggest { display: grid; gap: 4px; margin: 0; padding: 0; list-style: none; font-size: var(--text-sm); }
.biggest li { display: flex; flex-wrap: wrap; gap: var(--space-2); align-items: baseline; }
.link { border: 0; background: transparent; padding: 0; color: var(--accent); font-family: var(--mono); font-size: var(--text-xs); cursor: pointer; }
</style>
