<script setup lang="ts">
/**
 * Admin › Events (`/admin/events`): the catalog of every event type the hub knows (its own, each system's declared
 * ones and the record events of every stored type), grouped by system, each with its switch, how many happened and
 * were dropped today, who may listen and what listens to it. Filters narrow it (on, off, dropped, personal, has
 * listeners) and words search names and descriptions. A system's header switches all its events, its record events,
 * or turns on those off by default. A type opens (`?type=`) with its description, payload fields and their docs, a
 * sample with its title, its last day by the hour, its settings (who may listen, retention, keep, embedding, rate
 * cap), what hears it, and for a personal event the tick each listening system needs to hear other people's.
 */
import { EVENT_RETENTION_DAYS, payloadFieldsOf, type EventConsumerRecord, type EventListeners, type EventSettings, type EventTypeRow, type SystemName } from '@fnloom/core';
import { computed, onMounted, ref, shallowRef, watch } from 'vue';
import AppPage from '../../app/AppPage.vue';
import { ROUTES } from '../../app/routes.ts';
import { useRouteQuery } from '../../app/url.ts';
import { useEventsApi } from '../../components/events/api.ts';
import { audienceWords, bySystem, CatalogFilterChoice, catalogShows, consumerWords, eventWords, listenersWords, type CatalogFilter } from '../../components/events/logic.ts';
import PayloadTable from '../../components/events/PayloadTable.vue';
import { useStores } from '../../state/stores.ts';
import { UiBadge, UiButton, UiDialog, UiInput, UiMenu, UiScrollStrip, UiSegmented, UiSelect, UiSwitch, type MenuItem } from '../../ui/index.ts';
import DayBars from '../components/DayBars.vue';
import LoadState from '../components/LoadState.vue';
import type { DayBar } from '../logic/metrics.ts';

const api = useEventsApi();
const { toasts } = useStores();
const query = useRouteQuery(ROUTES.adminEvents);
const words = query.text('q');
const filter = query.choice('filter', CatalogFilterChoice, 'all');
const open = query.text('type', { push: true });

const rows = shallowRef<EventTypeRow[]>([]);
const consumers = shallowRef<EventConsumerRecord[]>([]);
const loading = ref(true);
const problem = ref('');
const busy = ref('');

async function load(quiet = false): Promise<void> {
  if (!quiet) { loading.value = true; }
  problem.value = '';
  try {
    const [catalog, listening] = await Promise.all([api.eventCatalog.call({ days: 1 }), api.eventConsumers.call({})]);
    rows.value = catalog;
    consumers.value = listening;
  } catch (error) {
    problem.value = error instanceof Error ? error.message : 'Couldn’t load the events.';
  } finally {
    loading.value = false;
  }
}
onMounted(() => { void load(); });

const shown = computed(() => rows.value.filter((row) => catalogShows(row, filter.value, words.value)));
const groups = computed(() => bySystem(shown.value));
const FILTERS: { value: CatalogFilter; label: string }[] = [
  { value: 'all', label: 'All' }, { value: 'on', label: 'On' }, { value: 'off', label: 'Off' }, { value: 'dropped', label: 'Dropped' }, { value: 'personal', label: 'Personal' }, { value: 'heard', label: 'Listened to' },
];
const total = computed(() => ({ on: rows.value.filter((row) => row.enabled).length, all: rows.value.length }));

async function setEnabled(row: EventTypeRow, enabled: boolean): Promise<void> {
  busy.value = row.name;
  try {
    const next = await api.setEventSettings.call({ name: row.name, settings: { enabled } });
    rows.value = rows.value.map((one) => (one.name === row.name ? { ...one, ...next } : one));
    toasts.ok(enabled ? `${row.name} is on` : `${row.name} is off: it isn’t stored, and its listeners hear nothing of it`);
  } catch (error) {
    toasts.error('Couldn’t change it', error instanceof Error ? error.message : undefined);
  } finally {
    busy.value = '';
  }
}

