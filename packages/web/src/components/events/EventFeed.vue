<script setup lang="ts">
/**
 * The event log as one person may see it (Admin › Events › Log, "My events"): the live tail on top, with a pause, and
 * the history below, page by page, both narrowed by the same filters (an event or pattern, a system, who caused it
 * for admins, words in titles); or a search by words and meaning. Each row opens the event (`eventTo`). The hub sends
 * the tail only what the person may see now, without payloads; an admin sees someone's personal event marked, its
 * details withheld until they open it on purpose.
 */
import type { EventLogItem, EventSearchHit, EventSubjectRef } from '@fnloom/core';
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue';
import type { RouteLocationRaw } from 'vue-router';
import { useActorNames } from '../../state/actor-names.ts';
import { useStores } from '../../state/stores.ts';
import { UiBadge, UiButton, UiEmpty, UiInput, UiSegmented, UiSkeleton } from '../../ui/index.ts';
import { useNow } from '../../ui/now.ts';
import { usePickerSources } from '../pickers/sources.ts';
import { useEventsApi } from './api.ts';
import EventRow from './EventRow.vue';
import { logQuery, NO_FILTERS, passes, withTailItem, type EventFilters } from './logic.ts';

const props = withDefaults(defineProps<{
  /** Where a row leads. */
  eventTo: (id: string) => RouteLocationRaw;
  /** Shows the filter by who caused it (admins see everyone's events). */
  admin?: boolean;
  /** Start narrowed to an event name or pattern, or to one subject. */
  event?: string;
  subject?: EventSubjectRef | undefined;
  /** Hide the live tail (a page about one thing). */
  live?: boolean;
}>(), { admin: false, event: '', subject: undefined, live: true });

const api = useEventsApi();
const { session } = useStores();
const now = useNow(15_000);
const mode = ref<'latest' | 'search'>('latest');
const filters = ref<EventFilters>({ ...NO_FILTERS, event: props.event, subject: props.subject });
const query = ref('');

// ─── history ─────────────────────────────────────────────────────────────────
const items = shallowRef<EventLogItem[]>([]);
const next = ref<number | undefined>(undefined);
const loading = ref(false);
const problem = ref('');

async function load(more = false): Promise<void> {
  loading.value = true;
  problem.value = '';
  try {
    const page = await api.eventLog.call(logQuery(filters.value, more ? next.value : undefined));
    items.value = more ? [...items.value, ...page.items] : page.items;
    next.value = page.next;
  } catch (error) {
    problem.value = error instanceof Error ? error.message : 'Couldn’t load the events.';
  } finally {
    loading.value = false;
  }
}

// ─── search ──────────────────────────────────────────────────────────────────
const hits = shallowRef<EventSearchHit[]>([]);
const searched = ref(false);
async function search(): Promise<void> {
  loading.value = true;
  problem.value = '';
  try {
    const event = filters.value.event.trim();
    const system = filters.value.system.trim();
    const page = await api.eventSearch.call({
      ...(query.value.trim() === '' ? {} : { query: query.value.trim() }), ...(event === '' ? {} : { events: [event] }),
      ...(system === '' ? {} : { systems: [system as never] }), ...(filters.value.subject === undefined ? {} : { subject: filters.value.subject }), limit: 50, // eslint-disable-line @typescript-eslint/consistent-type-assertions -- a system's name as typed; the hub checks it
    });
    hits.value = page.items;
    searched.value = true;
  } catch (error) {
    problem.value = error instanceof Error ? error.message : 'Couldn’t search the events.';
  } finally {
    loading.value = false;
  }
}

let timer: ReturnType<typeof setTimeout> | undefined;
watch(filters, () => {
  clearTimeout(timer);
  timer = setTimeout(() => { if (mode.value === 'latest') { void load(); } else { void search(); } }, 300);
}, { deep: true });
watch(mode, (next) => { if (next === 'latest') { void load(); } else if (query.value.trim() !== '' || !searched.value) { void search(); } });
void load();

// ─── the live tail ───────────────────────────────────────────────────────────
const tail = shallowRef<EventLogItem[]>([]);
const paused = ref(false);
/** What arrived while paused, shown when the tail runs again. */
const held = shallowRef<EventLogItem[]>([]);
const fresh = ref(new Set<string>());
let stop: (() => void) | undefined;

function heard(item: EventLogItem): void {
  if (!passes(item, filters.value)) { return; }
  if (paused.value) { held.value = withTailItem(held.value, item); return; }
  tail.value = withTailItem(tail.value, item);
  fresh.value = new Set([...fresh.value, item.id]);
}
watch(() => session.user.value?.id, (user) => {
  stop?.();
  stop = props.live && user !== undefined ? api.tail(user, heard) : undefined;
}, { immediate: true });
onBeforeUnmount(() => { stop?.(); clearTimeout(timer); });

