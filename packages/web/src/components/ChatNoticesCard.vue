<script setup lang="ts">
/**
 * Settings › Notifications: whether chats may notify you (`hub/notify_me`): on (Inbox and devices), Inbox only, or
 * off; and quiet hours, in which your devices stay quiet while the Inbox still gets everything. Says so when an admin
 * has turned chat notifications off, or keeps them off devices.
 */
import { NotifyMePerson, type NotifyMeAllow } from '@fnloom/core';
import { computed, onMounted, ref, watch } from 'vue';
import { useStores } from '../state/stores.ts';
import { UiBanner, UiButton, UiCard, UiInput, UiSelect, UiSwitch } from '../ui/index.ts';

const { notices, toasts } = useStores();
const view = computed(() => notices.mine.value.value);

/** The choices, in words. */
const ALLOWS: ReadonlyArray<{ value: NotifyMeAllow; label: string }> = [
  { value: 'on', label: 'In the Inbox and on my devices' },
  { value: 'inbox', label: 'In the Inbox only' },
  { value: 'off', label: 'Off' },
];

const form = ref<{ allow: NotifyMeAllow; quiet: boolean; from: string; to: string }>({ allow: 'on', quiet: false, from: '22:00', to: '07:00' });
const draft = computed(() => NotifyMePerson.safeParse({ allow: form.value.allow, ...(form.value.quiet ? { quiet: { from: form.value.from, to: form.value.to } } : {}) }));
const dirty = computed(() => view.value !== undefined && draft.value.success && JSON.stringify(draft.value.data) !== JSON.stringify(view.value.value));
const timeProblem = computed(() => (form.value.quiet && !draft.value.success ? 'Times are HH:MM, such as 22:00.' : ''));

watch(view, (value) => {
  if (value === undefined) return;
  form.value = { allow: value.value.allow, quiet: value.value.quiet !== undefined, from: value.value.quiet?.from ?? '22:00', to: value.value.quiet?.to ?? '07:00' };
}, { immediate: true });

onMounted(() => { void notices.loadMine(); });

async function save(): Promise<void> {
  if (!draft.value.success) return;
  const done = await notices.setMine(draft.value.data);
  if (done.ok) toasts.ok('Saved'); else toasts.error(done.problem);
}
</script>

<template>
  <UiCard
    title="Chats" data-testid="chat-notices-card"
    subtitle="A chat's agent can notify you when you ask it to (“tell me when it's done”) or when something needs you. Its buttons and replies go back into the chat."
  >
    <UiBanner v-if="notices.mine.problem.value !== ''" tone="danger">{{ notices.mine.problem.value }}</UiBanner>
    <UiBanner v-if="view && !view.hub.enabled" tone="neutral" data-testid="chat-notices-off">An admin has turned chat notifications off on this hub.</UiBanner>
    <UiBanner v-else-if="view && !view.hub.device" tone="neutral" data-testid="chat-notices-inbox-only">An admin keeps chat notifications to the Inbox on this hub.</UiBanner>
    <UiSelect v-model="form.allow" :options="ALLOWS" label="Let chats notify me" :disabled="view === undefined" data-testid="chat-notices-allow" />
    <UiSwitch
      v-model="form.quiet" label="Quiet hours" :disabled="view === undefined || form.allow !== 'on'" data-testid="chat-notices-quiet"
      description="Your devices stay quiet in these hours, in your time zone; the Inbox still gets everything."
    />
    <div v-if="form.quiet && form.allow === 'on'" class="times">
      <UiInput v-model="form.from" label="From" placeholder="22:00" hint="HH:MM, 24-hour." :error="timeProblem" data-testid="chat-notices-from" />
      <UiInput v-model="form.to" label="To" placeholder="07:00" data-testid="chat-notices-to" />
    </div>
    <template #footer>
      <UiButton variant="primary" :disabled="!dirty" :loading="notices.savingMine.busy.value" data-testid="save-chat-notices" @click="save">Save</UiButton>
    </template>
  </UiCard>
</template>

<style scoped>
.times { display: grid; grid-template-columns: repeat(auto-fit, minmax(120px, 1fr)); gap: var(--space-3); margin-top: var(--space-3); }
</style>
