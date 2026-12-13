<script setup lang="ts">
/**
 * Admin › Events › Settings (`/admin/events/settings`): the hub's events settings. Who may make triggers (everyone,
 * admins, or the members of some groups), which reactions people who aren't admins may use (the trigger builder offers
 * only those, and the hub refuses a trigger with any other when it is saved), each person's daily caps, how deep a
 * cause chain may go before triggers stop firing on it, whether a cloud embedder may embed personal events, and
 * "Pause all triggers".
 */
import { EVENT_MAX_DEPTH_CAP, EVENTS_HUB_DEFAULT, TRIGGER_PRESETS, TRIGGER_PRESETS_DEFAULT, type EventsHubSettings, type TriggerPreset } from '@fnloom/core';
import { computed, onMounted, ref } from 'vue';
import AppPage from '../../app/AppPage.vue';
import { useEventsApi } from '../../components/events/api.ts';
import { useStores } from '../../state/stores.ts';
import { UiBanner, UiButton, UiInput, UiSelect, UiSwitch } from '../../ui/index.ts';
import LoadState from '../components/LoadState.vue';

const api = useEventsApi();
const { toasts } = useStores();
const loading = ref(true);
const problem = ref('');
const saving = ref(false);
const loaded = ref<EventsHubSettings | undefined>(undefined);

interface Draft {
  who: 'everyone' | 'admins' | 'groups';
  groups: string;
  presets: TriggerPreset[];
  firingsPerDay: string;
  activeTriggers: string;
  spendPerDay: string;
  maxDepth: string;
  embedPersonalInCloud: boolean;
  pauseTriggers: boolean;
}
const draft = ref<Draft>(draftOf(EVENTS_HUB_DEFAULT));

function draftOf(value: EventsHubSettings): Draft {
  const who = value.triggers.who;
  return {
    who: Array.isArray(who) ? 'groups' : who, groups: Array.isArray(who) ? who.join(', ') : '',
    presets: value.triggers.kinds === undefined ? [...TRIGGER_PRESETS_DEFAULT] : TRIGGER_PRESETS.filter((preset) => value.triggers.kinds?.includes(preset)),
    firingsPerDay: String(value.perPerson.firingsPerDay), activeTriggers: String(value.perPerson.activeTriggers), spendPerDay: value.perPerson.spendPerDay === undefined ? '' : String(value.perPerson.spendPerDay),
    maxDepth: String(value.maxDepth), embedPersonalInCloud: value.embedPersonalInCloud, pauseTriggers: value.pauseTriggers,
  };
}

async function load(): Promise<void> {
  loading.value = true;
  problem.value = '';
  try {
    const view = await api.eventsSettings.call({});
    loaded.value = view.value;
    draft.value = draftOf(view.value);
  } catch (error) {
    problem.value = error instanceof Error ? error.message : 'Couldn’t load the events settings.';
  } finally {
    loading.value = false;
  }
}
onMounted(() => { void load(); });

const WHO = [{ value: 'everyone' as const, label: 'Everyone' }, { value: 'groups' as const, label: 'Admins and some groups' }, { value: 'admins' as const, label: 'Admins only' }];
const PRESET_WORDS: Record<TriggerPreset, { label: string; about: string }> = {
  notify: { label: 'Notify me', about: 'A notice to the trigger’s own person (their phone and inbox).' },
  task: { label: 'Create a task', about: 'tasks/create, one task per thing.' },
  chat: { label: 'Send to a chat', about: 'hub/chat_send: a message into a chat, answered by its agent.' },
  schedule: { label: 'Start a schedule', about: 'schedule/add: “remind me a day before”.' },
  program: { label: 'Run a program', about: 'A code program: takes what happened and calls other fns, within code limits.' },
  api: { label: 'Call a web API', about: 'An api fn: webhooks out, through the person’s own connection.' },
  agent: { label: 'Ask an agent', about: 'A model answers, at background priority, with a spend cap per firing.' },
  fn: { label: 'Call any fn', about: 'Any fn the person may run. The hub checks each call either way; this is about what the builder offers.' },
};
function setPreset(preset: TriggerPreset, on: boolean): void {
  draft.value.presets = TRIGGER_PRESETS.filter((one) => (one === preset ? on : draft.value.presets.includes(one)));
}

/** A whole number typed, within bounds, else the fallback. */
function whole(text: string, min: number, max: number, fallback: number): number {
  const value = Math.round(Number(text));
  return text.trim() === '' || !Number.isFinite(value) ? fallback : Math.min(max, Math.max(min, value));
}

