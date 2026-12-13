<script setup lang="ts">
/**
 * A run's result that is rows, and the app's result view systems' renderers draw with (the SDK's `RESULT_VIEW`, props
 * `ResultViewProps`): a shown result (core's `ShownResult`, such as a widget's run) or a plain result table drawn in
 * the table view (every fitting visual, its rows' actions, read-only when a write returned it). A plain table's 3-dot
 * menu also lists what loaded systems add to it (`client({ resultItems })`: the widgets system's "Make a widget", which
 * asks the agent through the page's host). A proposal's preview draws as it is (its system's renderer adds its card
 * and Save). A system draws its own controls above the rows through the `controls` slot (the widgets system's chips).
 * Where the result can keep the look picked in Settings (`keepLook`: a saved widget), Settings offers it.
 *
 * A plain table a fn returned (not a write's rows) also offers "Save as widget" while the widgets system is live: the
 * fn as the widget's source, the values the run used as its controls' defaults, the visual shown (with its bindings)
 * first, paged when the result came a window at a time (`save-widget.ts`, as the Data page's Ask saves). It saves
 * as the person's run where the page runs things (a chat's thread, where its approval shows), else as their own run
 * outside any chat (`PersonRuns`; never a chat made to save it), then says so with a way to open it.
 */
import { SystemName, type Json, type QualifiedName } from '@fnloom/core';
import type { ResultControls, ResultItemEntry, ResultItemView, ResultLook } from '@fnloom/sdk';
import { computed, inject, onBeforeUnmount, onMounted, ref } from 'vue';
import { routerKey } from 'vue-router';
import { links } from '../../app/routes.ts';
import { useStoresIfAny } from '../../state/stores.ts';
import { PersonRuns, runsDeps } from '../../system-pages/runs.ts';
import type { MenuAction } from '../../ui/index.ts';
import { isIconName } from '../results/visuals.ts';
import {
  SAVE_WIDGET_FN, SAVE_WIDGET_ITEM, saveWidgetArgs, savedWidgetOf, sourceName, suggestedTitle, WIDGETS_SYSTEM, widgetNameOf, widgetsLive, type WidgetLook,
} from './save-widget.ts';
import SaveWidgetDialog from './SaveWidgetDialog.vue';
import { frameOf } from './table-source.ts';
import TableView from './TableView.vue';
import { resultTableOf, shownResultOf, TABLE_HOST, type RunOutcome } from './tables.ts';

const props = withDefaults(defineProps<{
  value: Json;
  title: string;
  /** The fn that returned it; without one it draws only what it has (a preview). */
  fn?: QualifiedName | undefined;
  /** The args it ran with. */
  args?: Json | undefined;
  viewKey?: string;
  keepLook?: ((look: ResultLook) => Promise<boolean>) | undefined;
}>(), { fn: undefined, args: undefined, viewKey: '', keepLook: undefined });
defineSlots<{ controls?: (props: ResultControls) => unknown }>();

const host = inject(TABLE_HOST, undefined);
const stores = useStoresIfAny();
const frame = computed(() => frameOf(props.value, props.title));
const isShown = computed(() => shownResultOf(props.value) !== undefined);
const asking = ref(false);
/** What a plain table (not a shown result, not a write's rows) is offered by loaded systems, where there is an agent to ask. */
const offered = computed((): readonly ResultItemEntry[] => {
  const table = resultTableOf(props.value);
  if (props.fn === undefined || table === undefined || frame.value?.readOnly === true || host?.ask === undefined) { return []; }
  const view: ResultItemView = { fn: props.fn, args: props.args, table, readOnly: false };
  return stores?.chat.renderers.resultItems(view) ?? [];
});
/** "Save as widget": a plain table a fn returned that it may read again, while the widgets system is live. */
const saveable = computed(() => props.fn !== undefined && stores !== undefined && resultTableOf(props.value) !== undefined && !isShown.value
  && frame.value?.readOnly === false && widgetsLive(stores.chat.capabilities.value.value));
const items = computed((): MenuAction<string>[] => [
  ...(saveable.value ? [{ value: SAVE_WIDGET_ITEM, label: 'Save as widget', icon: 'grid' as const }] : []),
  ...offered.value.map((item, i) => ({
    value: `result-item-${String(i)}`, label: item.label, icon: isIconName(item.icon) ? item.icon : 'layers', disabled: asking.value,
  })),
]);

