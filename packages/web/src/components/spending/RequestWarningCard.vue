<script setup lang="ts">
/**
 * Settings › Hub: "Warn before costly requests", the request cost warning's threshold (`core/request-warning.ts`).
 * While someone writes in a chat and the hub estimates that sending it would cost more than this for one model
 * request, a quiet line above the message box says so. Blank: no warning (the default). People shown no spending get
 * the warning without any figure.
 */
import { formatCost, parseThreshold } from '@fnloom/core';
import { computed, onMounted, ref, watch } from 'vue';
import { useStores } from '../../state/stores.ts';
import { UiBanner, UiButton, UiCard, UiInput } from '../../ui/index.ts';

const { spending, toasts } = useStores();
onMounted(() => { void spending.loadWarning(); });

const saved = computed(() => spending.warning.value?.value.threshold);
const draft = ref('');
const error = ref('');
watch(saved, (threshold) => { draft.value = threshold === undefined ? '' : String(threshold); error.value = ''; }, { immediate: true });
const changed = computed(() => { const parsed = parseThreshold(draft.value); return !parsed.ok || parsed.value !== saved.value; });
const hint = computed(() => (saved.value === undefined ? 'Off: blank means no warning.' : `On: warns above ${formatCost(saved.value)} a request. Blank turns it off.`));

async function save(): Promise<void> {
  const parsed = parseThreshold(draft.value);
  error.value = parsed.ok ? '' : parsed.problem;
  if (!parsed.ok) { return; }
  const outcome = await spending.setWarning(parsed.value === undefined ? {} : { threshold: parsed.value });
  if (outcome.ok) { toasts.ok(parsed.value === undefined ? 'Warning turned off' : 'Saved'); }
}
</script>

<template>
  <UiCard
    title="Warn before costly requests"
    subtitle="While someone writes in a chat, a quiet line above the message box says when sending it may cost more than this for one model request. Estimated from the chat's last request, its model's prices and the prompt cache; models chosen per call or without prices give no warning."
    data-testid="request-warning-card"
  >
    <form class="form" novalidate @submit.prevent="save">
      <UiInput
        v-model="draft" label="Warn above, per request ($)" name="request-warning" type="text" placeholder="No warning" :error="error" :hint="hint"
        data-testid="request-warning-input"
      />
      <div class="actions">
        <UiButton type="submit" variant="primary" :loading="spending.savingWarning.busy.value" :disabled="!changed" data-testid="request-warning-save">Save</UiButton>
      </div>
    </form>
    <UiBanner v-if="spending.savingWarning.problem.value !== ''" tone="danger">{{ spending.savingWarning.problem.value }}</UiBanner>
  </UiCard>
</template>

<style scoped>
.form { display: grid; gap: var(--space-3); }
.actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }
</style>
