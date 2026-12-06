<script setup lang="ts">
/**
 * Settings › Hub (admins): chat suggestions. When an agent's turn ends, a model reads the end of the conversation and
 * offers a few short next messages: one shows in the message box (Enter sends it, Tab fills it in), several show as
 * buttons under the answer. The admin switches it on, sets at most how many (0 offers none) and how many characters of
 * the conversation the model reads; the model is the Chat suggestions role's (Models › Roles), else the Chat role's.
 */
import { CHAT_SUGGESTIONS_DEFAULT, ChatSuggestionsSetting, MAX_CHAT_SUGGESTIONS } from '@fnloom/core';
import { computed, onMounted, ref, watch } from 'vue';
import { RouterLink } from 'vue-router';
import { links } from '../../app/routes.ts';
import { useStores } from '../../state/stores.ts';
import { UiBanner, UiButton, UiCard, UiInput, UiSwitch } from '../../ui/index.ts';
import { resolvedText } from '../logic/roles.ts';

const { admin, toasts } = useStores();
const store = admin.chatSuggestions;
const saved = computed(() => store.setting.value.value?.value);
const role = computed(() => admin.roles.role('chat_suggest'));

/** The form, as typed. */
const form = ref({ enabled: CHAT_SUGGESTIONS_DEFAULT.enabled, count: String(CHAT_SUGGESTIONS_DEFAULT.count), chars: String(CHAT_SUGGESTIONS_DEFAULT.chars) });
const draft = computed(() => ChatSuggestionsSetting.safeParse({ enabled: form.value.enabled, count: Number(form.value.count), chars: Number(form.value.chars) }));
const dirty = computed(() => saved.value !== undefined && draft.value.success && JSON.stringify(draft.value.data) !== JSON.stringify(saved.value));
const countProblem = computed(() => (Number.isInteger(Number(form.value.count)) && Number(form.value.count) >= 0 && Number(form.value.count) <= MAX_CHAT_SUGGESTIONS ? '' : `A whole number from 0 to ${MAX_CHAT_SUGGESTIONS}.`));
const charsProblem = computed(() => (Number.isInteger(Number(form.value.chars)) && Number(form.value.chars) >= 256 && Number(form.value.chars) <= 65_536 ? '' : 'A whole number from 256 to 65536.'));
/** The model in words: the role's, or the Chat role's it borrows. */
const modelText = computed(() => (role.value === undefined ? 'Loading…' : resolvedText(role.value)).replace(/\.$/, ''));

watch(saved, (value) => {
  if (value !== undefined) form.value = { enabled: value.enabled, count: String(value.count), chars: String(value.chars) };
}, { immediate: true });

onMounted(() => { void store.load(); void admin.roles.loadRoles(true); });

async function save(): Promise<void> {
  if (!draft.value.success) return;
  const done = await store.set(draft.value.data);
  if (done.ok) toasts.ok('Saved chat suggestions'); else toasts.error(done.problem);
}
</script>

<template>
  <UiCard
    title="Chat suggestions" data-testid="chat-suggestions-card"
    subtitle="When an agent answers, offer a few short messages the person might send next. One shows in the message box (Enter sends it, Tab fills it in); several show as buttons under the answer. Not offered in chats shared with other people."
  >
    <UiBanner v-if="store.setting.problem.value !== ''" tone="danger">{{ store.setting.problem.value }}</UiBanner>
    <UiSwitch v-model="form.enabled" label="Offer chat suggestions" :disabled="saved === undefined" data-testid="chat-suggestions-switch" />
    <div class="fields">
      <UiInput v-model="form.count" label="At most" type="number" hint="Suggestions per answer. 0 offers none." :error="countProblem" data-testid="chat-suggestions-count" />
      <UiInput v-model="form.chars" label="Reads (characters)" type="number" hint="How much of the end of the conversation the model reads." :error="charsProblem" data-testid="chat-suggestions-chars" />
    </div>
    <p class="model" data-testid="chat-suggestions-model">
      Model: {{ modelText }}.
      <RouterLink :to="links.models('roles', { role: 'chat_suggest' })">Change it in Models › Roles</RouterLink>
    </p>
    <template #footer>
      <UiButton variant="primary" :disabled="!dirty" :loading="store.save.busy.value" data-testid="save-chat-suggestions" @click="save">Save</UiButton>
    </template>
  </UiCard>
</template>

<style scoped>
.fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); align-items: start; gap: var(--space-3); margin-top: var(--space-3); }
.model { margin: var(--space-3) 0 0; color: var(--text-dim); font-size: var(--text-sm); overflow-wrap: anywhere; }
</style>