// ─── Save as widget ───
const router = inject(routerKey, undefined);
const saveOpen = ref(false);
const saving = ref(false);
const saveWaiting = ref('');
const saveProblem = ref('');
/** The visual shown when the item was picked. */
const look = ref<WidgetLook>({ visual: 'table' });
const suggested = computed(() => (props.fn === undefined ? props.title : suggestedTitle(frame.value?.title ?? props.title, props.fn)));
/** The person's own runs outside any chat, made only on a page that runs nothing itself. */
let ownRuns: PersonRuns | undefined;
onBeforeUnmount(() => { ownRuns?.close(); });
// whether the widgets system is live is in the capabilities, which a page outside a chat (a run's page) may not have read yet
onMounted(() => { if (props.fn !== undefined && stores !== undefined && stores.chat.capabilities.value.value === undefined) { void stores.chat.prepareRenderers(); } });

/** Run as the person: through the page (a chat's thread, a page's runs), else as their own run outside any chat. */
function runAsPerson(fn: QualifiedName, args: Json, waiting: () => void): Promise<RunOutcome> {
  if (host !== undefined) { return host.run(fn, args, waiting); }
  if (stores === undefined) { return Promise.resolve({ ok: false, problem: "Can't run that here." }); }
  ownRuns ??= new PersonRuns(runsDeps(stores.chat));
  return ownRuns.run(fn, args, { waiting });
}

async function saveWidget(title: string): Promise<void> {
  const fn = props.fn;
  const table = resultTableOf(props.value);
  if (fn === undefined || table === undefined || saving.value) { return; }
  saving.value = true;
  saveProblem.value = '';
  saveWaiting.value = '';
  try {
    const args = saveWidgetArgs({
      fn, title, about: '', params: props.args !== null && typeof props.args === 'object' && !Array.isArray(props.args) ? props.args : {},
      visual: look.value, pages: table.limit !== undefined, name: widgetNameOf(title === suggested.value ? sourceName(fn) : title),
    });
    const waitingWhere = host === undefined ? 'Waiting for your approval in your inbox.' : 'Waiting for your approval in the chat.';
    const outcome = await runAsPerson(SAVE_WIDGET_FN, args, () => { saveWaiting.value = waitingWhere; });
    if (!outcome.ok) { saveProblem.value = outcome.problem === '' ? "Couldn't save the widget." : outcome.problem; return; }
    const saved = savedWidgetOf(outcome.output);
    saveOpen.value = false;
    stores?.toasts.push({
      tone: 'ok', title: 'Widget saved', body: saved === undefined ? `"${title}" is on your Widgets page.` : `${saved} is on your Widgets page.`,
      action: {
        label: 'Open',
        run: () => { void router?.push(links.systemPage(SystemName.parse(WIDGETS_SYSTEM), 'saved', [], { q: saved === undefined ? title : sourceName(saved) })); },
      },
    });
  } finally {
    saving.value = false;
    saveWaiting.value = '';
  }
}

async function onItem(value: string, shown?: WidgetLook): Promise<void> {
  if (value === SAVE_WIDGET_ITEM) {
    look.value = shown ?? { visual: 'table' };
    saveProblem.value = '';
    saveOpen.value = true;
    return;
  }
  const item = offered.value[Number(value.slice('result-item-'.length))];
  const table = resultTableOf(props.value);
  const ask = host?.ask;
  if (item === undefined || table === undefined || ask === undefined || props.fn === undefined || asking.value) { return; }
  asking.value = true;
  try { await item.run({ fn: props.fn, args: props.args, table, readOnly: false }, ask); } finally { asking.value = false; }
}
</script>

<template>
  <TableView
    v-if="frame" :key="viewKey" :frame="frame" :fn="isShown || frame.readOnly ? fn : undefined" :args="args" :view-key="viewKey" :show-title="frame.title !== title"
    :keep-look="keepLook" :items="items" @item="onItem"
  >
    <template v-if="$slots['controls']" #controls="controls"><slot name="controls" v-bind="controls" /></template>
    <!-- the dialog draws over the page (it teleports); it sits here so the view keeps one root -->
    <template v-if="saveable && fn" #tools>
      <SaveWidgetDialog v-model:open="saveOpen" :suggested="suggested" :source="fn" :busy="saving" :waiting="saveWaiting" :problem="saveProblem" @save="saveWidget" />
    </template>
  </TableView>
</template>
