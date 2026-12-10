<script setup lang="ts">
/**
 * Settings › Hub: "Show people their own spending", what people who aren't admins see of what models cost: nothing,
 * their own spend (their chats' totals and their spending), or that and the budgets that apply to them. Admins always
 * see everything.
 */
import type { SpendingVisibility } from '@fnloom/core';
import { computed, onMounted } from 'vue';
import { useStores } from '../../state/stores.ts';
import { UiBanner, UiCard, UiSelect } from '../../ui/index.ts';

const { spending, toasts } = useStores();
onMounted(() => { void spending.load(); });

const OPTIONS: readonly { value: SpendingVisibility; label: string }[] = [
  { value: 'off', label: 'Off: no cost figures for people' },
  { value: 'own', label: 'Their own spend only' },
  { value: 'own-and-limits', label: 'Their own spend and their limits' },
];
const value = computed({
  get: () => spending.visibility.value,
  set: (next: SpendingVisibility) => { void spending.set(next).then((outcome) => { if (outcome.ok) { toasts.ok('Saved'); } }); },
});
</script>

<template>
  <UiCard title="Show people their own spending" subtitle="What people who aren't admins see of what models cost. Admins always see every figure, by provider, model, person and chat." data-testid="spending-visibility-card">
    <UiSelect v-model="value" :options="OPTIONS" label="People see" :disabled="spending.saving.busy.value" data-testid="spending-visibility" />
    <UiBanner v-if="spending.saving.problem.value !== ''" tone="danger">{{ spending.saving.problem.value }}</UiBanner>
  </UiCard>
</template>
