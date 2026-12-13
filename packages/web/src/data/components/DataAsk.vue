<script setup lang="ts">
/**
 * "Ask in words" on the Data page: a question about the hub's records runs `hub/records_get_query` as the person's run
 * (outside any chat; a run that asks first waits in the inbox), and the saved query it reused or
 * wrote is drawn whole in the table view, the same view the Data type page uses: rows that are one type's records
 * open that record's page, where it can be edited (and edit in place here), and ref cells link to what they name.
 * The saved query's name is shown (it can be run again), and Save as widget keeps it as a widget opening on the
 * visual shown. The query shown, its values and the visual picked are in the URL, so a reload reads it again.
 */
import { HUB_VISUALS, QualifiedName, SystemName, columnFacts } from '@fnloom/core';
import { computed, onBeforeUnmount, provide, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { links, ROUTES } from '../../app/routes.ts';
import { useRouteQuery } from '../../app/url.ts';
import { RESULTS_HOST, type ResultsHost } from '../../components/results/builtin.ts';
import { chosenVisual, type RowOpener } from '../../components/results/visuals.ts';
import { SAVE_WIDGET_ITEM, type WidgetLook } from '../../components/tables/save-widget.ts';
import TableView from '../../components/tables/TableView.vue';
import { TABLE_HOST } from '../../components/tables/tables.ts';
import { useStores } from '../../state/stores.ts';
import { UiBanner, UiButton, UiIcon, UiIconButton, UiSpinner, UiTextarea, type MenuAction } from '../../ui/index.ts';
import { answerRecordOf, argsOf, argsParam, HOW_WORDS } from '../logic/ask.ts';
import { choiceOf, choiceParam } from '../logic/data.ts';
import { DataAsk } from '../state/ask.ts';
import { recordsTableHost } from '../state/records-table.ts';
import { PersonRuns, runsDeps } from '../../system-pages/runs.ts';

/** The widgets system, whose page lists saved widgets. */
const WIDGETS = SystemName.parse('widgets');

const { data, chat, toasts } = useStores();
const router = useRouter();
const route = useRoute();
const url = useRouteQuery(ROUTES.data);
const queryName = url.text('query');
const queryArgs = url.text('args');
const view = url.text('view');

/** Runs (the ask, a widget saved, row actions and edits) are the person's own runs outside any chat; one that asks first waits in the inbox. */
const runs = new PersonRuns(runsDeps(chat));
onBeforeUnmount(() => { runs.close(); });
const ask = new DataAsk({ run: (fn, args, waiting) => runs.run(fn, args, waiting === undefined ? {} : { waiting }), read: (fn, args) => data.readFn(fn, args) });
const question = ref('');

// the table view's host: quiet reads of the saved query, row actions and edits as the person's runs
provide(TABLE_HOST, recordsTableHost({ data, records: { follow: () => undefined }, runs }));
const results: ResultsHost = {
  visuals: (registry, shown, facts) => chat.visuals.visuals(registry, shown, facts),
  prepare: (registry) => chat.visuals.prepare(registry),
  choice: () => choiceOf(view.value),
  choose: (_key, picked) => { view.value = choiceParam(picked); },
};
provide(RESULTS_HOST, results);

// a saved query in the URL is read again (a reload, Back), without asking the agent
watch([queryName, queryArgs], ([name, args]) => {
  const fn = QualifiedName.safeParse(name);
  if (!fn.success) { if (name === '' && ask.shown.value !== undefined) { ask.clear(); } return; }
  const params = argsOf(args);
  const shown = ask.shown.value;
  if (shown?.fn === fn.data && argsParam(shown.params) === argsParam(params)) { return; }
  void ask.show({ fn: fn.data, params });
}, { immediate: true });

async function submit(): Promise<void> {
  if (question.value.trim() === '' || ask.busy) { return; }
  const asked = await ask.ask(question.value);
  if (asked === undefined) { return; }
  showInUrl(asked.fn, argsParam(asked.params));
}

/** Put the query shown (its name and values; the visual back to the best) in the URL in one step (Back returns to the last). */
function showInUrl(fn: string, args: string): void {
  const next = { ...route.query, query: fn, args, view: '' };
  const query = Object.fromEntries(Object.entries(next).filter(([, value]) => value !== ''));
  void router.push({ query });
}

function close(): void {
  ask.clear();
  showInUrl('', '');
}

const frame = computed(() => ask.frame.value);
const shown = computed(() => ask.shown.value);
/** Each read draws afresh. */
const loads = ref(0);
watch(frame, () => { loads.value++; });

/** Rows that are one type's records open that record. */
const opener = computed((): RowOpener | undefined => {
  const table = frame.value?.table;
  if (table?.records === undefined) { return undefined; }
  return {
    label: 'Open',
    has: (row) => answerRecordOf(table, row) !== undefined,
    open: (row) => {
      const record = answerRecordOf(table, row);
      if (record !== undefined) { void router.push(links.dataType(record.type, {}, record.id)); }
    },
  };
});

const status = computed(() => {
  switch (ask.phase.value) {
    case 'asking': return 'Finding or writing a query for that. This can take a minute.';
    case 'waiting': return 'Waiting for your approval in the chat.';
    case 'reading': return 'Reading the rows…';
    case 'idle':
    case 'shown':
    case 'failed': return '';
  }
});
const how = computed(() => {
  const answer = ask.answer.value;
  return answer?.fn.how === undefined ? 'Saved query' : HOW_WORDS[answer.fn.how];
});
const about = computed(() => ask.answer.value?.fn.about ?? '');
const waitingApproval = computed(() => ask.phase.value === 'waiting');

/** The visual shown now: the one picked, else the best that fits, with the bindings it is drawn with. */
function shownVisual(): WidgetLook {
  const table = frame.value?.table;
  if (table === undefined) { return { visual: 'table' }; }
  const picked = chosenVisual(results.visuals(QualifiedName.parse(HUB_VISUALS), table, columnFacts(table)), choiceOf(view.value));
  return picked === undefined ? { visual: 'table' } : { visual: picked.ranked.visual.name, style: picked.style, bind: picked.ranked.rank.bind };
}

/** The table's 3-dot menu offers it too, as every fn result's does. */
const menuItems: readonly MenuAction<string>[] = [{ value: SAVE_WIDGET_ITEM, label: 'Save as widget', icon: 'grid' }];
function onItem(value: string, look: WidgetLook | undefined): void {
  if (value === SAVE_WIDGET_ITEM && !ask.saving.value) { void saveWidget(look); }
}

async function saveWidget(look?: WidgetLook): Promise<void> {
  const saved = await ask.saveWidget(look ?? shownVisual());
  if ('problem' in saved) { toasts.error("Couldn't save the widget", saved.problem); return; }
  toasts.push({ tone: 'ok', title: 'Widget saved', body: `${saved.fn} is on your Widgets page.`, action: { label: 'Open', run: () => { void router.push(links.systemPage(WIDGETS, 'saved')); } } });
}
</script>

<template>
  <section class="ask" data-testid="data-ask" aria-label="Ask about your data">
    <form class="box" @submit.prevent="submit">
      <UiTextarea
        v-model="question" label="Ask about your data" hide-label :rows="1" :max-rows="6" class="input" data-testid="data-ask-input"
        placeholder="Ask about your data in words: open tasks per board, notes changed this week…" @keydown.enter.exact.prevent="submit"
      />
      <UiButton type="submit" variant="primary" icon="sparkles" :loading="ask.busy" :disabled="question.trim() === ''" data-testid="data-ask-submit">Ask</UiButton>
    </form>
    <p v-if="status !== ''" class="status" role="status" data-testid="data-ask-status">
      <UiSpinner :size="14" />
      <span>{{ status }}</span>
      <RouterLink v-if="waitingApproval" :to="links.inbox()" class="chat-link">Answer it in your inbox</RouterLink>
    </p>
    <UiBanner v-if="ask.phase.value === 'failed'" tone="danger" data-testid="data-ask-problem">
      {{ ask.problem.value }}
      <template #actions><UiButton size="sm" variant="ghost" :disabled="question.trim() === ''" @click="submit">Try again</UiButton></template>
    </UiBanner>
    <div v-if="frame && shown" class="answer" data-testid="data-ask-answer" :data-fn="shown.fn">
      <header class="head">
        <div class="names">
          <h2 class="title">{{ frame.title }}</h2>
          <p class="saved">
            <UiIcon name="code" :size="14" class="lead" />
            <span>{{ how }}</span>
            <code class="fn" data-testid="data-ask-fn">{{ shown.fn }}</code>
          </p>
          <p v-if="about !== ''" class="about">{{ about }}</p>
        </div>
        <div class="tools">
          <UiButton size="sm" variant="secondary" icon="grid" :loading="ask.saving.value" data-testid="data-ask-widget" @click="saveWidget()">Save as widget</UiButton>
          <UiIconButton icon="x" label="Close the answer" size="sm" data-testid="data-ask-close" @click="close" />
        </div>
      </header>
      <TableView :key="loads" :frame="frame" :fn="shown.fn" :args="shown.params" :opener="opener" view-key="data-ask" :show-title="false" :items="menuItems" data-testid="data-ask-table" @item="onItem" />
    </div>
  </section>
</template>

<style scoped>
.ask { display: grid; gap: var(--space-3); margin-bottom: var(--space-5); min-width: 0; }
.box { display: flex; align-items: flex-start; gap: var(--space-2); max-width: 720px; }
.input { flex: 1; min-width: 0; }
.status { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.chat-link { color: var(--accent); }
.answer { display: grid; gap: var(--space-3); min-width: 0; padding: var(--space-4); border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); }
.head { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: var(--space-2) var(--space-3); min-width: 0; }
.names { display: grid; gap: var(--space-1); flex: 1 1 16rem; min-width: 0; }
.title { margin: 0; font-size: var(--text-md); font-weight: var(--weight-strong); overflow-wrap: anywhere; }
.saved { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-1) var(--space-2); margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.lead { color: var(--text-faint); }
.fn { padding: 1px var(--space-1); border-radius: var(--radius-sm); background: var(--surface-2); color: var(--text); font-family: var(--mono); font-size: var(--text-xs); overflow-wrap: anywhere; }
.about { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.tools { display: flex; align-items: center; gap: var(--space-2); flex: none; }
@media (max-width: 520px) {
  .answer { padding: var(--space-3); }
}
</style>
