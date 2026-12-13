<script setup lang="ts">
/**
 * Admin › Events › Listeners (`/admin/events/listeners`): every durable consumer of the log (each listening system,
 * the trigger engine, forwarders) with how far behind it is, its state and its last error, the events it gave up on,
 * and for a system the personal events of other people it was let hear; then every trigger by its owner, paused or
 * not; and "Pause all triggers", the switch that stops every trigger firing while events still store.
 */
import { TRIGGER_KIND, type EventConsumerRecord, type EventsHubSettingsView, type FnRecord, type SystemName } from '@fnloom/core';
import { computed, onMounted, ref, shallowRef } from 'vue';
import { RouterLink } from 'vue-router';
import AppPage from '../../app/AppPage.vue';
import { links } from '../../app/routes.ts';
import { usePickerSources } from '../../components/pickers/sources.ts';
import { useEventsApi } from '../../components/events/api.ts';
import { consumerWords } from '../../components/events/logic.ts';
import { useActorNames } from '../../state/actor-names.ts';
import { useStores } from '../../state/stores.ts';
import { UiBadge, UiBanner, UiSwitch, relativeTime, type Tone } from '../../ui/index.ts';
import { useNow } from '../../ui/now.ts';
import LoadState from '../components/LoadState.vue';

const api = useEventsApi();
const { toasts } = useStores();
const now = useNow(10_000);
const consumers = shallowRef<EventConsumerRecord[]>([]);
const triggers = shallowRef<FnRecord[]>([]);
const settings = shallowRef<EventsHubSettingsView | undefined>(undefined);
const loading = ref(true);
const problem = ref('');
const saving = ref(false);

async function load(): Promise<void> {
  loading.value = true;
  problem.value = '';
  try {
    const [listening, hub] = await Promise.all([api.eventConsumers.call({}), api.eventsSettings.call({})]);
    consumers.value = listening;
    settings.value = hub;
    // the triggers system may not be installed: its triggers are then none
    triggers.value = await api.systemFns.call({ system: 'triggers' as SystemName }).then((fns) => fns.filter((fn) => fn.decl.kind === TRIGGER_KIND), () => []); // eslint-disable-line @typescript-eslint/consistent-type-assertions -- the triggers system's name
  } catch (error) {
    problem.value = error instanceof Error ? error.message : 'Couldn’t load the listeners.';
  } finally {
    loading.value = false;
  }
}
onMounted(() => { void load(); });

async function pauseAll(on: boolean): Promise<void> {
  const current = settings.value?.value;
  if (current === undefined) { return; }
  saving.value = true;
  try {
    settings.value = await api.setEventsSettings.call({ value: { ...current, pauseTriggers: on } });
    toasts.ok(on ? 'Every trigger is paused: events still store' : 'Triggers fire again (what happened meanwhile isn’t replayed)');
  } catch (error) {
    toasts.error('Couldn’t change it', error instanceof Error ? error.message : undefined);
  } finally {
    saving.value = false;
  }
}

const STATUS: Record<EventConsumerRecord['status'], { readonly words: string; readonly tone: Tone }> = {
  running: { words: 'Keeping up', tone: 'ok' }, behind: { words: 'Behind', tone: 'warn' }, paused: { words: 'Paused', tone: 'neutral' },
};
const KIND: Record<EventConsumerRecord['kind'], string> = { system: 'A system', triggers: 'The trigger engine', forward: 'A forwarder', hub: 'The hub' };

/** Milliseconds as people read them. */
function age(ms: number): string {
  if (ms >= 3_600_000) { return `${Math.round(ms / 3_600_000)} h`; }
  if (ms >= 60_000) { return `${Math.round(ms / 60_000)} min`; }
  return `${Math.max(0, Math.round(ms / 1_000))} s`;
}

/** Each owner's triggers, owners by name. */
const owners = computed(() => {
  const by = new Map<string, FnRecord[]>();
  for (const fn of triggers.value) { const owner = fn.addedBy ?? 'unknown'; by.set(owner, [...(by.get(owner) ?? []), fn]); }
  return [...by].map(([owner, fns]) => ({ owner, fns }));
});
const { nameOf } = useActorNames(usePickerSources().source('person'), () => owners.value.map((one) => one.owner));
const pausedOf = (fn: FnRecord): boolean => typeof fn.decl.payload === 'object' && fn.decl.payload !== null && 'paused' in fn.decl.payload && fn.decl.payload['paused'] !== undefined;
</script>

