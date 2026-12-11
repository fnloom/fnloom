<script setup lang="ts">
/**
 * Settings › Hub: the hub's default time zone, for admins. It is used for people whose browser hasn't reported their
 * zone yet and for work with no person behind it (a system's own runs, update quiet hours); a person's own zone always
 * wins for their work. Saving applies at once; "Use FNLOOM_TIME_ZONE" (or "Use the computer's") clears the setting.
 */
import { computed, onMounted, ref, watch } from 'vue';
import { useStores } from '../state/stores.ts';
import { ZONE_SOURCE_WORDS } from '../state/identity.ts';
import { UiBanner, UiButton, UiCard, UiSelect } from '../ui/index.ts';

const { identity, toasts } = useStores();
onMounted(() => { void identity.loadZone(); });

const view = computed(() => identity.zone.value);
const draft = ref('');
watch(view, (now) => { draft.value = now?.timeZone ?? ''; }, { immediate: true });

/** Every zone the browser knows, with the one in use, the env's and the machine's first. */
const zones = computed(() => {
  const known = typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [];
  const first = [view.value?.timeZone, view.value?.env, view.value?.machine].filter((zone): zone is string => zone !== undefined && zone !== '');
  return [...new Set([...first, 'UTC', ...known])].map((zone) => ({ value: zone, label: zone.replaceAll('_', ' ') }));
});
/** The time now in the chosen zone. */
const sample = computed(() => {
  if (draft.value === '') { return ''; }
  try {
    return new Intl.DateTimeFormat(undefined, { timeZone: draft.value, weekday: 'long', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(new Date());
  } catch {
    return '';
  }
});
const resetLabel = computed(() => (view.value?.env === undefined ? 'Use the computer’s zone' : 'Use FNLOOM_TIME_ZONE'));

async function save(timeZone: string | null): Promise<void> {
  const outcome = await identity.setZone(timeZone);
  if (outcome.ok) { toasts.ok(timeZone === null ? 'Back to the default zone' : 'Hub time zone saved'); }
}
</script>

<template>
  <UiCard
    title="Hub time zone"
    subtitle="For people whose browser hasn't told the hub their zone yet, and for work with no person behind it, such as a system's own runs. A person's own zone always wins for their work."
    data-testid="hub-time-zone-card"
  >
    <div class="stack">
      <UiSelect
        v-model="draft" :options="zones" label="Time zone" :disabled="view === undefined || identity.zoneSaving.busy.value"
        :hint="view === undefined ? '' : ZONE_SOURCE_WORDS[view.source]" data-testid="hub-time-zone"
      />
      <p v-if="sample !== ''" class="dim" data-testid="hub-time-zone-now">Now there: {{ sample }}</p>
      <UiBanner v-if="identity.zoneSaving.problem.value !== ''" tone="danger">{{ identity.zoneSaving.problem.value }}</UiBanner>
    </div>
    <template #footer>
      <UiButton
        icon="check" variant="primary" :loading="identity.zoneSaving.busy.value" :disabled="view === undefined || draft === '' || (draft === view.timeZone && view.source === 'setting')"
        data-testid="hub-time-zone-save" @click="save(draft)"
      >
        Save
      </UiButton>
      <UiButton v-if="view?.source === 'setting'" variant="ghost" :disabled="identity.zoneSaving.busy.value" data-testid="hub-time-zone-reset" @click="save(null)">
        {{ resetLabel }}
      </UiButton>
    </template>
  </UiCard>
</template>

<style scoped>
.stack { display: flex; flex-direction: column; gap: var(--space-3); }
.dim { color: var(--text-dim); margin: 0; }
</style>
