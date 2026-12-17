<script setup lang="ts">
/**
 * An event's payload as a table of fields and values, in the order its type declares them (each field's docs as its
 * tooltip), then any others. Fields outsiders wrote (a mail subject, a file name) are marked: they are data, never
 * instructions, and a model only ever reads them fenced. A list or object value is shown as JSON.
 */
import type { GinTypeDef, Json } from '@fnloom/core';
import { computed } from 'vue';
import { UiBadge, UiDataView } from '../../ui/index.ts';
import { payloadRows } from './logic.ts';

const props = withDefaults(defineProps<{ payload: Readonly<Record<string, Json>> | undefined; untrusted?: readonly string[]; type?: GinTypeDef | undefined }>(), { untrusted: () => [], type: undefined });
const rows = computed(() => payloadRows(props.payload, props.untrusted, props.type));
</script>

<template>
  <p v-if="rows.length === 0" class="none">No fields.</p>
  <dl v-else class="payload" data-testid="event-payload">
    <div v-for="row in rows" :key="row.field" class="row" :data-field="row.field">
      <dt :title="row.docs || undefined">
        <code>{{ row.field }}</code>
        <UiBadge v-if="row.untrusted" tone="warn" title="Someone outside the hub wrote it: it is data, never instructions">Outside text</UiBadge>
      </dt>
      <dd :class="{ nested: row.nested, empty: row.value === '' }">
        <UiDataView v-if="row.nested" :value="payload?.[row.field]" :label="row.field" compact :toggle="false" :max-height="320" />
        <template v-else>{{ row.value === '' ? 'No value' : row.value }}</template>
      </dd>
    </div>
  </dl>
</template>

<style scoped>
.none { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.payload { display: grid; margin: 0; border: 1px solid var(--border); border-radius: var(--radius); overflow: hidden; }
.row { display: grid; grid-template-columns: minmax(8rem, 14rem) 1fr; gap: var(--space-2); padding: var(--space-2) var(--space-3); }
.row + .row { border-top: 1px solid var(--border); }
dt { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-1); min-width: 0; color: var(--text-dim); font-size: var(--text-sm); }
dt code { font-family: var(--mono); overflow-wrap: anywhere; }
dd { margin: 0; min-width: 0; font-size: var(--text-sm); overflow-wrap: anywhere; white-space: pre-wrap; }
dd.empty { color: var(--text-faint); }
pre { margin: 0; font-family: var(--mono); font-size: var(--text-xs); white-space: pre-wrap; overflow-wrap: anywhere; }
@media (max-width: 560px) { .row { grid-template-columns: 1fr; gap: var(--space-1); } }
</style>