async function bulk(system: string, change: Bulk): Promise<void> {
  busy.value = system;
  try {
    const { changed } = await api.setSystemEvents.call({
      system: system as SystemName, enabled: change === 'on' || change === 'defaults-on', // eslint-disable-line @typescript-eslint/consistent-type-assertions -- a system the catalog listed
      ...(change === 'records-off' ? { origin: 'record' as const } : {}), ...(change === 'defaults-on' ? { offByDefault: true } : {}),
    });
    toasts.ok(`${changed} ${changed === 1 ? 'event' : 'events'} changed`);
    await load(true);
  } catch (error) {
    toasts.error('Couldn’t change them', error instanceof Error ? error.message : undefined);
  } finally {
    busy.value = '';
  }
}
type Bulk = 'on' | 'off' | 'records-off' | 'defaults-on';
const BULK: readonly MenuItem<Bulk>[] = [
  { value: 'on', label: 'Turn all on' },
  { value: 'off', label: 'Turn all off' },
  { value: 'records-off', label: 'Turn its record events off', about: 'Every <Type>.created, .updated and .removed of its stored types.' },
  { value: 'defaults-on', label: 'Turn on those off by default', about: 'The chatty ones its system leaves off until you want them.' },
];

// ─── one type ────────────────────────────────────────────────────────────────
const type = computed(() => rows.value.find((row) => row.name === open.value));
const panelOpen = computed({ get: () => type.value !== undefined, set: (value: boolean) => { if (!value) { open.value = ''; } } });
const fields = computed(() => (type.value === undefined ? [] : payloadFieldsOf(type.value.decl.payload)));
const hours = shallowRef<DayBar[]>([]);
const draft = ref<{ listeners: 'everyone' | 'admins' | 'groups'; groups: string; retention: string; keep: 'full' | 'summary'; embed: boolean; rateCap: string }>({ listeners: 'everyone', groups: '', retention: '', keep: 'full', embed: false, rateCap: '' });
watch(type, async (next, before) => {
  if (next === undefined || next.name === before?.name) { return; }
  draft.value = {
    listeners: Array.isArray(next.listeners) ? 'groups' : next.listeners, groups: Array.isArray(next.listeners) ? next.listeners.join(', ') : '',
    retention: next.retentionDays === undefined ? '' : String(next.retentionDays), keep: next.keep, embed: next.embed, rateCap: next.rateCap === undefined ? '' : String(next.rateCap),
  };
  hours.value = [];
  const to = Date.now();
  try {
    const counts = await api.eventCounts.call({ names: [next.name], from: to - 24 * 3_600_000, to, hourly: true });
    hours.value = (counts.hours ?? []).map((hour) => ({ day: hour.hour, label: `${hour.hour.slice(11, 13)}:00`, value: hour.count, lines: [`${hour.count} stored`, ...(hour.dropped > 0 ? [`${hour.dropped} dropped`] : [])] }));
  } catch {
    // the counts are a nicety beside the settings
  }
}, { immediate: true });

const LISTENERS = [{ value: 'everyone' as const, label: 'Everyone who may see it' }, { value: 'admins' as const, label: 'Admins only' }, { value: 'groups' as const, label: 'Admins and some groups' }];
const KEEP = [{ value: 'full' as const, label: 'Everything' }, { value: 'summary' as const, label: 'Title only' }];

