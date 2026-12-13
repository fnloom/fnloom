<script setup lang="ts">
/**
 * Admin › Limits › Data query: the hub data query's limits. How long one query may run, how many rows one may be
 * estimated to read before it is refused, and how many characters a `types` answer may take (a call may ask for fewer,
 * never more). An empty field is its default.
 */
import { RecordsQuerySettings } from '@fnloom/core';
import { computed, onMounted, ref, watch } from 'vue';
import { useStores } from '../../state/stores.ts';
import { UiBanner, UiButton, UiCard, UiInput } from '../../ui/index.ts';

const { admin, toasts } = useStores();
const store = admin.dataQuery;
const view = computed(() => store.view.value.value);

/** The form as typed: empty is the default. */
const form = ref({ timeLimit: '', costLimit: '', typesBudget: '' });
const draft = computed(() => {
  const value = (text: string): number | undefined => (text.trim() === '' ? undefined : Number(text));
  const timeLimit = value(form.value.timeLimit);
  const costLimit = value(form.value.costLimit);
  const typesBudget = value(form.value.typesBudget);
  return RecordsQuerySettings.safeParse({
    ...(timeLimit === undefined ? {} : { timeLimit }), ...(costLimit === undefined ? {} : { costLimit }), ...(typesBudget === undefined ? {} : { typesBudget }),
  });
});
const dirty = computed(() => view.value !== undefined && draft.value.success && JSON.stringify(draft.value.data) !== JSON.stringify(view.value.value));

watch(() => view.value?.value, (value) => {
  if (value === undefined) return;
  form.value = { timeLimit: value.timeLimit === undefined ? '' : String(value.timeLimit), costLimit: value.costLimit === undefined ? '' : String(value.costLimit), typesBudget: value.typesBudget === undefined ? '' : String(value.typesBudget) };
}, { immediate: true });

onMounted(() => { void store.load(); });

async function save(): Promise<void> {
  if (!draft.value.success) return;
  const done = await store.set(draft.value.data);
  if (done.ok) toasts.ok('Saved the data query limits'); else toasts.error(done.problem);
}
</script>

<template>
  <UiBanner v-if="store.view.problem.value !== ''" tone="danger">{{ store.view.problem.value }}</UiBanner>
  <UiCard title="Data query" subtitle="Queries over the hub's data and every query source: how long one may run, how much it may read, and how much a types answer may show." data-testid="data-query-limits">
    <div class="limits">
      <UiInput v-model="form.timeLimit" label="Time limit (seconds)" type="number" :hint="`A query running longer is stopped. ${view?.defaults.timeLimit ?? 10} when empty.`" data-testid="data-query-time" />
      <UiInput v-model="form.costLimit" label="Most rows read" type="number" :hint="`A query estimated to read more is refused before it runs. ${view?.defaults.costLimit ?? 1000000} when empty.`" data-testid="data-query-cost" />
      <UiInput v-model="form.typesBudget" label="Types answer (characters)" type="number" :hint="`The most a types answer shows; a call may ask for less. ${view?.defaults.typesBudget ?? 50000} when empty.`" data-testid="data-query-budget" />
    </div>
    <p v-if="!draft.success" class="problem" role="alert">Time: 1 to 300 seconds. Rows: at least 1,000. Characters: 1,000 to 1,000,000.</p>
    <template #footer>
      <UiButton variant="primary" :disabled="!dirty" :loading="store.save.busy.value" data-testid="save-data-query" @click="save">Save</UiButton>
    </template>
  </UiCard>
</template>

<style scoped>
.limits { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); align-items: start; gap: var(--space-3); }
.problem { margin: 0; color: var(--danger); font-size: var(--text-sm); }
</style>
