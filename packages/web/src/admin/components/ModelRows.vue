<script setup lang="ts">
/**
 * Rows of models (`ModelTable`'s page of the models list): name and id, what each can do, which provider, how much it
 * can read at once, and its price per million tokens in and out, with the hub roles it fills now and a Deprecated chip
 * on a model its provider no longer lists. The columns are one grid, so they line up from row to row; a number the
 * provider doesn't give shows a dash.
 */
import type { ModelInfo, ModelListRow } from '@fnloom/core';
import { formatCost } from '../../chat/logic/format.ts';
import { contextSize, deprecatedText, isFree } from '../../chat/logic/models.ts';
import { UiBadge } from '../../ui/index.ts';
import { modelKey, ROLE_WORDS } from '../logic/roles.ts';

defineProps<{ rows: readonly ModelListRow[]; providerName: (model: ModelInfo) => string }>();
const keyOf = modelKey;
const context = (model: ModelInfo): string => contextSize(model) || '—';
const price = (model: ModelInfo): string => {
  if (model.pricing === undefined) { return '—'; }
  return isFree(model) ? 'Free' : `${formatCost(model.pricing.input)} / ${formatCost(model.pricing.output)}`;
};
</script>

<template>
  <ul class="rows" data-testid="models">
    <li class="row head" aria-hidden="true"><span>Model</span><span>Can</span><span>Provider</span><span class="num">Context</span><span class="num">Per 1M in / out</span></li>
    <li v-for="model in rows" :key="keyOf(model)" class="row" data-testid="model-row">
      <div class="main">
        <p class="name">{{ model.name }}</p>
        <code class="id">{{ model.id }}</code>
      </div>
      <div class="chips">
        <UiBadge v-if="model.deprecated" tone="warn" data-testid="model-deprecated" :title="deprecatedText(model)">Deprecated</UiBadge>
        <UiBadge v-for="role in model.roles" :key="role" tone="accent" data-testid="model-role" :title="ROLE_WORDS[role].about">{{ ROLE_WORDS[role].label }} role</UiBadge>
        <UiBadge v-for="capability in model.capabilities" :key="capability">{{ capability }}</UiBadge>
      </div>
      <dl class="numbers">
        <div class="cell"><dt>Provider</dt><dd>{{ providerName(model) }}</dd></div>
        <div class="cell num"><dt>Context</dt><dd>{{ context(model) }}</dd></div>
        <div class="cell num"><dt>Per 1M in / out</dt><dd>{{ price(model) }}</dd></div>
      </dl>
    </li>
  </ul>
</template>

<style scoped>
.rows { display: grid; margin: 0; padding: 0; border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); list-style: none; overflow: hidden; }
.row {
  display: grid; grid-template-columns: minmax(0, 1.4fr) minmax(0, 1fr) 110px 80px 150px; align-items: center; gap: var(--space-2) var(--space-4);
  padding: var(--space-3) var(--space-4);
}
.row + .row { border-top: 1px solid var(--border); }
.head { padding-block: var(--space-2); background: var(--surface-2); color: var(--text-faint); font-size: var(--text-xs); font-weight: var(--weight-medium); }
.main { min-width: 0; }
.name { margin: 0; font-weight: var(--weight-medium); }
.id { color: var(--text-faint); font-size: var(--text-xs); overflow-wrap: anywhere; }
.chips { display: flex; flex-wrap: wrap; gap: var(--space-1); }
.numbers { display: contents; }
.cell { min-width: 0; font-size: var(--text-sm); }
.num { text-align: right; }
dt { display: none; color: var(--text-faint); font-size: var(--text-xs); white-space: nowrap; }
dd { margin: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-variant-numeric: tabular-nums; }
@media (max-width: 759.98px) {
  .row { grid-template-columns: minmax(0, 1fr); }
  .head { display: none; }
  .numbers { display: flex; flex-wrap: wrap; gap: var(--space-4); margin: 0; }
  .cell { display: grid; gap: 2px; }
  .num { text-align: left; }
  dt { display: block; }
}
</style>