async function saveSettings(): Promise<void> {
  const row = type.value;
  if (row === undefined) { return; }
  const groups = draft.value.groups.split(',').map((one) => one.trim()).filter((one) => one !== '');
  const listeners: EventListeners = draft.value.listeners === 'groups' ? (groups.length > 0 ? groups as never : 'admins') : draft.value.listeners; // eslint-disable-line @typescript-eslint/consistent-type-assertions -- group ids as typed; the hub checks them
  const retention = Number(draft.value.retention);
  const rate = Number(draft.value.rateCap);
  const settings: Partial<EventSettings> = {
    listeners, keep: draft.value.keep, embed: draft.value.embed,
    ...(draft.value.retention.trim() !== '' && Number.isFinite(retention) && retention >= 1 ? { retentionDays: Math.round(retention) } : {}),
    ...(draft.value.rateCap.trim() !== '' && Number.isFinite(rate) && rate >= 0 ? { rateCap: Math.round(rate) } : {}),
  };
  busy.value = row.name;
  try {
    const next = await api.setEventSettings.call({ name: row.name, settings });
    rows.value = rows.value.map((one) => (one.name === row.name ? { ...one, ...next } : one));
    toasts.ok('Saved');
  } catch (error) {
    toasts.error('Couldn’t save the settings', error instanceof Error ? error.message : undefined);
  } finally {
    busy.value = '';
  }
}

/** The systems that hear a personal type, each with whether an admin let it hear other people's. */
const personalListeners = computed(() => {
  const row = type.value;
  if (row === undefined || row.decl.sensitivity !== 'personal') { return []; }
  return consumers.value.filter((one) => one.kind === 'system' && row.heardBy.includes(one.id)).map((one) => ({ consumer: one, ticked: one.personal?.includes(row.name) ?? false }));
});
async function tick(consumer: EventConsumerRecord, on: boolean): Promise<void> {
  const row = type.value;
  if (row === undefined) { return; }
  const personal = on ? [...new Set([...(consumer.personal ?? []), row.name])] : (consumer.personal ?? []).filter((name) => name !== row.name);
  try {
    const next = await api.setConsumerPersonal.call({ consumer: consumer.id, personal });
    consumers.value = consumers.value.map((one) => (one.id === next.id ? next : one));
    toasts.ok(on ? `${consumerWords(consumer.id)} hears other people’s ${eventWords(row.name)}` : `${consumerWords(consumer.id)} hears only its own people’s`);
  } catch (error) {
    toasts.error('Couldn’t change it', error instanceof Error ? error.message : undefined);
  }
}
const ORIGIN: Record<EventTypeRow['origin'], string> = { native: 'Hub', declared: 'Declared', record: 'Record' };
</script>

