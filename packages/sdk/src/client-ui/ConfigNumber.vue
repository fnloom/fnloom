<script setup lang="ts">
/**
 * A number as a config row (`v-model`, undefined for the default): a plain count with its `suffix` ("copies"), a
 * duration stored in milliseconds or a size stored in bytes, typed in a unit people read (seconds, minutes; MB, GB)
 * picked beside it. `fallback` is what applies when it is left blank, shown as the placeholder and in words; `min`
 * and `max` (stored units) are checked as it is typed.
 */
import { computed, ref, watch } from 'vue';
import { bestUnit, DURATION_UNITS, SIZE_UNITS, storedOf, unitWords, type ConfigUnit } from './config-kit.ts';
import { useConfigParts } from './config-parts.ts';
import ConfigField from './ConfigField.vue';

const props = withDefaults(defineProps<{
  label: string; help?: string; problem?: string; kind?: 'number' | 'duration' | 'size'; units?: readonly ConfigUnit[] | undefined; unit?: string; suffix?: string;
  fallback?: number | undefined; min?: number | undefined; max?: number | undefined; whole?: boolean; testid?: string;
}>(), { help: '', problem: '', kind: 'number', units: undefined, unit: '', suffix: '', fallback: undefined, min: undefined, max: undefined, whole: true, testid: 'config-number' });
const value = defineModel<number | undefined>({ required: true });
const { Input, Select } = useConfigParts();

const PLAIN: readonly ConfigUnit[] = [{ value: '', label: '', factor: 1 }];
const units = computed(() => props.units ?? (props.kind === 'duration' ? DURATION_UNITS : props.kind === 'size' ? SIZE_UNITS : PLAIN));
const pick = (stored: number | undefined): ConfigUnit => units.value.find((u) => u.value === props.unit && (stored === undefined || stored === 0)) ?? bestUnit(stored ?? props.fallback, units.value);
const shown = ref<ConfigUnit>(pick(value.value));
const text = ref(value.value === undefined ? '' : String(value.value / shown.value.factor));
// a value set from outside (a reset, another draft) is shown in its best unit
watch(value, (next) => {
  if (next === storedOf(text.value, shown.value, props.whole)) { return; }
  shown.value = pick(next);
  text.value = next === undefined ? '' : String(next / shown.value.factor);
});

const words = (stored: number): string => (props.kind === 'number' ? `${String(stored)}${props.suffix === '' ? '' : ` ${props.suffix}`}` : unitWords(stored, units.value));
const own = computed((): string => {
  if (text.value.trim() === '') { return ''; }
  const stored = storedOf(text.value, shown.value, props.whole);
  if (stored === undefined) { return 'Type a number.'; }
  if (props.whole && props.kind === 'number' && !Number.isInteger(Number(text.value))) { return 'Type a whole number.'; }
  if (props.min !== undefined && stored < props.min) { return `At least ${words(props.min)}.`; }
  if (props.max !== undefined && stored > props.max) { return `At most ${words(props.max)}.`; }
  return '';
});
function type(next: string): void {
  text.value = next;
  value.value = storedOf(next, shown.value, props.whole);
}
const unitChoice = computed({
  get: () => shown.value.value,
  set: (next: string) => {
    const found = units.value.find((u) => u.value === next);
    if (found === undefined) { return; }
    shown.value = found;
    value.value = storedOf(text.value, found, props.whole);
  },
});
const options = computed(() => units.value.map((u) => ({ value: u.value, label: u.label })));
const placeholder = computed(() => (props.fallback === undefined ? '' : String(props.fallback / shown.value.factor)));
const fallbackLine = computed(() => (props.fallback === undefined ? '' : `Left blank: ${words(props.fallback)}.`));
</script>

<template>
  <ConfigField :label="label" :help="help" :problem="own === '' ? problem : own" :testid="testid">
    <div class="amount">
      <component :is="Input" :model-value="text" :label="label" hide-label type="number" :placeholder="placeholder" data-testid="number-input" @update:model-value="type" />
      <component :is="Select" v-if="units.length > 1" v-model="unitChoice" :options="options" :label="`${label}: unit`" hide-label data-testid="number-unit" />
      <span v-else-if="suffix !== ''" class="suffix">{{ suffix }}</span>
    </div>
    <p v-if="fallbackLine !== ''" class="fallback">{{ fallbackLine }}</p>
  </ConfigField>
</template>

<style scoped>
.amount { display: grid; grid-template-columns: minmax(0, 1fr) minmax(7rem, auto); gap: var(--space-2); align-items: center; }
.amount > :only-child { grid-column: 1 / -1; }
.suffix { color: var(--text-dim); font-size: var(--text-sm); }
.fallback { margin: 0; color: var(--text-faint); font-size: var(--text-xs); }
</style>
