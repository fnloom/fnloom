<script setup lang="ts">
/**
 * Change a limit: a number in the unit a person types (minutes, dollars, steps), the limit now and where it came from,
 * the range it may take (up to the ceiling an admin set, or "no ceiling"), and for a chat's turn limits "Just this once" or "From now on" (the chat keeps
 * it). Saving offers to carry on right away ("Save and continue"), so nothing has to be typed again.
 */
import { limitEnvSetting, limitInfo, type LimitHit } from '@fnloom/core';
import { computed, ref, watch } from 'vue';
import { UiButton, UiDialog, UiInput, UiSegmented } from '../../../ui/index.ts';
import { ceilingText, limitFromText, limitInput, moreOf, type LimitChoice } from '../../logic/limits.ts';

const props = withDefaults(defineProps<{ limit: LimitHit; busy?: boolean; /** Carrying on makes sense (it stopped); a running one just goes on. */ stopped?: boolean }>(), { busy: false, stopped: true });
const emit = defineEmits<{ apply: [choice: LimitChoice] }>();
const open = defineModel<boolean>('open', { required: true });

const info = computed(() => limitInfo(props.limit.kind));
const input = computed(() => limitInput(props.limit.unit));
const typed = ref('');
const scope = ref<'once' | 'always'>('once');
/** Only a chat's turn limits can be kept from now on. */
const keepable = computed(() => props.limit.kind === 'turn-time' || props.limit.kind === 'turn-cost' || props.limit.kind === 'turn-steps');

watch(open, (now) => {
  if (!now) { return; }
  typed.value = String(round(moreOf(props.limit) / input.value.scale));
  scope.value = 'once';
}, { immediate: true });

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

/** The value typed, in the limit's own unit; undefined when it isn't a number in range. */
const value = computed(() => {
  const number = Number(typed.value);
  if (!Number.isFinite(number) || number < input.value.min) { return undefined; }
  const raw = number * input.value.scale;
  return props.limit.max !== undefined && raw > props.limit.max ? undefined : raw;
});
const range = computed(() => {
  // the limit in force with where it came from, and the ceiling over it ("no ceiling" unless an admin set one)
  const now = `Now ${limitFromText(props.limit.value, props.limit.unit, props.limit.from, limitEnvSetting(props.limit.kind))}`;
  const ceiling = ceilingText(props.limit.max, props.limit.unit);
  return props.limit.max === undefined ? `${now}; no ceiling.` : `${now}; you can raise it ${ceiling}.`;
});
const problem = computed(() => (typed.value !== '' && value.value === undefined ? (props.limit.max === undefined ? 'Give a number above zero.' : `Give a number up to ${String(round(props.limit.max / input.value.scale))}.`) : ''));

function apply(carryOn: boolean): void {
  if (value.value === undefined) { return; }
  emit('apply', { value: value.value, for: keepable.value ? scope.value : 'once', carryOn });
  open.value = false;
}
</script>

<template>
  <UiDialog v-model:open="open" :title="`Change the ${info.label}`" :description="range" width="420px">
    <div class="form" data-testid="limit-dialog">
      <UiInput v-model="typed" type="number" :label="`New limit (${input.suffix})`" :error="problem" autofocus data-testid="limit-value" @enter="apply(stopped)" />
      <UiSegmented
        v-if="keepable" v-model="scope" label="For how long"
        :options="[{ value: 'once', label: 'Just this once' }, { value: 'always', label: 'From now on' }]"
      />
      <p v-if="keepable && scope === 'always'" class="hint">This chat keeps it for every message from now on.</p>
    </div>
    <template #footer>
      <UiButton variant="ghost" :disabled="busy || value === undefined" data-testid="limit-save" @click="apply(false)">Save</UiButton>
      <UiButton v-if="stopped" variant="primary" icon="play" :disabled="busy || value === undefined" data-testid="limit-save-continue" @click="apply(true)">Save and continue</UiButton>
    </template>
  </UiDialog>
</template>

<style scoped>
.form { display: grid; gap: var(--space-3); }
.hint { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
</style>
