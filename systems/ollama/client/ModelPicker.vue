<script setup lang="ts">
/**
 * "Get a model": aeye's catalog of Ollama models, one card per size, searched by words, filtered by what a model can
 * do and by what fits this machine's memory (when the server runs on it), sorted by download or memory, each with what
 * it is for, its download, the memory it needs, its context, whether it fits and whether it is installed; a tap on Get
 * emits `get` with its name (the page pulls it, through ollama/pull and an admin's approval). Below, any name typed by
 * hand, with a hint: installed, in the catalog, a slip with a fix (`embeddinggemma-300m` → `embeddinggemma`), or
 * neither. Drawn with the app's own parts, on the config page and on the Ollama page alike.
 */
import { useConfigParts } from '@fnloom/sdk/client-ui/state';
import { computed, ref } from 'vue';
import { OLLAMA_ABILITIES, taggedModel, type InstalledModel } from '../shared/index.ts';
import {
  ABILITY_LABELS, catalogRows, DEFAULT_FILTER, filterRows, fitLabel, fitOf, installedAs, KIND_LABELS, nameHint, rowLine, type CatalogRow, type CatalogSort,
} from './catalog.ts';
import { bytes } from './logic.ts';

const props = withDefaults(defineProps<{
  /** The models the server has, when known: rows they are say Installed. */
  installed?: readonly InstalledModel[] | undefined;
  /** This machine's memory in bytes, when the server runs on it: rows say whether they fit. */
  memory?: number | undefined;
  /** Get is off (another change runs). */
  busy?: boolean;
  /** Names being pulled now. */
  pulling?: readonly string[];
  /** The words the search starts with. */
  query?: string;
  /** What Get says (`Get`, or `Get on the Ollama page`). */
  getLabel?: string;
}>(), { installed: undefined, memory: undefined, busy: false, pulling: () => [], query: '', getLabel: 'Get' });
const emit = defineEmits<{ get: [name: string] }>();
const { Button, Badge, Input, Select } = useConfigParts();

const all = catalogRows();
const query = ref(props.query);
const ability = ref('');
const sort = ref<string>(DEFAULT_FILTER.sort);
const allSizes = ref(false);
const fitsOnly = ref(false);

const abilityChoices = [{ value: '', label: 'Any ability' }, ...OLLAMA_ABILITIES.map((a) => ({ value: a, label: ABILITY_LABELS[a] }))];
const sortChoices = [{ value: 'suggested', label: 'Suggested order' }, { value: 'size', label: 'Smallest download' }, { value: 'memory', label: 'Least memory' }];
const isSort = (value: string): value is CatalogSort => value === 'suggested' || value === 'size' || value === 'memory';
const isAbility = (value: string): value is (typeof OLLAMA_ABILITIES)[number] => OLLAMA_ABILITIES.some((a) => a === value);

const shown = computed((): CatalogRow[] => filterRows(all, {
  query: query.value, ability: isAbility(ability.value) ? ability.value : '', sort: isSort(sort.value) ? sort.value : 'suggested', allSizes: allSizes.value, fitsOnly: fitsOnly.value,
}, props.memory));
const installedOf = (row: CatalogRow): InstalledModel | undefined => (props.installed === undefined ? undefined : installedAs(row, props.installed));
const fit = (row: CatalogRow) => fitOf(row.tag.memory, props.memory);
const isPulling = (name: string): boolean => props.pulling.some((p) => taggedModel(p) === taggedModel(name));

// ── any name, typed ──
const typed = ref('');
const hint = computed(() => nameHint(typed.value, props.installed));
function getTyped(): void {
  const name = typed.value.trim();
  if (name === '') { return; }
  emit('get', name);
  typed.value = '';
}
</script>