<template>
  <AppPage title="Events" description="What systems and the hub say happened: which kinds are stored, who may listen to them, and what listens.">
    <template #actions><UiBadge>{{ total.on }} of {{ total.all }} on</UiBadge></template>
    <div class="tools">
      <UiInput v-model="words" type="search" icon="search" label="Search events" hide-label placeholder="Search events" clearable data-testid="events-search" />
      <UiScrollStrip label="Show"><UiSegmented v-model="filter" :options="FILTERS" label="Show" data-testid="events-filter" /></UiScrollStrip>
    </div>
    <LoadState :loading="loading" :problem="problem" :ready="rows.length > 0" :empty="shown.length === 0" empty-icon="timeline" empty-title="No events match" empty-body="Try other words or another filter." @retry="load()">
      <section v-for="group in groups" :key="group.system" class="group" :data-testid="`events-system-${group.system}`">
        <header class="group-head">
          <h2 class="system">{{ group.system }}</h2>
          <span class="dim">{{ group.rows.filter((row) => row.enabled).length }} of {{ group.rows.length }} on</span>
          <UiMenu :items="BULK" label="Switch this system’s events" @select="bulk(group.system, $event)">
            <template #trigger="{ toggle, attrs }"><UiButton size="sm" variant="ghost" icon="more" v-bind="attrs" :loading="busy === group.system" :data-testid="`events-bulk-${group.system}`" @click="toggle">Switch all</UiButton></template>
          </UiMenu>
        </header>
        <ul class="rows">
          <li v-for="row in group.rows" :key="row.name" class="row" :class="{ off: !row.enabled }" data-testid="event-type-row" :data-event="row.name">
            <UiSwitch :model-value="row.enabled" :label="`${row.name} on`" hide-label :disabled="busy === row.name" :data-testid="`event-switch-${row.name}`" @update:model-value="setEnabled(row, $event)" />
            <button type="button" class="what" :data-testid="`event-open-${row.name}`" @click="open = row.name">
              <span class="name"><code>{{ row.name }}</code></span>
              <span class="desc">{{ row.decl.description }}</span>
            </button>
            <span class="marks">
              <UiBadge>{{ ORIGIN[row.origin] }}</UiBadge>
              <UiBadge v-if="row.decl.sensitivity === 'personal'" tone="warn">Personal</UiBadge>
              <UiBadge v-if="row.status !== 'declared'" tone="danger">{{ row.status === 'gone' ? 'No longer declared' : 'Payload changed' }}</UiBadge>
              <span class="num" :title="`${row.count} stored in the last day`">{{ row.count }} today</span>
              <span v-if="row.dropped > 0" class="num warn" :title="`${row.dropped} dropped in the last day`">{{ row.dropped }} dropped</span>
              <span class="num" :title="row.heardBy.map(consumerWords).join(', ') || 'Nothing listens'">{{ row.heardBy.length === 0 ? 'No listeners' : `${row.heardBy.length} listening` }}</span>
            </span>
          </li>
        </ul>
      </section>
    </LoadState>

    <UiDialog v-model:open="panelOpen" :title="type ? eventWords(type.name) : 'Event'" :title-hint="type?.name ?? ''" :description="type?.decl.description ?? ''" width="720px">
      <div v-if="type" class="panel" data-testid="event-type-panel">
        <dl class="facts">
          <div><dt>Name</dt><dd><code>{{ type.name }}</code></dd></div>
          <div><dt>Who may see one</dt><dd>{{ audienceWords(type.decl) }}</dd></div>
          <div><dt>Who may listen</dt><dd>{{ listenersWords(type) }}</dd></div>
          <div><dt>Title</dt><dd><code>{{ type.decl.title }}</code></dd></div>
        </dl>
        <section class="part">
          <h3 class="subtitle">Payload</h3>
          <ul v-if="fields.length > 0" class="fields">
            <li v-for="field in fields" :key="field.name"><code>{{ field.name }}</code> <span class="dim">{{ field.kind === 'enum' ? `one of ${field.values?.join(', ')}` : field.kind }}{{ field.optional ? ', may be missing' : '' }}</span><span v-if="field.docs" class="docs">{{ field.docs }}</span></li>
          </ul>
          <h3 class="subtitle">Sample</h3>
          <PayloadTable :payload="type.decl.sample" :untrusted="type.decl.untrusted ?? []" :type="type.decl.payload" />
        </section>
        <DayBars v-if="hours.length > 0" title="The last day, by the hour" :bars="hours" :format="(value) => String(Math.round(value))" testid="event-type-hours" />
        <section class="part" data-testid="event-type-settings">
          <h3 class="subtitle">Settings</h3>
          <UiSwitch :model-value="type.enabled" label="On" description="Off: it isn’t stored, and its listeners hear nothing of it until it is on again. What happens while it is off is never replayed." @update:model-value="setEnabled(type, $event)" />
          <div class="form">
            <UiSelect v-model="draft.listeners" :options="LISTENERS" label="Who may listen" data-testid="event-type-listeners" />
            <UiInput v-if="draft.listeners === 'groups'" v-model="draft.groups" label="Groups" placeholder="act_team, act_ops" hint="Group ids, separated by commas." />
            <UiInput v-model="draft.retention" type="number" label="Keep for (days)" :placeholder="String(EVENT_RETENTION_DAYS)" />
            <UiSelect v-model="draft.keep" :options="KEEP" label="Keep" />
            <UiInput v-model="draft.rateCap" type="number" label="At most per minute" placeholder="As declared" />
          </div>
          <UiSwitch v-model="draft.embed" label="Search by meaning" :disabled="type.decl.search?.embed !== true" :description="type.decl.search?.embed === true ? 'Embedded in the background, behind chats.' : 'Its system doesn’t ask for it: found by words only.'" />
          <div><UiButton size="sm" variant="primary" :loading="busy === type.name" data-testid="event-type-save" @click="saveSettings">Save settings</UiButton></div>
        </section>
        <section class="part">
          <h3 class="subtitle">Listening</h3>
          <p v-if="type.heardBy.length === 0" class="dim">Nothing listens to it.</p>
          <ul v-else class="fields"><li v-for="id in type.heardBy" :key="id">{{ consumerWords(id) }}</li></ul>
          <template v-if="personalListeners.length > 0">
            <p class="dim">A personal event: a system hears other people’s only once you tick it here.</p>
            <UiSwitch
              v-for="one in personalListeners" :key="one.consumer.id" :model-value="one.ticked" :label="`${consumerWords(one.consumer.id)} hears everyone’s`"
              :data-testid="`event-personal-${one.consumer.id}`" @update:model-value="tick(one.consumer, $event)"
            />
          </template>
        </section>
      </div>
    </UiDialog>
  </AppPage>
