<script setup lang="ts">
/**
 * One event in full (`/event/<id>` for everyone, Admin › Events › Log's event view): its title and time; where it
 * came from (system, instance, the run and chat it happened in, who caused it); what it is about (a record, a run, a
 * chat, a fn), linked; its payload as a field table with outside text marked; and its cause chain, up (the event a
 * trigger reacted to, and the trigger) and down (what it caused: other events, among them the triggers' firings).
 * Someone's personal event opens for an admin without its payload; "Show details" hands it over and is recorded.
 * "Make a trigger" opens the trigger builder on its kind of event, when the triggers system is live.
 */
import { EventId, type EventDetail } from '@fnloom/core';
import { computed, ref, shallowRef, watch } from 'vue';
import { RouterLink, type RouteLocationRaw } from 'vue-router';
import { links } from '../../app/routes.ts';
import { useActorNames } from '../../state/actor-names.ts';
import { useStores } from '../../state/stores.ts';
import { UiBadge, UiBanner, UiButton, UiEmpty, UiSkeleton, fullTime, relativeTime } from '../../ui/index.ts';
import { useNow } from '../../ui/now.ts';
import { usePickerSources } from '../pickers/sources.ts';
import { useEventsApi } from './api.ts';
import EventRow from './EventRow.vue';
import { eventWords, subjectTarget, TRIGGERS } from './logic.ts';
import PayloadTable from './PayloadTable.vue';

const props = withDefaults(defineProps<{
  id: string;
  /** Where another event (its cause, what it caused) leads. */
  eventTo: (id: string) => RouteLocationRaw;
  admin?: boolean;
}>(), { admin: false });

const api = useEventsApi();
const { pages: systemPages } = useStores();
const now = useNow();
const detail = shallowRef<EventDetail | undefined>(undefined);
const loading = ref(true);
const problem = ref('');
const opening = ref(false);

async function load(details = false): Promise<void> {
  const parsed = EventId.safeParse(props.id);
  if (!parsed.success) { problem.value = 'This isn’t an event’s address.'; loading.value = false; return; }
  if (details) { opening.value = true; } else { loading.value = true; }
  problem.value = '';
  try {
    detail.value = await api.eventGet.call({ id: parsed.data, ...(details ? { details: true } : {}) });
  } catch (error) {
    detail.value = undefined;
    problem.value = error instanceof Error && /404|not found|no such/i.test(error.message) ? 'There is no such event you may see: it may be past its retention.' : error instanceof Error ? error.message : 'Couldn’t load the event.';
  } finally {
    loading.value = false;
    opening.value = false;
  }
}
watch(() => props.id, () => { void load(); }, { immediate: true });

const event = computed(() => detail.value?.event);
const subject = computed(() => subjectTarget(event.value?.subject));
const subjectTo = computed((): RouteLocationRaw | undefined => {
  const target = subject.value;
  if (target.kind === 'record') { return links.dataType(target.type, {}, target.id); }
  if (target.kind === 'run') { return links.run(target.id as never); } // eslint-disable-line @typescript-eslint/consistent-type-assertions -- checked by subjectTarget
  if (target.kind === 'chat') { return links.session(target.id as never); } // eslint-disable-line @typescript-eslint/consistent-type-assertions -- checked by subjectTarget
  if (target.kind === 'fn' && props.admin) { return links.fn(target.id as never); } // eslint-disable-line @typescript-eslint/consistent-type-assertions -- checked by subjectTarget
  return undefined;
});
const builder = computed(() => systemPages.page(TRIGGERS, 'new') !== undefined);
const makeTo = computed(() => (event.value === undefined ? undefined : links.systemPage(TRIGGERS, 'new', [], { events: event.value.name })));
const { nameOf } = useActorNames(usePickerSources().source('person'), () => [
  ...(event.value?.actor === undefined ? [] : [event.value.actor]),
  ...(detail.value?.caused ?? []).flatMap((item) => (item.actor === undefined ? [] : [item.actor])),
]);
</script>

