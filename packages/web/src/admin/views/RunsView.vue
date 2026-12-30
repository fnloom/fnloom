<script setup lang="ts">
/**
 * The runs browser: every run, searched, filtered and sorted by the hub (the query in the URL), kept live while it is
 * open. A run opens beside the list with its full record (`?run=`), linking on to its LLM call and its tree. "Needs
 * approval" narrows it to the runs waiting for one; such a run opens with its approval card (what it will do, Approve
 * or Deny) above its record. A run that is going can be stopped from its row (with what it started), and stopped, paused
 * or resumed from its record (`RunControlsBar`).
 */
import { RunId, isSettled, type Approval, type Json } from '@fnloom/core';
import { computed, watch } from 'vue';
import { useRouter } from 'vue-router';
import AppPage from '../../app/AppPage.vue';
import { useLive } from '../../app/live.ts';
import { ROUTES, links } from '../../app/routes.ts';
import { useRouteQuery } from '../../app/url.ts';
import { RunTab, TAB_KEYS } from '../../chat/logic/inspect.ts';
import RunDetails from '../../chat/components/RunDetails.vue';
import RunDot from '../../chat/components/RunDot.vue';
import RunStopButton from '../../chat/components/RunStopButton.vue';
import { formatCost, formatDuration } from '../../chat/logic/format.ts';
import { fnLabel } from '../../chat/logic/labels.ts';
import { STATUS_LOOK, argSummary, runElapsed } from '../../chat/logic/runs.ts';
import { useStores } from '../../state/stores.ts';
import ListSearch from '../../components/query/ListSearch.vue';
import ApprovalCard from '../../components/approvals/ApprovalCard.vue';
import { useFnNotice } from '../../fns/state/fn-notices.ts';
import { NEEDS_APPROVAL, hubListQuery, useListQuery } from '../../state/query.ts';
import { UiBadge, UiButton, UiNow } from '../../ui/index.ts';
import { hasFilter, toggledFilter } from '../../ui/search.ts';
import { useNow } from '../../ui/now.ts';
import BrowserFrame from '../components/BrowserFrame.vue';
import { useFnModal } from '../../fns/state/fn-modal.ts';
import BrowserRow from '../components/BrowserRow.vue';
import { BROWSER_REFRESH } from '../logic/browsers.ts';

const { admin, toasts } = useStores();
const runs = admin.runs;
const desk = admin.runApprovals;
const router = useRouter();
const noticeOf = useFnNotice();
/** The half-minute clock, for the list: a running row's elapsed time ticks inside its own `UiNow`. */
const now = useNow();
const query = useRouteQuery(ROUTES.runs);
const search = useListQuery('runs');
const opened = query.text('run', { push: true });
const runTab = query.choice(TAB_KEYS.run, RunTab, 'overview');

const filter = computed(() => hubListQuery(search.value));
const narrowed = computed(() => Object.keys(filter.value).some((key) => key !== 'sort'));
const items = computed(() => runs.list.items.value);
/** The app's fn modal lists the listed runs of the fn it shows (in call order, oldest first), and opens a run here. */
const fnModal = useFnModal();
const listedInOrder = computed(() => [...items.value].reverse());
fnModal?.within({ runs: () => listedInOrder.value, run: (id) => ({ query: { ...router.currentRoute.value.query, run: id } }) });
const record = computed(() => runs.opened.value.value);
const waitingOnly = computed(() => hasFilter(search.value, NEEDS_APPROVAL));
/** The opened run's pending approval, while it still waits. */
const approval = computed(() => (record.value?.status === 'awaiting-approval' ? desk.byRun.value.get(record.value.id) : undefined));
const panel = computed({ get: () => opened.value !== '', set: (open) => { if (!open) { opened.value = ''; } } });

watch(filter, (value, before) => { if (JSON.stringify(value) !== JSON.stringify(before)) { void runs.list.load(value); } }, { immediate: true });
watch(opened, (id) => {
  const run = RunId.safeParse(id);
  if (run.success) { void runs.open(run.data); } else { runs.close(); }
}, { immediate: true });
watch(() => (record.value?.status === 'awaiting-approval' ? record.value.id : undefined), (run) => { if (run !== undefined) { void desk.load([run]); } }, { immediate: true });
useLive(() => { void runs.list.refresh(); if (record.value !== undefined && runs.openedId.value !== undefined && record.value.endedAt === undefined) { void runs.open(runs.openedId.value); } }, BROWSER_REFRESH);

async function decide(approve: boolean, reason: string, answer: Json | undefined): Promise<void> {
  const waiting = approval.value;
  if (waiting === undefined) { return; }
  if (!(await desk.decide(waiting, approve, reason, answer))) { toasts.error(desk.problem.value); return; }
  toasts.ok(approve ? 'Approved' : 'Denied');
  void runs.open(waiting.run);
  void runs.list.refresh();
}

/** An answer the card sent itself (its system's view, Edit): the card here follows it, and the run shows how it went on. */
function answered(next: Approval): void {
  desk.heard(next);
  void runs.open(next.run);
  void runs.list.refresh();
}

