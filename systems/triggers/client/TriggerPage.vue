<script setup lang="ts">
/**
 * One trigger (`/s/triggers/item/<trigger>`): what it reacts to and what it does in words, its status, its firings
 * (newest first, each linking to its run), and Test (a dry run on the sample or the last real events: it calls
 * nothing), Pause or Resume, and Remove. The firing timeline with filters and the editing builder are the web UI's
 * later piece.
 */
import { QualifiedName, type Json } from '@fnloom/core';
import type { PageViewOf } from '@fnloom/sdk';
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import type { TriggersContract } from '../shared/index.ts';
import type { FiringShape, TestOutcome, TriggerView } from '../shared/types.ts';
import { firingsOf, firingTone, FIRING_WORDS, listOf, outcomesOf, statusOf, titleOf, TRIGGER_FNS, TRIGGER_PAGES, triggerWords } from './logic.ts';

const props = defineProps<PageViewOf<TriggersContract>>();
const host = props.host;
const { Frame, Button, Badge, FnPill, LoadState, Approval } = host.components;

const local = computed(() => props.path[0] ?? '');
const name = computed((): QualifiedName => QualifiedName.parse(`triggers/${local.value || 'none'}`));
const runs = host.runs({ title: () => `Trigger ${local.value}` });
onBeforeUnmount(() => { runs.close(); });

const view = ref<TriggerView | undefined>();
const firings = ref<FiringShape[]>([]);
/** A dry run as the page shows it: its args already as text. */
interface Shown { readonly event: string; readonly when?: boolean | undefined; readonly args?: string | undefined; readonly problems: readonly string[] }
const outcomes = ref<Shown[]>([]);
const loading = ref(true);
const problem = ref('');

async function load(): Promise<void> {
  loading.value = true;
  const [list, history] = await Promise.all([runs.run(TRIGGER_FNS.list, {}), runs.run(TRIGGER_FNS.history, { trigger: name.value })]);
  loading.value = false;
  if (!list.ok) { problem.value = list.problem; return; }
  problem.value = '';
  view.value = listOf(list.output).find((one) => one.trigger === name.value);
  firings.value = history.ok ? firingsOf(history.output) : [];
}
onMounted(() => { void load(); });

const acting = ref('');
async function act(what: 'pause' | 'resume' | 'remove' | 'test' | 'recent'): Promise<void> {
  acting.value = what;
  const fn = what === 'test' || what === 'recent' ? TRIGGER_FNS.test : TRIGGER_FNS[what];
  const args: Record<string, Json> = { trigger: name.value, ...(what === 'recent' ? { event: 'recent' } : {}) };
  const outcome = await runs.run(fn, args);
  acting.value = '';
  if (!outcome.ok) { host.notify.error('It didn’t work', outcome.problem); return; }
  if (what === 'test' || what === 'recent') { outcomes.value = outcomesOf(outcome.output).map((one): Shown => ({ event: one.event, when: one.when, problems: one.problems, ...(one.args === undefined ? {} : { args: pretty(one) }) })); return; }
  if (what === 'remove') { host.notify.ok('Removed'); host.go({ page: TRIGGER_PAGES.list }); return; }
  host.notify.ok(what === 'pause' ? 'Paused' : 'Resumed');
  void load();
}
async function decide(approve: boolean, remember: Parameters<typeof runs.approve>[2], reason: string, answer: Json | undefined): Promise<void> {
  const approval = runs.approvals[0];
  if (approval !== undefined && !(await runs.approve(approval, approve, remember, reason, answer))) host.notify.error("Couldn't send your answer", runs.problem);
}
const when = (at: number): string => host.format.fullTime(at);
/** A dry run's args, as JSON to read. */
const pretty = (outcome: TestOutcome): string => JSON.stringify(outcome.args ?? null, null, 2);
</script>