<template>
  <div class="picker" data-testid="ollama-picker">
    <div class="controls">
      <component :is="Input" v-model="query" class="search" type="search" label="Search the catalog" hide-label placeholder="Search: chat, code, pictures, search, qwen3…" icon="search" clearable data-testid="ollama-picker-search" />
      <component :is="Select" v-model="ability" :options="abilityChoices" label="Ability" hide-label size="sm" data-testid="ollama-picker-ability" />
      <component :is="Select" v-model="sort" :options="sortChoices" label="Order" hide-label size="sm" data-testid="ollama-picker-sort" />
      <label class="check"><input v-model="allSizes" type="checkbox" data-testid="ollama-picker-sizes"> Every size</label>
      <label v-if="memory !== undefined" class="check"><input v-model="fitsOnly" type="checkbox" data-testid="ollama-picker-fits"> Only what fits ({{ bytes(memory) }})</label>
    </div>

    <p v-if="shown.length === 0" class="dim" data-testid="ollama-picker-none">No model in the catalog matches. Type its name below to get it anyway.</p>
    <ul v-else class="rows" data-testid="ollama-picker-list">
      <li v-for="row in shown" :key="row.key" class="row" :data-testid="`ollama-pick-${row.key}`">
        <div class="top">
          <code class="name">{{ row.key }}</code>
          <component :is="Badge" tone="neutral">{{ KIND_LABELS[row.model.kind] }}</component>
          <component :is="Badge" v-if="fit(row) !== undefined" :tone="fit(row) === 'fits' ? 'ok' : fit(row) === 'tight' ? 'warn' : 'danger'" dot>{{ fitLabel(fit(row) ?? 'fits') }}</component>
        </div>
        <p class="about">{{ row.model.description }}</p>
        <p class="dim">{{ rowLine(row) }}</p>
        <p class="dim abilities">{{ row.tag.abilities.map((a) => ABILITY_LABELS[a]).join(' · ') }}</p>
        <div class="act">
          <component :is="Badge" v-if="installedOf(row)" tone="ok" dot :data-testid="`ollama-pick-installed-${row.key}`">Installed{{ installedOf(row)?.name === row.key ? '' : ` as ${installedOf(row)?.name}` }}</component>
          <component :is="Badge" v-else-if="isPulling(row.key)" tone="accent" live>Pulling…</component>
          <component :is="Button" v-else size="sm" variant="secondary" icon="download" :disabled="busy" :data-testid="`ollama-get-${row.key}`" @click="emit('get', row.key)">{{ getLabel }}</component>
        </div>
      </li>
    </ul>

    <form class="typed" data-testid="ollama-picker-typed" @submit.prevent="getTyped">
      <component :is="Input" v-model="typed" class="typed-name" label="Or any model by name" placeholder="Such as qwen3:8b or hf.co/org/repo:Q4_K_M" data-testid="ollama-picker-name" />
      <component :is="Button" type="submit" variant="secondary" icon="download" :disabled="busy || typed.trim() === ''" data-testid="ollama-picker-get">{{ getLabel }}</component>
    </form>
    <p v-if="hint.tone !== 'none'" :class="['hint', hint.tone]" data-testid="ollama-picker-hint">
      {{ hint.text }}
      <component :is="Button" v-if="hint.fix" size="sm" variant="ghost" data-testid="ollama-picker-fix" @click="typed = hint.fix ?? typed">Use {{ hint.fix }}</component>
    </p>
  </div>
</template>

<style scoped>
.picker { display: grid; gap: var(--space-3); min-width: 0; }
.controls { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
.search { flex: 1 1 16rem; min-width: 0; }
.check { display: inline-flex; align-items: center; gap: var(--space-1); font-size: var(--text-sm); white-space: nowrap; }
.rows { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 18rem), 1fr)); gap: var(--space-2); margin: 0; padding: 0; list-style: none; max-height: 32rem; overflow-y: auto; }
.row { display: grid; align-content: start; gap: var(--space-1); min-width: 0; padding: var(--space-2) var(--space-3); border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface-2); }
.top { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-1) var(--space-2); }
.name { font-family: var(--font-mono); font-size: var(--text-sm); font-weight: var(--weight-medium); overflow-wrap: anywhere; }
.about { margin: 0; font-size: var(--text-sm); }
.act { display: flex; flex-wrap: wrap; gap: var(--space-2); margin-top: var(--space-1); }
.typed { display: flex; flex-wrap: wrap; align-items: flex-end; gap: var(--space-2); }
.typed-name { flex: 1 1 16rem; min-width: 0; }
.hint { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); margin: 0; font-size: var(--text-sm); }
.hint.ok { color: var(--text-dim); }
.hint.fix, .hint.warn { color: var(--warn, var(--text)); }
.dim { margin: 0; color: var(--text-dim); font-size: var(--text-sm); overflow-wrap: anywhere; }
</style>