function resume(): void {
  paused.value = false;
  for (const item of [...held.value].reverse()) { tail.value = withTailItem(tail.value, item); }
  held.value = [];
}
watch(filters, () => { tail.value = tail.value.filter((item) => passes(item, filters.value)); }, { deep: true });

/** The history without what the tail already shows. */
const history = computed(() => { const shown = new Set(tail.value.map((item) => item.id)); return items.value.filter((item) => !shown.has(item.id)); });
const listed = computed(() => (mode.value === 'latest' ? [...tail.value, ...history.value] : hits.value));
const { nameOf } = useActorNames(usePickerSources().source('person'), () => listed.value.flatMap((item) => (item.actor === undefined ? [] : [item.actor])));

const MODES = [{ value: 'latest' as const, label: 'Latest', icon: 'timeline' as const }, { value: 'search' as const, label: 'Search', icon: 'search' as const }];
const filtered = computed(() => filters.value.event !== '' || filters.value.system !== '' || filters.value.actor !== '' || filters.value.text !== '');
function clear(): void { filters.value = { ...NO_FILTERS, subject: props.subject }; query.value = ''; }
</script>

<template>
  <div class="feed" data-testid="event-feed">
    <div class="bar">
      <UiSegmented v-model="mode" :options="MODES" label="Show" data-testid="event-feed-mode" />
      <template v-if="mode === 'latest' && live">
        <UiBadge v-if="!paused" tone="ok" dot live data-testid="event-tail-live">Live</UiBadge>
        <UiBadge v-else tone="warn" dot data-testid="event-tail-paused">Paused{{ held.length > 0 ? `: ${held.length} new` : '' }}</UiBadge>
        <UiButton size="sm" variant="ghost" :icon="paused ? 'play' : 'pause'" data-testid="event-tail-toggle" @click="paused ? resume() : (paused = true)">{{ paused ? 'Resume' : 'Pause' }}</UiButton>
      </template>
    </div>
    <form v-if="mode === 'search'" class="search" role="search" @submit.prevent="search()">
      <UiInput v-model="query" type="search" label="Search events" hide-label placeholder="What happened? Words or what you mean" icon="search" data-testid="event-search-input" />
      <UiButton type="submit" variant="primary" size="sm" :loading="loading" data-testid="event-search-go">Search</UiButton>
    </form>
    <div class="filters" data-testid="event-filters">
      <UiInput v-model="filters.event" size="sm" label="Event" placeholder="tasks/task.done or tasks/*" data-testid="event-filter-event" />
      <UiInput v-model="filters.system" size="sm" label="System" placeholder="Any" data-testid="event-filter-system" />
      <UiInput v-if="admin" v-model="filters.actor" size="sm" label="Person" placeholder="act_… (anyone)" data-testid="event-filter-actor" />
      <UiInput v-if="mode === 'latest'" v-model="filters.text" size="sm" label="Title has" placeholder="Words" data-testid="event-filter-text" />
    </div>
    <p v-if="problem !== ''" class="problem" role="alert">{{ problem }}</p>
    <UiSkeleton v-if="loading && listed.length === 0" shape="lines" :lines="4" />
    <UiEmpty
      v-else-if="listed.length === 0" icon="timeline" :title="mode === 'search' ? 'Nothing found' : 'No events yet'"
      :body="filtered ? 'Nothing you may see matches these filters.' : mode === 'search' ? 'Try other words, or fewer filters.' : 'Things that happen on the hub (a task done, a run that failed, a mail that came) show here as they happen.'"
    >
      <template v-if="filtered" #actions><UiButton size="sm" @click="clear">Clear the filters</UiButton></template>
    </UiEmpty>
    <ol v-else class="list" data-testid="event-list">
      <li v-for="item in listed" :key="item.id"><EventRow :item="item" :to="eventTo(item.id)" :now="now" :name-of="nameOf" :fresh="fresh.has(item.id)" /></li>
    </ol>
    <UiButton v-if="mode === 'latest' && next !== undefined && listed.length > 0" size="sm" variant="ghost" :loading="loading" data-testid="event-feed-more" @click="load(true)">Older events</UiButton>
  </div>
</template>

<style scoped>
.feed { display: grid; gap: var(--space-3); min-width: 0; }
.bar { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
.search { display: flex; gap: var(--space-2); align-items: center; }
.search > :first-child { flex: 1; min-width: 0; }
.filters { display: grid; grid-template-columns: repeat(auto-fit, minmax(10rem, 1fr)); gap: var(--space-2); }
.problem { margin: 0; color: var(--danger); font-size: var(--text-sm); }
.list { display: grid; margin: 0; padding: var(--space-1); list-style: none; border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); }
.list > li + li { border-top: 1px solid var(--border); }
</style>