<template>
  <Frame :title="view ? titleOf(view) : 'Trigger'" description="What it reacts to, what it does, and how its firings went." width="readable" keep-title>
    <template #crumb><a :href="host.href({ page: TRIGGER_PAGES.list })" @click.prevent="host.go({ page: TRIGGER_PAGES.list })">Triggers</a></template>
    <section v-if="runs.approvals.length > 0" class="waiting"><Approval :approval="runs.approvals[0]!" in-chat @decide="decide" /></section>
    <LoadState :loading="loading && view === undefined" :problem="problem" :ready="!loading || view !== undefined" :empty="view === undefined" empty-icon="zap" empty-title="No such trigger of yours" empty-body="It may have been removed." @retry="load()">
      <template v-if="view">
        <div class="head" data-testid="trigger-head">
          <Badge :tone="statusOf(view).tone" dot>{{ statusOf(view).label }}</Badge>
          <FnPill :name="view.target" />
        </div>
        <p class="says">{{ triggerWords(view) }}</p>
        <p v-if="view.stale" class="stale">{{ view.stale }}</p>
        <p v-if="view.outsideInput" class="dim">It reacts to text other people wrote: its fn only ever gets it as data.</p>
        <div class="actions">
          <Button size="sm" icon="flask" :loading="acting === 'test'" :disabled="acting !== ''" data-testid="trigger-test" @click="act('test')">Test on the sample</Button>
          <Button size="sm" variant="ghost" icon="history" :loading="acting === 'recent'" :disabled="acting !== ''" data-testid="trigger-test-recent" @click="act('recent')">Test on recent events</Button>
          <Button size="sm" variant="ghost" :icon="view.paused ? 'play' : 'pause'" :loading="acting === 'pause' || acting === 'resume'" :disabled="acting !== ''" data-testid="trigger-toggle" @click="act(view.paused ? 'resume' : 'pause')">{{ view.paused ? 'Resume' : 'Pause' }}</Button>
          <Button size="sm" variant="ghost" icon="trash" :loading="acting === 'remove'" :disabled="acting !== ''" data-testid="trigger-remove" @click="act('remove')">Remove</Button>
        </div>
        <section v-if="outcomes.length > 0" class="tests" data-testid="trigger-tests">
          <h3>Dry run (nothing was called)</h3>
          <div v-for="outcome in outcomes" :key="outcome.event" class="test">
            <p><strong>{{ outcome.when === false ? 'Would not react' : outcome.when === true ? 'Would react' : 'Couldn’t tell' }}</strong> to {{ outcome.event }}</p>
            <pre v-if="outcome.args !== undefined">{{ outcome.args }}</pre>
            <p v-for="line in outcome.problems" :key="line" class="stale">{{ line }}</p>
          </div>
        </section>
        <section class="firings" data-testid="trigger-firings">
          <h3>Firings</h3>
          <p v-if="firings.length === 0" class="dim">None yet: it hasn’t reacted to anything.</p>
          <ul v-else>
            <li v-for="firing in firings" :key="`${firing.event}-${firing.at}`" class="firing">
              <Badge :tone="firingTone(firing.status)">{{ FIRING_WORDS[firing.status] }}</Badge>
              <span class="dim">{{ when(firing.at) }}</span>
              <span class="summary">{{ firing.summary ?? '' }}</span>
              <a v-if="firing.run" :href="host.runHref(firing.run)" @click.prevent="host.goRun(firing.run)">Run</a>
            </li>
          </ul>
        </section>
      </template>
    </LoadState>
  </Frame>
</template>

<style scoped>
.waiting { margin-bottom: var(--space-4); }
.head { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
.says { margin: var(--space-3) 0 0; overflow-wrap: anywhere; }
.stale { margin: var(--space-1) 0 0; color: var(--warn); font-size: var(--text-sm); }
.dim { color: var(--text-dim); font-size: var(--text-sm); }
.actions { display: flex; flex-wrap: wrap; gap: var(--space-2); margin: var(--space-4) 0; }
.tests, .firings { display: grid; gap: var(--space-2); margin-top: var(--space-4); }
h3 { margin: 0; font-size: var(--text-md); }
.test { padding: var(--space-2) var(--space-3); border: 1px solid var(--border); border-radius: var(--radius-md); background: var(--surface); }
.test p { margin: 0; }
pre { margin: var(--space-2) 0 0; font-size: var(--text-xs); white-space: pre-wrap; overflow-wrap: anywhere; }
ul { display: grid; gap: var(--space-2); margin: 0; padding: 0; list-style: none; }
.firing { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); font-size: var(--text-sm); }
.summary { flex: 1; min-width: 0; overflow-wrap: anywhere; }
</style>