<template>
  <div class="detail" data-testid="event-detail">
    <UiSkeleton v-if="loading" shape="lines" :lines="6" />
    <UiEmpty v-else-if="problem !== '' || event === undefined" icon="timeline" title="No such event" :body="problem" tone="warn" />
    <template v-else>
      <header class="head">
        <h2 class="title" data-testid="event-title">{{ event.title }}</h2>
        <div class="tags">
          <UiBadge tone="accent">{{ eventWords(event.name) }}</UiBadge>
          <UiBadge v-if="event.test">Test</UiBadge>
          <UiBadge v-if="event.sensitivity === 'personal'" tone="warn">Personal</UiBadge>
          <RouterLink v-if="builder && makeTo" :to="makeTo" class="make" data-testid="event-make-trigger">Make a trigger on {{ eventWords(event.name) }}</RouterLink>
        </div>
      </header>
      <dl class="facts">
        <div><dt>When</dt><dd><time :datetime="new Date(event.at).toISOString()">{{ fullTime(event.at) }}</time> <span class="dim">({{ relativeTime(event.at, now) }})</span></dd></div>
        <div><dt>Event</dt><dd><code>{{ event.name }}</code></dd></div>
        <div><dt>From</dt><dd>{{ event.system }}<template v-if="event.instance"> · {{ event.instance }}</template></dd></div>
        <div v-if="event.actor"><dt>Caused by</dt><dd>{{ nameOf(event.actor) }}</dd></div>
        <div v-if="event.subject"><dt>About</dt><dd><RouterLink v-if="subjectTo" :to="subjectTo" data-testid="event-subject">{{ event.subject.kind }} {{ event.subject.id }}</RouterLink><template v-else>{{ event.subject.kind }} {{ event.subject.id }}</template></dd></div>
        <div v-if="event.run"><dt>In run</dt><dd><RouterLink :to="links.run(event.run)" data-testid="event-run">{{ event.run }}</RouterLink></dd></div>
        <div v-if="event.chat"><dt>In chat</dt><dd><RouterLink :to="links.session(event.chat)">Open the chat</RouterLink></dd></div>
      </dl>

      <section class="part" aria-labelledby="event-payload-title">
        <h3 id="event-payload-title" class="subtitle">What happened</h3>
        <UiBanner v-if="detail?.withheld" tone="warn" data-testid="event-withheld">
          This is someone’s personal event: its details open only on purpose, and opening them is recorded.
          <template #actions><UiButton size="sm" :loading="opening" data-testid="event-show-details" @click="load(true)">Show details</UiButton></template>
        </UiBanner>
        <PayloadTable v-else :payload="event.payload" :untrusted="detail?.untrusted ?? []" />
      </section>

      <section class="part" aria-labelledby="event-chain-title" data-testid="event-chain">
        <h3 id="event-chain-title" class="subtitle">Cause chain</h3>
        <p v-if="!detail?.cause && event.depth === 0 && (detail?.caused.length ?? 0) === 0" class="dim">Nothing caused it, and it caused nothing (yet).</p>
        <template v-if="detail?.cause">
          <p class="dim">Caused by {{ event.causeTrigger ? `the trigger ${event.causeTrigger}, reacting to` : '' }}</p>
          <div class="list"><EventRow :item="detail.cause" :to="eventTo(detail.cause.id)" :now="now" :name-of="nameOf" /></div>
        </template>
        <p v-else-if="event.depth > 0" class="dim">A trigger’s run caused it ({{ event.causeTrigger ?? 'a trigger' }}); the event it reacted to is past its retention or not yours to see.</p>
        <template v-if="(detail?.caused.length ?? 0) > 0">
          <p class="dim">It caused</p>
          <ol class="list" data-testid="event-caused">
            <li v-for="item in detail?.caused ?? []" :key="item.id"><EventRow :item="item" :to="eventTo(item.id)" :now="now" :name-of="nameOf" /></li>
          </ol>
        </template>
      </section>
    </template>
  </div>
</template>

<style scoped>
.detail { display: grid; gap: var(--space-4); min-width: 0; }
.head { display: grid; gap: var(--space-2); }
.title { margin: 0; font-size: var(--text-lg); font-weight: var(--weight-strong); overflow-wrap: anywhere; }
.tags { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
.make { margin-left: auto; font-size: var(--text-sm); }
.facts { display: grid; grid-template-columns: repeat(auto-fit, minmax(14rem, 1fr)); gap: var(--space-2) var(--space-4); margin: 0; }
.facts dt { color: var(--text-dim); font-size: var(--text-xs); }
.facts dd { margin: 0; font-size: var(--text-sm); overflow-wrap: anywhere; }
.facts code { font-family: var(--mono); font-size: var(--text-xs); }
.part { display: grid; gap: var(--space-2); }
.subtitle { margin: 0; font-size: var(--text-md); font-weight: var(--weight-strong); }
.dim { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.list { display: grid; margin: 0; padding: var(--space-1); list-style: none; border: 1px solid var(--border); border-radius: var(--radius); }
.list > li + li { border-top: 1px solid var(--border); }
@media (max-width: 560px) { .make { margin-left: 0; } }
</style>
