<script setup lang="ts">
/**
 * Settings › Hub: "Show people which model a chat uses": everyone (the default), everyone but chosen people and groups,
 * or admins only. Admins always see model names. The hub enforces it: someone it hides model names from gets them
 * blank from every read (the chat's model, an answer's models, run details and the run tree, subagent cards).
 */
import { ActorId, type ModelVisibilityWho } from '@fnloom/core';
import { computed, onMounted } from 'vue';
import { useStores } from '../state/stores.ts';
import { UiBanner, UiCard, UiPicker, UiSelect } from '../ui/index.ts';
import { usePickerSources } from './pickers/sources.ts';

const { modelVisibility, toasts } = useStores();
const people = usePickerSources().people();
onMounted(() => { void modelVisibility.load(); });

const OPTIONS: readonly { value: ModelVisibilityWho; label: string }[] = [
  { value: 'everyone', label: 'Everyone' },
  { value: 'except', label: 'Everyone except chosen people and groups' },
  { value: 'admins', label: 'Admins only' },
];

function save(who: ModelVisibilityWho, except: readonly ActorId[]): void {
  void modelVisibility.set({ who, except: [...except] }).then((outcome) => { if (outcome.ok) { toasts.ok('Saved'); } });
}

const who = computed({
  get: () => modelVisibility.value.value.who,
  set: (next: ModelVisibilityWho) => { save(next, modelVisibility.value.value.except); },
});
const except = computed({
  get: (): readonly string[] => modelVisibility.value.value.except,
  set: (next: readonly string[]) => { save('except', next.flatMap((value) => { const read = ActorId.safeParse(value); return read.success ? [read.data] : []; })); },
});
</script>

<template>
  <UiCard
    title="Show people which model a chat uses"
    subtitle="The model in a chat's status bar, on each answer, in run details and on subagent cards. Admins always see it; anyone it's hidden from gets no model names from the hub."
    data-testid="model-visibility-card"
  >
    <UiSelect v-model="who" :options="OPTIONS" label="Who sees it" :disabled="modelVisibility.saving.busy.value" data-testid="model-visibility" />
    <UiPicker
      v-if="who === 'except'" v-model="except" :source="people" label="Hidden from" placeholder="Add people or groups" :code="false"
      :disabled="modelVisibility.saving.busy.value" testid="model-visibility-except"
    />
    <UiBanner v-if="modelVisibility.saving.problem.value !== ''" tone="danger">{{ modelVisibility.saving.problem.value }}</UiBanner>
  </UiCard>
</template>
