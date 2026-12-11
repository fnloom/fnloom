<script setup lang="ts">
/**
 * Settings › Hub (admins): chat notifications (`hub/notify_me`). Whether chats' agents may notify their people at all,
 * and only people in some groups when any are ticked; how many one chat may send an hour and one person may get a day;
 * whether they may reach devices (off: the Inbox only); whether people may answer them with buttons and replies, and for
 * how many hours an answer is taken; and the longest body. An empty number field is refused, never saved as 0.
 */
import { NOTIFY_ME_BODY_CAP, NotifyMeSettings, type ActorId } from '@fnloom/core';
import { computed, onMounted, ref, watch } from 'vue';
import { useCapabilities } from '../../extensions/inject.ts';
import { useStores } from '../../state/stores.ts';
import { UiBanner, UiButton, UiCard, UiInput, UiSwitch } from '../../ui/index.ts';

const { notices, admin, toasts } = useStores();
const saved = computed(() => notices.hub.value.value?.value);
const groupsOn = useCapabilities().can('groups.manage');
const groups = computed(() => admin.actors.options(['group']));

/** The form, as typed. */
const noGroups: ActorId[] = [];
const form = ref({ enabled: true, groups: noGroups, perChatHour: '5', perPersonDay: '20', device: true, answers: true, tokenHours: '24', bodyMax: '160' });
/** A typed whole number from `min` to `max`; an empty field is none (never 0). */
function wholeIn(typed: string | number, min: number, max: number): number | undefined {
  const text = String(typed).trim();
  const value = Number(text);
  return text !== '' && Number.isInteger(value) && value >= min && value <= max ? value : undefined;
}
const draft = computed(() => NotifyMeSettings.safeParse({
  enabled: form.value.enabled, groups: form.value.groups, device: form.value.device, answers: form.value.answers,
  perChatHour: wholeIn(form.value.perChatHour, 0, 1_000), perPersonDay: wholeIn(form.value.perPersonDay, 0, 10_000),
  tokenHours: wholeIn(form.value.tokenHours, 1, 24 * 14), bodyMax: wholeIn(form.value.bodyMax, 40, NOTIFY_ME_BODY_CAP),
}));
const dirty = computed(() => saved.value !== undefined && draft.value.success && JSON.stringify(draft.value.data) !== JSON.stringify(saved.value));
const problem = (typed: string, min: number, max: number) => (wholeIn(typed, min, max) === undefined ? `A whole number from ${String(min)} to ${String(max)}.` : '');

watch(saved, (value) => {
  if (value === undefined) return;
  form.value = {
    enabled: value.enabled, groups: [...value.groups], perChatHour: String(value.perChatHour), perPersonDay: String(value.perPersonDay), device: value.device,
    answers: value.answers, tokenHours: String(value.tokenHours), bodyMax: String(value.bodyMax),
  };
}, { immediate: true });

onMounted(() => { void notices.loadHub(); if (groupsOn.value) void admin.actors.load(); });

/** Tick or untick a group. */
function toggle(group: ActorId, on: boolean): void {
  form.value.groups = on ? [...new Set([...form.value.groups, group])] : form.value.groups.filter((id) => id !== group);
}

async function save(): Promise<void> {
  if (!draft.value.success) return;
  const done = await notices.setHub(draft.value.data);
  if (done.ok) toasts.ok('Saved chat notifications'); else toasts.error(done.problem);
}
</script>

<template>
  <UiCard
    title="Chat notifications" data-testid="notify-me-card"
    subtitle="A chat's agent can notify its own people (never anyone else) in their Inbox and on their devices, when they asked to hear or something needs them. Each person can also keep them to the Inbox, turn them off, or set quiet hours."
  >
    <UiBanner v-if="notices.hub.problem.value !== ''" tone="danger">{{ notices.hub.problem.value }}</UiBanner>
    <UiSwitch v-model="form.enabled" label="Let chats notify their people" :disabled="saved === undefined" data-testid="notify-me-enabled" />
    <template v-if="form.enabled">
      <div v-if="groupsOn && groups.length > 0" class="groups" data-testid="notify-me-groups">
        <p class="label">Only these groups <span class="dim">(none ticked: everyone)</span></p>
        <UiSwitch v-for="group in groups" :key="group.id" :model-value="form.groups.includes(group.id)" :label="group.name" @update:model-value="toggle(group.id, $event)" />
      </div>
      <div class="fields">
        <UiInput v-model="form.perChatHour" label="Per chat, an hour" type="number" hint="0: no limit." :error="problem(form.perChatHour, 0, 1000)" data-testid="notify-me-per-chat" />
        <UiInput v-model="form.perPersonDay" label="Per person, a day" type="number" hint="From all chats. 0: no limit." :error="problem(form.perPersonDay, 0, 10000)" data-testid="notify-me-per-person" />
        <UiInput v-model="form.bodyMax" label="Longest text" type="number" :hint="`Characters, 40 to ${NOTIFY_ME_BODY_CAP}.`" :error="problem(form.bodyMax, 40, NOTIFY_ME_BODY_CAP)" data-testid="notify-me-body" />
      </div>
      <UiSwitch v-model="form.device" label="Reach devices" description="Off: chat notifications go to the Inbox only." data-testid="notify-me-device" />
      <UiSwitch
        v-model="form.answers" label="Take answers" data-testid="notify-me-answers"
        description="Buttons and replies on a notification go back into the chat as the person's message. A button press carries a one-time code made for that notification and person."
      />
      <div v-if="form.answers" class="fields">
        <UiInput v-model="form.tokenHours" label="Answers taken for (hours)" type="number" :error="problem(form.tokenHours, 1, 336)" data-testid="notify-me-hours" />
      </div>
    </template>
    <template #footer>
      <UiButton variant="primary" :disabled="!dirty" :loading="notices.savingHub.busy.value" data-testid="save-notify-me" @click="save">Save</UiButton>
    </template>
  </UiCard>
</template>

<style scoped>
.fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); align-items: start; gap: var(--space-3); margin: var(--space-3) 0; }
.groups { display: grid; gap: var(--space-1); margin-top: var(--space-3); }
.label { margin: 0; font-size: var(--text-sm); font-weight: var(--weight-medium); }
.dim { color: var(--text-dim); font-weight: normal; }
</style>
