<script setup lang="ts">
/**
 * One choice of a few as a config row (`v-model` is the chosen value), each option with a line saying what it does.
 * `look`: `segmented` (side by side), `select` (a dropdown), `cards` (each option with its line, to read before
 * choosing); `auto` is segmented for up to three short options, else a select. The chosen option's line shows under it.
 */
import { computed, useId } from 'vue';
import type { ConfigOption } from './config-kit.ts';
import { useConfigParts } from './config-parts.ts';
import ConfigField from './ConfigField.vue';

const props = withDefaults(defineProps<{ label: string; help?: string; problem?: string; options: readonly ConfigOption[]; look?: 'auto' | 'segmented' | 'select' | 'cards'; testid?: string }>(), {
  help: '', problem: '', look: 'auto', testid: 'config-choice',
});
const chosen = defineModel<string>({ required: true });
const { Segmented, Select } = useConfigParts();
const name = useId();

const drawn = computed(() => (props.look !== 'auto' ? props.look : props.options.length <= 3 && props.options.every((o) => o.label.length <= 14) ? 'segmented' : 'select'));
const about = computed(() => props.options.find((o) => o.value === chosen.value)?.about ?? '');
const plain = computed(() => props.options.map((o) => ({ value: o.value, label: o.label })));
</script>

<template>
  <ConfigField :label="label" :help="help" :problem="problem" :stack="drawn === 'cards'" :testid="testid">
    <div v-if="drawn === 'cards'" class="cards" role="radiogroup" :aria-label="label">
      <label v-for="option in options" :key="option.value" class="card" :class="{ on: option.value === chosen }" :data-choice="option.value">
        <input v-model="chosen" class="radio" type="radio" :name="name" :value="option.value">
        <span class="words"><span class="option">{{ option.label }}</span><span v-if="option.about" class="about">{{ option.about }}</span></span>
      </label>
    </div>
    <template v-else>
      <component :is="Segmented" v-if="drawn === 'segmented'" v-model="chosen" :options="plain" :label="label" />
      <component :is="Select" v-else v-model="chosen" :options="plain" :label="label" hide-label />
      <p v-if="about !== ''" class="chosen">{{ about }}</p>
    </template>
  </ConfigField>
</template>

<style scoped>
.cards { display: grid; gap: var(--space-2); grid-template-columns: repeat(auto-fit, minmax(min(100%, 12rem), 1fr)); }
.card { display: flex; align-items: flex-start; gap: var(--space-2); padding: var(--space-3); border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface); cursor: pointer; }
.card:hover { border-color: var(--border-strong); }
.card.on { border-color: var(--accent); background: var(--accent-soft); }
.card:focus-within { box-shadow: var(--ring); }
.radio { flex: none; margin: 3px 0 0; accent-color: var(--accent); }
.words { display: grid; gap: 2px; min-width: 0; }
.option { font-weight: var(--weight-medium); }
.about, .chosen { color: var(--text-dim); font-size: var(--text-sm); }
.chosen { margin: 0; }
</style>