const value = computed((): EventsHubSettings => {
  const base = loaded.value ?? EVENTS_HUB_DEFAULT;
  const groups = draft.value.groups.split(',').map((one) => one.trim()).filter((one) => one !== '');
  const spend = Number(draft.value.spendPerDay);
  return {
    triggers: {
      who: draft.value.who === 'groups' ? (groups.length > 0 ? groups as never : 'admins') : draft.value.who, // eslint-disable-line @typescript-eslint/consistent-type-assertions -- group ids as typed; the hub checks them
      kinds: [...draft.value.presets],
    },
    perPerson: {
      firingsPerDay: whole(draft.value.firingsPerDay, 0, 100_000, base.perPerson.firingsPerDay),
      activeTriggers: whole(draft.value.activeTriggers, 0, 10_000, base.perPerson.activeTriggers),
      ...(draft.value.spendPerDay.trim() !== '' && Number.isFinite(spend) && spend >= 0 ? { spendPerDay: spend } : {}),
    },
    maxDepth: whole(draft.value.maxDepth, 1, EVENT_MAX_DEPTH_CAP, base.maxDepth),
    embedPersonalInCloud: draft.value.embedPersonalInCloud,
    pauseTriggers: draft.value.pauseTriggers,
  };
});

async function save(): Promise<void> {
  saving.value = true;
  try {
    const view = await api.setEventsSettings.call({ value: value.value });
    loaded.value = view.value;
    draft.value = draftOf(view.value);
    toasts.ok('Events settings saved');
  } catch (error) {
    toasts.error('Couldn’t save the events settings', error instanceof Error ? error.message : undefined);
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <AppPage title="Events settings" description="Who may make triggers and with which reactions, how much they may do, and the switch that pauses them all." width="readable">
    <LoadState :loading="loading" :problem="problem" :ready="loaded !== undefined" :empty="false" @retry="load()">
      <form class="form" data-testid="events-settings" @submit.prevent="save">
        <section class="card">
          <h2 class="title">Who may make triggers</h2>
          <UiSelect v-model="draft.who" :options="WHO" label="Who" data-testid="events-settings-who" />
          <UiInput v-if="draft.who === 'groups'" v-model="draft.groups" label="Groups" placeholder="act_team, act_ops" hint="Group ids, separated by commas. Admins always may." />
          <p class="note">Someone who may not make triggers hears nothing through the triggers they have.</p>
        </section>
        <section class="card" data-testid="events-settings-presets">
          <h2 class="title">Reactions people may use</h2>
          <p class="note">What the trigger builder offers people who aren’t admins. A trigger with any other reaction is refused when it is saved. Admins may use them all.</p>
          <UiSwitch
            v-for="preset in TRIGGER_PRESETS" :key="preset" :model-value="draft.presets.includes(preset)" :label="PRESET_WORDS[preset].label" :description="PRESET_WORDS[preset].about"
            :data-testid="`events-preset-${preset}`" @update:model-value="setPreset(preset, $event)"
          />
        </section>
        <section class="card">
          <h2 class="title">Each person’s limits</h2>
          <div class="grid">
            <UiInput v-model="draft.firingsPerDay" type="number" label="Firings a day" :placeholder="String(EVENTS_HUB_DEFAULT.perPerson.firingsPerDay)" data-testid="events-settings-firings" />
            <UiInput v-model="draft.activeTriggers" type="number" label="Triggers at once" :placeholder="String(EVENTS_HUB_DEFAULT.perPerson.activeTriggers)" />
            <UiInput v-model="draft.spendPerDay" type="number" label="Spend a day ($)" placeholder="Their own budgets decide" />
          </div>
        </section>
        <section class="card">
          <h2 class="title">Loops and privacy</h2>
          <UiInput v-model="draft.maxDepth" type="number" label="Deepest cause chain" :hint="`A trigger doesn't fire on an event caused by more than this many triggers in a row (1 to ${EVENT_MAX_DEPTH_CAP}). The event still stores.`" data-testid="events-settings-depth" />
          <UiSwitch v-model="draft.embedPersonalInCloud" label="Embed personal events with a cloud embedder" description="Off: personal events (someone’s mail, their calendar) are searched by meaning only when the hub embeds them itself, with a local model." />
        </section>
        <section class="card">
          <UiSwitch v-model="draft.pauseTriggers" label="Pause all triggers" description="No trigger fires while this is on; events still store. Turning it off never replays what happened meanwhile." data-testid="events-settings-pause" />
          <UiBanner v-if="draft.pauseTriggers" tone="warn">Every trigger is paused once you save.</UiBanner>
        </section>
        <div class="actions"><UiButton type="submit" variant="primary" :loading="saving" data-testid="events-settings-save">Save</UiButton></div>
      </form>
    </LoadState>
  </AppPage>
</template>

<style scoped>
.form { display: grid; gap: var(--space-4); }
.card { display: grid; gap: var(--space-3); padding: var(--space-4); border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); }
.title { margin: 0; font-size: var(--text-md); font-weight: var(--weight-strong); }
.note { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(10rem, 1fr)); gap: var(--space-3); }
.actions { display: flex; justify-content: flex-end; }
</style>
