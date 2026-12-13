<script setup lang="ts">
/**
 * One trigger (`/s/triggers/item/<trigger>`): what it reacts to and what it does in words, its status, and its firings
 * as a timeline by day, filtered (all, ran, failed, held back by limits or loops, skipped), each with its event's own
 * page and its run. Test tries it on the sample or the last real events (a dry run: it calls nothing). Edit opens the
 * builder on it (a new version), Copy starts a new trigger from it, Share says who may see it and copy it (a copy runs
 * as whoever made it), Pause or Resume, and Remove. Reads are quiet (`readFn`); changes run as the person, their
 * approvals on the page.
 */
import { QualifiedName, type Json } from '@fnloom/core';
import type { PageViewOf } from '@fnloom/sdk';
import { useAppParts } from '@fnloom/sdk/client-ui';
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue';
import type { TriggersContract } from '../shared/index.ts';
import type { FiringShape, TestOutcome, TriggerView } from '../shared/types.ts';
import { firingDays, firingShows, firingsOf, firingTone, FIRING_WORDS, listOf, outcomesOf, statusOf, titleOf, TRIGGER_FNS, TRIGGER_PAGES, triggerWords, type FiringFilter } from './logic.ts';
import { read } from './reads.ts';

const props = defineProps<PageViewOf<TriggersContract>>();
const host = props.host;
const { Frame, Button, Badge, FnPill, LoadState, Approval, Dialog, Sharing } = host.components;
const { Segmented } = useAppParts().components;

const local = computed(() => props.path[0] ?? '');
const name = computed((): QualifiedName => QualifiedName.parse(`triggers/${local.value || 'none'}`));
const runs = host.runs({ title: () => `Trigger ${local.value}` });
onBeforeUnmount(() => { runs.close(); });

const view = ref<TriggerView | undefined>();
const firings = shallowRef<FiringShape[]>([]);
/** A dry run as the page shows it: its args already as text. */
interface Shown { readonly event: string; readonly when?: boolean | undefined; readonly args?: string | undefined; readonly problems: readonly string[] }
const outcomes = ref<Shown[]>([]);
const loading = ref(true);
const problem = ref('');
const multiUser = ref(false);

async function load(): Promise<void> {
  loading.value = true;
  const [list, history] = await Promise.all([read(host, TRIGGER_FNS.list, {}), read(host, TRIGGER_FNS.history, { trigger: name.value })]);
  loading.value = false;
  if (!list.ok) { problem.value = list.problem; return; }
  problem.value = '';
  view.value = listOf(list.output).find((one) => one.trigger === name.value);
  firings.value = history.ok ? firingsOf(history.output) : [];
}
onMounted(() => {
  void load();
  void host.hub.caller('accessInfo').call({}).then((info) => { multiUser.value = info.multiUser; }, () => undefined);
});

const acting = ref('');
async function act(what: 'pause' | 'resume' | 'remove'): Promise<void> {
  acting.value = what;
  const outcome = await runs.run(TRIGGER_FNS[what], { trigger: name.value });
  acting.value = '';
  if (!outcome.ok) { host.notify.error('It didn’t work', outcome.problem); return; }
  if (what === 'remove') { host.notify.ok('Removed'); host.go({ page: TRIGGER_PAGES.list }); return; }
  host.notify.ok(what === 'pause' ? 'Paused' : 'Resumed');
  void load();
}
async function test(on: 'sample' | 'recent'): Promise<void> {
  acting.value = on;
  const outcome = await read(host, TRIGGER_FNS.test, { trigger: name.value, ...(on === 'recent' ? { event: 'recent' } : {}) });
  acting.value = '';
  if (!outcome.ok) { host.notify.error('It couldn’t be tried', outcome.problem); return; }
  outcomes.value = outcomesOf(outcome.output).map((one): Shown => ({ event: one.event, when: one.when, problems: one.problems, ...(one.args === undefined ? {} : { args: pretty(one) }) }));
}
async function decide(approve: boolean, remember: Parameters<typeof runs.approve>[2], reason: string, answer: Json | undefined): Promise<void> {
  const approval = runs.approvals[0];
  if (approval !== undefined && !(await runs.approve(approval, approve, remember, reason, answer))) host.notify.error("Couldn't send your answer", runs.problem);
}
/** A dry run's args, as JSON to read. */
const pretty = (outcome: TestOutcome): string => JSON.stringify(outcome.args ?? null, null, 2);

