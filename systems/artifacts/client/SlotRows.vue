<script setup lang="ts">
/**
 * The slot editor's rows: each slot as it is written, its type, the words the form asks with, the sample value the
 * template shows, and whether it must be given; a list's or group's own slots under it. Rows are replaced, never changed in place.
 */
import { APP_COMPONENTS } from '@fnloom/sdk';
import { inject } from 'vue';
import { words } from '../shared/slots.ts';
import PictureInput from './PictureInput.vue';
import { madeUp, SLOT_CHOICES, type SlotChoice, type SlotDraft } from './templates.ts';

const props = withDefaults(defineProps<{ rows: readonly SlotDraft[]; within?: string }>(), { within: '' });
const emit = defineEmits<{ change: [rows: readonly SlotDraft[]] }>();
const parts = inject(APP_COMPONENTS, undefined);

/** One row changed. */
function set(at: number, change: Partial<SlotDraft>): void {
  emit('change', props.rows.map((row, index) => (index === at ? { ...row, ...change } : row)));
}
function choose(at: number, value: string): void {
  const choice = SLOT_CHOICES.find((one) => one.value === value);
  if (choice !== undefined) { set(at, { type: choice.value }); }
}
/** The types whose sample is a line of text. */
const LINES: ReadonlySet<SlotChoice> = new Set(['text', 'num', 'money', 'date', 'timestamp', 'texts']);
/** The samples a slot can show when there are only a few. */
function samplesOf(row: SlotDraft): Array<{ value: string; label: string }> {
  const some = row.type === 'bool' ? [{ value: 'true', label: 'Sample: yes' }, { value: 'false', label: 'Sample: no' }]
    : row.options.split(',').map((one) => one.trim()).filter((one) => one !== '').map((one) => ({ value: one, label: `Sample: ${one}` }));
  return [{ value: '', label: 'Any sample' }, ...some];
}
function takeOut(at: number): void {
  emit('change', props.rows.filter((_, index) => index !== at));
}
</script>

<template>
  <ul v-if="parts" class="slots">
    <li v-for="(row, index) in rows" :key="row.name" class="slot" data-testid="slot-row" :data-slot="`${within}${row.name}`">
      <div class="line">
        <code class="name">{{ row.name }}</code>
        <component :is="parts.Select" class="type" :model-value="row.type" :options="SLOT_CHOICES" label="Type" hide-label size="sm" @update:model-value="choose(index, $event)" />
        <component :is="parts.Input" class="asks" :model-value="row.label" label="What to ask" hide-label size="sm" :placeholder="words(row.name)" @update:model-value="set(index, { label: $event })" />
        <component
          :is="parts.Input" v-if="LINES.has(row.type)" class="sample" :model-value="row.sample" label="Sample value" hide-label size="sm" :placeholder="`Sample: ${madeUp(row)}`"
          data-testid="slot-sample" @update:model-value="set(index, { sample: $event })"
        />
        <component
          :is="parts.Select" v-else-if="row.type === 'bool' || row.type === 'enum'" class="sample" :model-value="row.sample" :options="samplesOf(row)" label="Sample value" hide-label size="sm"
          data-testid="slot-sample" @update:model-value="set(index, { sample: $event })"
        />
        <span v-else class="sample none" />
        <label class="required"><input type="checkbox" :checked="row.required" @change="set(index, { required: !row.required })"> Required</label>
        <component :is="parts.Button" class="out" size="sm" variant="ghost" icon="x" :aria-label="`Take out ${row.name}`" @click="takeOut(index)" />
      </div>
      <component :is="parts.Input" v-if="row.type === 'enum'" class="options" :model-value="row.options" label="Choices, separated by commas" size="sm" placeholder="Low, Medium, High" @update:model-value="set(index, { options: $event })" />
      <component
        :is="parts.Textarea" v-if="row.type === 'long' || row.type === 'markdown'" :model-value="row.sample" label="Sample value" hide-label :rows="2" :placeholder="`Sample: ${madeUp(row)}`"
        data-testid="slot-sample" @update:model-value="set(index, { sample: $event })"
      />
      <PictureInput v-if="row.type === 'image'" :model-value="row.sample" :problems="[]" :readonly="false" note="Sample picture" data-testid="slot-sample" @update:model-value="set(index, { sample: $event ?? '' })" />
      <SlotRows v-if="(row.type === 'list' || row.type === 'obj') && row.fields.length > 0" :rows="row.fields" :within="`${within}${row.name}.`" @change="set(index, { fields: $event })" />
    </li>
  </ul>
</template>

<style scoped>
.slots { display: grid; gap: var(--space-2); margin: 0; padding: 0; list-style: none; }
.slot { display: grid; gap: var(--space-2); min-width: 0; }
.slot > .slots { padding-left: var(--space-3); border-left: 2px solid var(--border); }
.line { display: grid; grid-template-columns: minmax(6rem, 1fr) 9rem minmax(0, 2fr) minmax(0, 1.4fr) auto auto; align-items: center; gap: var(--space-2); }
.name { min-width: 0; font: var(--text-sm) / 1.4 var(--font-mono, monospace); overflow-wrap: anywhere; }
.required { display: inline-flex; align-items: center; gap: var(--space-1); min-height: 2rem; color: var(--text-dim); font-size: var(--text-sm); white-space: nowrap; }
.options { max-width: 28rem; }
@media (max-width: 760px) {
  .line { grid-template-columns: minmax(0, 1fr) auto auto; padding-bottom: var(--space-2); }
  .type { grid-column: 1 / -1; grid-row: 2; }
  .asks { grid-column: 1 / -1; grid-row: 3; }
  .sample { grid-column: 1 / -1; grid-row: 4; }
  .sample.none { display: none; }
}
</style>
