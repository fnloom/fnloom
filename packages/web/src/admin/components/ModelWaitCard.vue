<script setup lang="ts">
/**
 * Settings › Hub (admins): waiting on models. A chat model call that sends nothing (no word, no reasoning) for the
 * first-answer wait, or stops sending for the gap, is stopped and its step tried again, at most the tries set; the chat
 * says so, and once the tries are spent the answer fails saying the model didn't answer. Meanwhile, after the note's
 * time, the chat says what a call waits on instead of only "Working…". Each field is seconds; 0 turns it off; blank
 * uses the hub's default, shown under it. A value that isn't a whole number in range is refused, never saved.
 */
import { MAX_MODEL_STALL_RETRIES, MAX_MODEL_WAIT_SECONDS, ModelWaitSetting, type ModelWaitEffective } from '@fnloom/core';
import { computed, onMounted, ref, watch } from 'vue';
import { useStores } from '../../state/stores.ts';
import { UiBanner, UiButton, UiCard, UiInput } from '../../ui/index.ts';

const { admin, toasts } = useStores();
const store = admin.modelWait;
const view = computed(() => store.setting.value.value);
const FIELDS = ['firstToken', 'gap', 'retries', 'note'] as const;
type Field = (typeof FIELDS)[number];

/** The form, as typed: blank is the hub's default. */
const form = ref<Record<Field, string>>({ firstToken: '', gap: '', retries: '', note: '' });
/** A field's most. */
const most = (field: Field): number => (field === 'retries' ? MAX_MODEL_STALL_RETRIES : MAX_MODEL_WAIT_SECONDS);
/** A typed field: blank is unset, a whole number in range is the value, anything else is a problem (null). */
function read(field: Field): number | undefined | null {
  const text = form.value[field].trim();
  if (text === '') return undefined;
  const value = Number(text);
  return Number.isInteger(value) && value >= 0 && value <= most(field) ? value : null;
}
const problem = (field: Field): string => (read(field) === null ? `A whole number from 0 to ${String(most(field))}, or blank for the default.` : '');
const draft = computed(() => {
  const out: Partial<Record<Field, number>> = {};
  for (const field of FIELDS) {
    const value = read(field);
    if (value === null) return undefined;
    if (value !== undefined) out[field] = value;
  }
  const parsed = ModelWaitSetting.safeParse(out);
  return parsed.success ? parsed.data : undefined;
});
const dirty = computed(() => view.value !== undefined && draft.value !== undefined && JSON.stringify(draft.value) !== JSON.stringify(view.value.value));

/** A default in words: "120 s", "off", "1 try". */
function defaultText(field: Field, defaults: ModelWaitEffective | undefined): string {
  if (defaults === undefined) return '';
  const value = defaults[field];
  if (field === 'retries') return `Default: ${String(value)} ${value === 1 ? 'try' : 'tries'}.`;
  return value === 0 ? 'Default: off.' : `Default: ${String(value)} s.`;
}

watch(view, (value) => {
  if (value === undefined) return;
  form.value = {
    firstToken: value.value.firstToken === undefined ? '' : String(value.value.firstToken),
    gap: value.value.gap === undefined ? '' : String(value.value.gap),
    retries: value.value.retries === undefined ? '' : String(value.value.retries),
    note: value.value.note === undefined ? '' : String(value.value.note),
  };
}, { immediate: true });

onMounted(() => { void store.load(); });

async function save(): Promise<void> {
  if (draft.value === undefined) return;
  const done = await store.set(draft.value);
  if (done.ok) toasts.ok('Saved waiting on models'); else toasts.error(done.problem);
}
</script>

<template>
  <UiCard
    title="Waiting on models" data-testid="model-wait-card"
    subtitle="A model that sends nothing for too long has its call stopped and tried again, and the chat says so; once the tries are spent the answer stops, saying the model didn't answer. Until then, the chat says what it is waiting on. Seconds; 0 turns a wait off; blank uses the default."
  >
    <UiBanner v-if="store.setting.problem.value !== ''" tone="danger">{{ store.setting.problem.value }}</UiBanner>
    <div class="fields">
      <UiInput
        v-model="form.firstToken" label="First answer within" type="number" :hint="`Seconds a call may send nothing at all. ${defaultText('firstToken', view?.defaults)}`"
        :error="problem('firstToken')" data-testid="model-wait-first"
      />
      <UiInput
        v-model="form.gap" label="Quiet for at most" type="number" :hint="`Seconds an answer may stop part way. ${defaultText('gap', view?.defaults)}`"
        :error="problem('gap')" data-testid="model-wait-gap"
      />
      <UiInput
        v-model="form.retries" label="Tries again" type="number" :hint="`Times a quiet call is tried again. ${defaultText('retries', view?.defaults)}`"
        :error="problem('retries')" data-testid="model-wait-retries"
      />
      <UiInput
        v-model="form.note" label="Say what it waits on after" type="number" :hint="`Seconds before the chat says so. ${defaultText('note', view?.defaults)}`"
        :error="problem('note')" data-testid="model-wait-note"
      />
    </div>
    <template #footer>
      <UiButton variant="primary" :disabled="!dirty" :loading="store.save.busy.value" data-testid="save-model-wait" @click="save">Save</UiButton>
    </template>
  </UiCard>
</template>

<style scoped>
.fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); align-items: start; gap: var(--space-3); }
</style>