const filter = computed<FiringFilter>({
  get: () => { const value = host.query.get('firings'); return value === 'ran' || value === 'failed' || value === 'held' || value === 'skipped' ? value : 'all'; },
  set: (value) => { host.query.set({ firings: value === 'all' ? undefined : value }); },
});
const FILTERS = [{ value: 'all', label: 'All' }, { value: 'ran', label: 'Ran' }, { value: 'failed', label: 'Failed' }, { value: 'held', label: 'Held back' }, { value: 'skipped', label: 'Skipped' }];
const days = computed(() => firingDays(firings.value.filter((firing) => firingShows(firing.status, filter.value)), (at) => new Date(at).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })));
const time = (at: number): string => new Date(at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
const sharing = ref(false);
</script>

<template>
  <Frame :title="view ? titleOf(view) : 'Trigger'" description="What it reacts to, what it does, and how its firings went." width="readable" keep-title>
    <template #crumb><a :href="host.href({ page: TRIGGER_PAGES.list })" @click.prevent="host.go({ page: TRIGGER_PAGES.list })">Triggers</a></template>
    <section v-if="runs.approvals.length > 0" class="waiting"><Approval :approval="runs.approvals[0]!" in-chat @decide="decide" /></section>
    <LoadState :loading="loading && view === undefined" :problem="problem" :ready="!loading || view !== undefined" :empty="view === undefined" empty-icon="bell" empty-title="No such trigger of yours" empty-body="It may have been removed." @retry="load()">
      <template v-if="view">
        <div class="head" data-testid="trigger-head">
          <Badge :tone="statusOf(view).tone" dot>{{ statusOf(view).label }}</Badge>
          <FnPill :name="view.target" />
          <Badge v-if="view.outsideInput" tone="warn">Reacts to outside input</Badge>
        </div>
        <p class="says">{{ triggerWords(view) }}</p>
        <p v-if="view.paused?.why" class="dim">Paused: {{ view.paused.why }}</p>
        <p v-if="view.stale" class="stale">{{ view.stale }}</p>
        <p v-if="view.outsideInput" class="dim">It reacts to text other people wrote: its fn only ever gets it as data.</p>
        <div class="actions">
          <Button size="sm" icon="edit" data-testid="trigger-edit" @click="host.go({ page: TRIGGER_PAGES.new, query: { edit: local } })">Edit</Button>
          <Button size="sm" variant="ghost" icon="copy" data-testid="trigger-copy" @click="host.go({ page: TRIGGER_PAGES.new, query: { copy: local } })">Copy</Button>
          <Button v-if="multiUser" size="sm" variant="ghost" icon="users" data-testid="trigger-share" @click="sharing = true">Share</Button>
          <Button size="sm" variant="ghost" icon="search" :loading="acting === 'sample'" :disabled="acting !== ''" data-testid="trigger-test" @click="test('sample')">Test on the sample</Button>
          <Button size="sm" variant="ghost" icon="refresh" :loading="acting === 'recent'" :disabled="acting !== ''" data-testid="trigger-test-recent" @click="test('recent')">Test on recent events</Button>
          <Button size="sm" variant="ghost" :icon="view.paused ? 'play' : 'pause'" :loading="acting === 'pause' || acting === 'resume'" :disabled="acting !== ''" data-testid="trigger-toggle" @click="act(view.paused ? 'resume' : 'pause')">{{ view.paused ? 'Resume' : 'Pause' }}</Button>
          <Button size="sm" variant="ghost" icon="trash" :loading="acting === 'remove'" :disabled="acting !== ''" data-testid="trigger-remove" @click="act('remove')">Remove</Button>
        </div>
        <section v-if="outcomes.length > 0" class="tests" data-testid="trigger-tests">
          <h3>Dry run (nothing was called)</h3>
          <div v-for="outcome in outcomes" :key="outcome.event" class="test">
            <p><strong>{{ outcome.when === false ? 'Would not react' : outcome.when === true ? 'Would react' : 'Couldn’t tell' }}</strong> to {{ outcome.event === 'evt_sample' ? 'the sample' : outcome.event }}</p>
            <pre v-if="outcome.args !== undefined">{{ outcome.args }}</pre>
            <p v-for="line in outcome.problems" :key="line" class="stale">{{ line }}</p>
          </div>
        </section>
        <section class="firings" data-testid="trigger-firings">
          <div class="firings-head">
            <h3>Firings</h3>
            <Segmented v-model="filter" :options="FILTERS" label="Show" data-testid="trigger-firings-filter" />
          </div>
          <p v-if="firings.length === 0" class="dim">None yet: it hasn’t reacted to anything.</p>
          <p v-else-if="days.length === 0" class="dim">None of these.</p>
          <ol v-else class="timeline">
            <li v-for="day in days" :key="day.day" class="day">
              <h4 class="day-label">{{ day.day }}</h4>
              <ul>
                <li v-for="firing in day.firings" :key="`${firing.event}-${firing.at}`" class="firing" :data-status="firing.status" data-testid="trigger-firing">
                  <span class="dot" :class="`tone-${firingTone(firing.status)}`" aria-hidden="true" />
                  <time class="time" :title="host.format.fullTime(firing.at)">{{ time(firing.at) }}</time>
                  <Badge :tone="firingTone(firing.status)">{{ FIRING_WORDS[firing.status] }}</Badge>
                  <span class="summary">{{ firing.summary ?? '' }}<template v-if="firing.events && firing.events.length > 1"> ({{ firing.events.length }} events)</template><template v-if="firing.manual"> · a test</template></span>
                  <a :href="host.eventHref(firing.event)" data-testid="firing-event" @click.prevent="host.goEvent(firing.event)">Event</a>
                  <a v-if="firing.run" :href="host.runHref(firing.run)" data-testid="firing-run" @click.prevent="host.goRun(firing.run)">Run</a>
                </li>
              </ul>
            </li>
          </ol>
        </section>
      </template>
    </LoadState>
    <Dialog v-model:open="sharing" title="Share this trigger" description="Who may see it and make their own copy. A copy runs as whoever made it, with what they may see; this one stays yours." width="520px">
      <Sharing :fn="name" title="Who may see and copy it" label="Shared with" />
    </Dialog>
  </Frame>
</template>

<style scoped>
.waiting { margin-bottom: var(--space-4); }
.head { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
.says { margin: var(--space-3) 0 0; overflow-wrap: anywhere; }
.stale { margin: var(--space-1) 0 0; color: var(--warn); font-size: var(--text-sm); }
.dim { margin: var(--space-1) 0 0; color: var(--text-dim); font-size: var(--text-sm); }
.actions { display: flex; flex-wrap: wrap; gap: var(--space-2); margin: var(--space-4) 0; }
.tests, .firings { display: grid; gap: var(--space-2); margin-top: var(--space-4); }
h3 { margin: 0; font-size: var(--text-md); }
.firings-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2); }
.test { padding: var(--space-2) var(--space-3); border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface); }
.test p { margin: 0; }
pre { margin: var(--space-2) 0 0; font-size: var(--text-xs); white-space: pre-wrap; overflow-wrap: anywhere; }
.timeline { display: grid; gap: var(--space-3); margin: 0; padding: 0; list-style: none; }
.day-label { margin: 0 0 var(--space-1); color: var(--text-dim); font-size: var(--text-xs); font-weight: var(--weight-strong); text-transform: uppercase; letter-spacing: 0.04em; }
.day ul { display: grid; margin: 0; padding: 0 0 0 var(--space-3); list-style: none; border-left: 2px solid var(--border); }
.firing { position: relative; display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-1) var(--space-2); padding: var(--space-1) 0 var(--space-1) var(--space-2); font-size: var(--text-sm); }
.dot { position: absolute; left: calc(-1 * var(--space-3) - 5px); width: 8px; height: 8px; border-radius: 50%; background: var(--text-faint); }
.dot.tone-ok { background: var(--ok); }
.dot.tone-danger { background: var(--danger); }
.dot.tone-warn { background: var(--warn); }
.time { color: var(--text-dim); font-variant-numeric: tabular-nums; }
.summary { flex: 1 1 10rem; min-width: 0; overflow-wrap: anywhere; }
</style>