async function background(): Promise<void> {
  const run = record.value;
  if (run === undefined) { return; }
  const result = await runs.background(run.id);
  if (result.ok) { toasts.ok(result.value.accepted ? 'Moved to the background' : "It couldn't move now"); } else { toasts.error(result.problem); }
}

async function undo(): Promise<void> {
  const run = record.value;
  if (run === undefined) { return; }
  const result = await runs.undoTurn(run.turn);
  if (!result.ok) { toasts.error(result.problem); return; }
  const { undone, failed, notUndoable } = result.value;
  toasts.push({ tone: failed.length > 0 ? 'warn' : 'ok', title: 'Turn undone', body: `${undone.length} undone, ${failed.length} failed, ${notUndoable.length} can't be undone.` });
}

/** A run was stopped, paused or resumed here: the list and the opened run follow at once. */
function controlled(): void {
  void runs.list.refresh();
  if (runs.openedId.value !== undefined) { void runs.open(runs.openedId.value); }
}

function openTree(): void {
  const run = record.value;
  if (run?.session !== undefined) { void router.push(links.turnTree(run.session, run.turn)); }
}
</script>

<template>
  <AppPage title="Runs" description="Every fn call: what it was given, how it went, and what it cost.">
    <BrowserFrame
      v-model:panel="panel" label="Runs" :loading="runs.list.loading.value" :loaded="runs.list.loaded.value" :problem="runs.list.problem.value"
      :empty="items.length === 0" :has-more="runs.list.hasMore.value" :loading-more="runs.list.loadingMore.value"
      empty-icon="fn" empty-title="No runs match" :empty-body="narrowed ? 'Try a wider filter.' : 'Runs show here as fns are called.'"
      :panel-title="record ? fnLabel(record.fn) : 'Run'" :panel-subtitle="record?.fn ?? ''" @more="runs.list.more()" @retry="runs.list.load()"
    >
      <template #filters>
        <ListSearch v-model="search" list="runs" label="runs" :count="items.length" :more="runs.list.hasMore.value" :partial="runs.list.partial.value">
          <UiButton
            :variant="waitingOnly ? 'secondary' : 'ghost'" icon="shield" :aria-pressed="waitingOnly" data-testid="needs-approval"
            @click="search = toggledFilter(search, NEEDS_APPROVAL)"
          >
            Needs approval
          </UiButton>
        </ListSearch>
      </template>
      <BrowserRow
        v-for="run in items" :key="run.id" :title="fnLabel(run.fn)" :detail="argSummary(run.args) || run.fn" :at="run.createdAt" :now="now"
        :selected="opened === run.id" :testid="`run-${run.id}`" @open="opened = run.id"
      >
        <template #mark><RunDot :status="run.status" :size="10" /></template>
        <template #badges>
          <UiBadge v-if="run.status === 'failed' || run.status === 'awaiting-approval'" :tone="STATUS_LOOK[run.status].tone">{{ STATUS_LOOK[run.status].word }}</UiBadge>
          <UiBadge v-if="run.attempt > 1" tone="warn">Try {{ run.attempt }}</UiBadge>
          <UiBadge v-if="run.background">Background</UiBadge>
          <UiBadge v-if="run.via" :title="`Called through a hub MCP credential labelled ${run.via}`" data-testid="run-via">{{ run.via }}</UiBadge>
        </template>
        <template #figures>
          <span>{{ formatCost(run.totalCost) }}</span>
          <UiNow v-slot="{ now: time }" :every="isSettled(run.status) ? 30_000 : 1_000">
            <span v-if="runElapsed(run, time) !== undefined">{{ formatDuration(runElapsed(run, time) ?? 0) }}</span>
          </UiNow>
        </template>
        <template v-if="!isSettled(run.status) && run.allowed.cancel" #actions>
          <RunStopButton :run="run.id" :status="run.status" :allowed="run.allowed" :label="fnLabel(run.fn)" @stopped="controlled" />
        </template>
      </BrowserRow>
      <template #panel>
        <ApprovalCard
          v-if="approval" class="panel-approval" :ident="approval.id" :data-approval="approval.id" :fn="approval.fn" description="" :args="approval.args ?? record?.args" :preview="approval.preview"
          :rememberable="false" :notice="noticeOf(approval.fn)" :ask="approval.ask" :asker="approval.subagent?.title ?? ''" :raised-at="approval.createdAt" :time-left="approval.timeLeft" :record="approval"
          @decide="(approve, _remember, reason, answer) => decide(approve, reason, answer)" @answered="answered"
        />
        <UiNow v-slot="{ now: time }" :every="1_000">
          <RunDetails
            v-model:tab="runTab" :run="record" :record="record" :approve="false" place="runs-browser" :loading="runs.opened.loading.value" :problem="runs.opened.problem.value" :now="time"
            @llm="router.push(links.llmCalls({ call: $event }))" @run="opened = $event" @tree="openTree" @background="background" @undo="undo" @retry="runs.openedId.value && runs.open(runs.openedId.value)"
            @fn="fnModal?.open($event)" @controlled="controlled"
          />
        </UiNow>
      </template>
    </BrowserFrame>
  </AppPage>
</template>

<style scoped>
.panel-approval { margin-bottom: var(--space-3); }
</style>
