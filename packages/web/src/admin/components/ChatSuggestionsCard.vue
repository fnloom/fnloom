<script setup lang="ts">
/**
 * Settings › Hub (admins): chat suggestions. When an agent's turn ends, a model reads the end of the conversation and
 * offers a few short next messages: one shows in the message box (Enter sends it, Tab fills it in), several show as
 * buttons under the answer. The admin switches it on, sets at most how many (0 offers none) and how many characters of
 * the conversation the model reads; the model is the Chat suggestions role's (Models › Roles), else the Chat role's.
 * Each finished agent turn makes one extra model call, which the card says. An empty field is refused, never saved as 0.
 */
import { CHAT_SUGGESTIONS_DEFAULT, ChatSuggestionsSetting, MAX_CHAT_SUGGESTIONS, MAX_CHAT_SUGGESTIONS_READ, MIN_CHAT_SUGGESTIONS_READ } from '@fnloom/core';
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
/** A typed whole number from `min` to `max`; an empty or blank field is none (never 0). */
function wholeIn(typed: string | number, min: number, max: number): number | undefined {
  const text = String(typed).trim();
  const value = Number(text);
  return text !== '' && Number.isInteger(value) && value >= min && value <= max ? value : undefined;
}
const count = computed(() => wholeIn(form.value.count, 0, MAX_CHAT_SUGGESTIONS));
const chars = computed(() => wholeIn(form.value.chars, MIN_CHAT_SUGGESTIONS_READ, MAX_CHAT_SUGGESTIONS_READ));
const draft = computed(() => ChatSuggestionsSetting.safeParse({ enabled: form.value.enabled, count: count.value, chars: chars.value }));
const dirty = computed(() => saved.value !== undefined && draft.value.success && JSON.stringify(draft.value.data) !== JSON.stringify(saved.value));
const countProblem = computed(() => (count.value !== undefined ? '' : `A whole number from 0 to ${MAX_CHAT_SUGGESTIONS}.`));
const charsProblem = computed(() => (chars.value !== undefined ? '' : `A whole number from ${MIN_CHAT_SUGGESTIONS_READ} to ${MAX_CHAT_SUGGESTIONS_READ}.`));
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
    subtitle="When an agent answers, offer a few short messages the person might send next. One shows in the message box (Enter sends it, Tab fills it in); several show as buttons under the answer. Each agent answer that finishes makes one extra model call, counted in the person's spend. Not offered in chats shared with other people."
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
