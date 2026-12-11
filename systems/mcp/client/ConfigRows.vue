<script setup lang="ts">
/**
 * Names and values as config rows (a command's environment variables, header values), drawn with the config kit's
 * parts: a name and a masked value per row, a row added at the end and any removed. `namesOnly` asks only for names
 * (each person types the values when they sign in); `kept` says the hub keeps the values sealed, with Replace.
 */
import type { PairRow } from '@fnloom/sdk/client-ui/state';
import { useConfigParts } from '@fnloom/sdk/client-ui/state';

const props = withDefaults(defineProps<{
  label: string; namePlaceholder?: string; valuePlaceholder?: string; namesOnly?: boolean; kept?: boolean; keptNames?: readonly string[]; addLabel?: string; testid?: string;
}>(), { namePlaceholder: 'NAME', valuePlaceholder: 'Value', namesOnly: false, kept: false, keptNames: () => [], addLabel: 'Add one', testid: 'config-rows' });
const rows = defineModel<readonly PairRow[]>('rows', { required: true });
const emit = defineEmits<{ replace: [] }>();
const { Button, IconButton, Input, Badge } = useConfigParts();

function change(index: number, part: keyof PairRow, text: string): void {
  rows.value = rows.value.map((row, at) => (at === index ? { ...row, [part]: text } : row));
}
function add(): void {
  rows.value = [...rows.value, { name: '', value: '' }];
}
function remove(index: number): void {
  rows.value = rows.value.filter((_, at) => at !== index);
}
</script>

<template>
  <div class="rows" :data-testid="testid">
    <div v-if="props.kept" class="kept" data-testid="rows-kept">
      <component :is="Badge" tone="ok" dot>Set</component>
      <span class="dim">Saved and sealed{{ keptNames.length > 0 ? ` for ${keptNames.join(', ')}` : '' }}: never shown again.</span>
      <component :is="Button" size="sm" variant="secondary" icon="edit" data-testid="rows-replace" @click="emit('replace')">Replace</component>
    </div>
    <template v-else>
      <div v-for="(row, index) in rows" :key="index" class="row" :class="{ single: namesOnly }">
        <component :is="Input" :model-value="row.name" :label="`${label}: name ${index + 1}`" hide-label size="sm" :placeholder="namePlaceholder" class="mono" @update:model-value="change(index, 'name', $event)" />
        <component
          :is="Input" v-if="!namesOnly" :model-value="row.value" :label="`${label}: value ${index + 1}`" hide-label size="sm" :placeholder="valuePlaceholder"
          type="password" revealable autocomplete="off" @update:model-value="change(index, 'value', $event)"
        />
        <component :is="IconButton" icon="x" size="sm" :label="`Remove ${row.name || 'this row'}`" @click="remove(index)" />
      </div>
      <component :is="Button" class="add" size="sm" variant="ghost" icon="plus" data-testid="rows-add" @click="add">{{ addLabel }}</component>
    </template>
  </div>
</template>

<style scoped>
.rows { display: grid; gap: var(--space-2); min-width: 0; }
.row { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) auto; gap: var(--space-2); align-items: center; }
.row.single { grid-template-columns: minmax(0, 1fr) auto; }
.kept { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
.dim { color: var(--text-dim); font-size: var(--text-sm); }
.add { justify-self: start; }
.mono :deep(input) { font-family: var(--font-mono); }
@container (max-width: 420px) {
  .row { grid-template-columns: minmax(0, 1fr) auto; }
  .row > :nth-child(2) { grid-column: 1; }
}
</style>
