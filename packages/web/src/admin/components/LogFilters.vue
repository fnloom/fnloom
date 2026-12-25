<script setup lang="ts">
/** What a system's output is narrowed to: words, a level and up, and one instance of a system that has several. */
import { onBeforeUnmount, ref, watch } from 'vue';
import type { InstanceName } from '@fnloom/core';
import { UiInput, UiSelect } from '../../ui/index.ts';
import type { LogFilter } from '../state/system.ts';

/** How long typing pauses before the words are looked for (ms). */
const PAUSE = 300;

const model = defineModel<LogFilter>({ required: true });
const props = defineProps<{ instances: readonly InstanceName[] }>();

type Level = NonNullable<LogFilter['level']>;
const text = ref(model.value.text ?? '');
const level = ref<Level | ''>(model.value.level ?? '');
const instance = ref<InstanceName | ''>(model.value.instance ?? '');
const LEVELS = [
  { value: '', label: 'Every line' }, { value: 'info', label: 'Info and up' }, { value: 'warn', label: 'Warnings and errors' }, { value: 'error', label: 'Errors only' },
] as const satisfies ReadonlyArray<{ value: Level | ''; label: string }>;

let timer: ReturnType<typeof setTimeout> | undefined;
function apply(): void {
  clearTimeout(timer);
  const words = text.value.trim();
  model.value = {
    ...(words === '' ? {} : { text: words }), ...(level.value === '' ? {} : { level: level.value }), ...(instance.value === '' ? {} : { instance: instance.value }),
  };
}
watch(text, () => { clearTimeout(timer); timer = setTimeout(apply, PAUSE); });
watch([level, instance], apply);
onBeforeUnmount(() => { clearTimeout(timer); });
</script>

<template>
  <div class="log-filters" role="search" aria-label="Narrow the output">
    <UiInput v-model="text" class="words" type="search" icon="search" label="Search the output" hide-label placeholder="Search the output" data-testid="log-text" @enter="apply" />
    <UiSelect v-model="level" :options="LEVELS" label="Level" hide-label data-testid="log-level" />
    <UiSelect
      v-if="props.instances.length > 1" v-model="instance" :options="[{ value: '' as const, label: 'Every instance' }, ...props.instances.map((one) => ({ value: one, label: one }))]"
      label="Instance" hide-label data-testid="log-instance"
    />
  </div>
</template>

<style scoped>
.log-filters { display: flex; flex-wrap: wrap; gap: var(--space-2); align-items: center; }
.words { flex: 1 1 220px; min-width: 0; }
</style>