</template>

<style scoped>
.tools { display: grid; gap: var(--space-2); margin-bottom: var(--space-4); }
.group { display: grid; gap: var(--space-2); margin-bottom: var(--space-5); }
.group-head { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
.system { margin: 0; font-size: var(--text-md); font-weight: var(--weight-strong); }
.group-head > :last-child { margin-left: auto; }
.rows { display: grid; margin: 0; padding: 0; list-style: none; border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); }
.row { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; align-items: center; gap: var(--space-2) var(--space-3); padding: var(--space-2) var(--space-3); }
.row + .row { border-top: 1px solid var(--border); }
.row.off .what { opacity: 0.6; }
.what { display: grid; gap: 2px; min-width: 0; padding: 0; border: 0; background: none; color: var(--text); font: inherit; text-align: left; cursor: pointer; }
.what:hover .name { color: var(--accent); }
.what:focus-visible { outline: none; box-shadow: var(--ring); border-radius: var(--radius-sm); }
.name code { font-family: var(--mono); font-size: var(--text-sm); overflow-wrap: anywhere; }
.desc { color: var(--text-dim); font-size: var(--text-xs); overflow: hidden; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
.marks { display: flex; flex-wrap: wrap; justify-content: flex-end; align-items: center; gap: var(--space-1) var(--space-2); }
.num { color: var(--text-dim); font-size: var(--text-xs); white-space: nowrap; }
.num.warn { color: var(--warn); }
.dim { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.panel { display: grid; gap: var(--space-4); }
.facts { display: grid; grid-template-columns: repeat(auto-fit, minmax(14rem, 1fr)); gap: var(--space-2) var(--space-4); margin: 0; }
.facts dt { color: var(--text-dim); font-size: var(--text-xs); }
.facts dd { margin: 0; font-size: var(--text-sm); overflow-wrap: anywhere; }
.facts code, .fields code { font-family: var(--mono); font-size: var(--text-xs); }
.part { display: grid; gap: var(--space-2); }
.subtitle { margin: 0; font-size: var(--text-sm); font-weight: var(--weight-strong); }
.fields { display: grid; gap: var(--space-1); margin: 0; padding: 0; list-style: none; font-size: var(--text-sm); }
.docs { display: block; color: var(--text-dim); font-size: var(--text-xs); }
.form { display: grid; grid-template-columns: repeat(auto-fit, minmax(12rem, 1fr)); gap: var(--space-3); }
@media (max-width: 640px) {
  .row { grid-template-columns: auto minmax(0, 1fr); }
  .marks { grid-column: 1 / -1; justify-content: flex-start; }
}
</style>