<template>
  <AppPage title="Listeners" description="What listens to the event log, how far behind each is, and every trigger by its owner.">
    <LoadState :loading="loading" :problem="problem" :ready="settings !== undefined" :empty="false" @retry="load()">
      <section class="card" data-testid="events-pause-all">
        <UiSwitch
          :model-value="settings?.value.pauseTriggers ?? false" :disabled="saving" label="Pause all triggers"
          description="No trigger fires while this is on; events still store, and each trigger's own pause is kept. Turning it off never replays what happened meanwhile."
          data-testid="events-pause-all-switch" @update:model-value="pauseAll"
        />
        <UiBanner v-if="settings?.value.pauseTriggers" tone="warn">Every trigger is paused.</UiBanner>
      </section>

      <section class="card" aria-labelledby="listeners-consumers" data-testid="events-consumers">
        <h2 id="listeners-consumers" class="title">Listening to the log</h2>
        <p v-if="consumers.length === 0" class="note">Nothing listens yet: systems that hear events and the trigger engine show here once they connect.</p>
        <ul v-else class="rows">
          <li v-for="one in consumers" :key="one.id" class="row" :data-testid="`consumer-${one.id}`">
            <span class="what">
              <strong>{{ consumerWords(one.id) }}</strong>
              <span class="dim">{{ KIND[one.kind] }}; hears {{ one.filter.length === 0 ? 'nothing yet' : one.filter.slice(0, 4).join(', ') + (one.filter.length > 4 ? ` and ${one.filter.length - 4} more` : '') }}</span>
              <span v-if="one.lastError" class="error">{{ one.lastError }}</span>
              <span v-if="(one.personal?.length ?? 0) > 0" class="dim">Hears everyone’s {{ one.personal?.join(', ') }}</span>
              <span v-if="(one.off?.length ?? 0) > 0" class="dim">Turned off for it: {{ one.off?.join(', ') }}</span>
            </span>
            <UiBadge :tone="STATUS[one.status].tone" dot>{{ STATUS[one.status].words }}</UiBadge>
            <span class="dim">{{ one.lag ?? 0 }} behind{{ one.age ? `, oldest ${age(one.age)}` : '' }}</span>
            <UiBadge v-if="one.failures > 0" tone="danger">{{ one.failures }} failed in a row</UiBadge>
            <UiBadge v-if="one.poisoned.length > 0" tone="warn" :title="one.poisoned.map((p) => `${p.id}: ${p.error}`).join('\n')">{{ one.poisoned.length }} given up on</UiBadge>
            <span class="dim">updated {{ relativeTime(one.updatedAt, now) }}</span>
          </li>
        </ul>
      </section>

      <section class="card" aria-labelledby="listeners-triggers" data-testid="events-triggers">
        <h2 id="listeners-triggers" class="title">Triggers by owner</h2>
        <p v-if="owners.length === 0" class="note">No one has a trigger yet.</p>
        <div v-for="group in owners" :key="group.owner" class="owner">
          <h3 class="subtitle">{{ nameOf(group.owner) }} <span class="dim">({{ group.fns.length }})</span></h3>
          <ul class="rows">
            <li v-for="fn in group.fns" :key="fn.name" class="row">
              <span class="what"><RouterLink :to="links.fn(fn.name)"><code>{{ fn.name }}</code></RouterLink><span class="dim">{{ fn.decl.description }}</span></span>
              <UiBadge v-if="pausedOf(fn)" tone="neutral" dot>Paused</UiBadge>
              <UiBadge v-else-if="settings?.value.pauseTriggers" tone="warn" dot>Paused by you</UiBadge>
              <UiBadge v-else tone="ok" dot>On</UiBadge>
              <span v-if="fn.stats.lastRunAt" class="dim">last fired {{ relativeTime(fn.stats.lastRunAt, now) }}</span>
            </li>
          </ul>
        </div>
      </section>
    </LoadState>
  </AppPage>
</template>

<style scoped>
.card { display: grid; gap: var(--space-3); margin-bottom: var(--space-4); padding: var(--space-4); border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); }
.title { margin: 0; font-size: var(--text-md); font-weight: var(--weight-strong); }
.subtitle { margin: 0; font-size: var(--text-sm); font-weight: var(--weight-strong); }
.note { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.rows { display: grid; gap: var(--space-2); margin: 0; padding: 0; list-style: none; }
.row { display: flex; flex-wrap: wrap; gap: var(--space-2); align-items: center; }
.what { display: grid; flex: 1 1 14rem; gap: 2px; min-width: 0; overflow-wrap: anywhere; }
.what code { font-family: var(--mono); font-size: var(--text-sm); }
.dim { color: var(--text-dim); font-size: var(--text-sm); }
.error { color: var(--danger); font-size: var(--text-sm); }
.owner { display: grid; gap: var(--space-2); }
.owner + .owner { padding-top: var(--space-3); border-top: 1px solid var(--border); }
</style>
