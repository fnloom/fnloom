<script setup lang="ts">
/**
 * A records page's filters (build 8): one pill per filter, each removable, and Filter, which adds one on a column
 * (is, contains, more than, less than a value; for a list of texts such as `categories`, has, has any of, has all of,
 * has none of, the values typed with commas between them). The hub applies them; the page keeps them in its URL.
 */
import type { Filter, ResultColumn } from '@fnloom/core';
import { computed, ref } from 'vue';
import { UiButton, UiIconButton, UiInput, UiSelect, type SelectOption } from '../../ui/index.ts';
import { filterLabel, ID_COLUMN, LIST_FILTER_OPS, listColumn, typedFilter, type RecordFilterOp } from '../logic/data.ts';

type Op = RecordFilterOp;

const props = defineProps<{ columns: readonly ResultColumn[]; filters: readonly Filter[] }>();
const emit = defineEmits<{ change: [filters: Filter[]] }>();

const adding = ref(false);
const fields = computed<SelectOption<string>[]>(() => props.columns
  .filter((c) => c.name !== ID_COLUMN && ((c.kind !== 'json' && c.kind !== 'binary') || listColumn(c)))
  .map((c) => ({ value: c.name, label: c.label ?? c.name })));
const field = ref('');
const op = ref<Op>('is');
const value = ref('');
const column = computed(() => props.columns.find((c) => c.name === field.value));
const numeric = computed(() => ['integer', 'number'].includes(column.value?.kind ?? ''));
const list = computed(() => column.value !== undefined && listColumn(column.value));
const LIST_WORDS = { has: 'has', hasAny: 'has any of', hasAll: 'has all of', hasNone: 'has none of' } as const satisfies Record<(typeof LIST_FILTER_OPS)[number], string>;
const OPS = computed<SelectOption<Op>[]>(() => {
  if (list.value) { return [...LIST_FILTER_OPS.map((value) => ({ value, label: LIST_WORDS[value] })), { value: 'contains', label: 'contains' }]; }
  return numeric.value
    ? [{ value: 'is', label: 'is' }, { value: 'gt', label: 'more than' }, { value: 'lt', label: 'less than' }]
    : [{ value: 'is', label: 'is' }, { value: 'contains', label: 'contains' }];
});
const placeholder = computed(() => (op.value === 'hasAny' || op.value === 'hasAll' || op.value === 'hasNone' ? 'Values, with commas' : 'Value'));
/** A field picked: its first way to compare, so a list never starts on `is`. */
function pickField(name: string): void {
  field.value = name;
  op.value = OPS.value[0]?.value ?? 'is';
}

function start(): void {
  pickField(fields.value[0]?.value ?? '');
  value.value = '';
  adding.value = true;
}

function add(): void {
  if (field.value === '' || value.value.trim() === '') { return; }
  emit('change', [...props.filters, typedFilter(field.value, op.value, value.value.trim(), numeric.value)]);
  adding.value = false;
}
</script>

<template>
  <div class="filters" data-testid="record-filters">
    <span v-for="(filter, i) in filters" :key="i" class="pill" data-testid="record-filter">
      {{ filterLabel(filter) }}
      <UiIconButton icon="x" :label="`Remove ${filterLabel(filter)}`" size="sm" @click="emit('change', filters.filter((_, at) => at !== i))" />
    </span>
    <UiButton v-if="!adding && fields.length > 0" size="sm" variant="ghost" icon="filter" data-testid="record-filter-add" @click="start">Filter</UiButton>
    <form v-if="adding" class="add" @submit.prevent="add">
      <UiSelect :model-value="field" :options="fields" label="Field" hide-label size="sm" data-testid="record-filter-field" @update:model-value="pickField" />
      <UiSelect v-model="op" :options="OPS" label="How" hide-label size="sm" data-testid="record-filter-op" />
      <UiInput v-model="value" label="Value" hide-label size="sm" :placeholder="placeholder" class="value" data-testid="record-filter-value" />
      <UiButton size="sm" type="submit" variant="primary">Add</UiButton>
      <UiButton size="sm" variant="ghost" @click="adding = false">Cancel</UiButton>
    </form>
  </div>
</template>

<style scoped>
.filters { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); min-width: 0; }
.pill { display: inline-flex; align-items: center; gap: 2px; padding: 0 0 0 var(--space-2); border-radius: var(--radius-full); background: var(--accent-soft); color: var(--text); font-size: var(--text-sm); }
.add { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); min-width: 0; }
.value { min-width: 120px; flex: 1; }
</style>
