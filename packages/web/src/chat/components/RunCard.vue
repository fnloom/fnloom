<script setup lang="ts">
/**
 * One run in an answer: its status dot, its fn's name as plain words, what it is about, and what it is doing now in plain words
 * (only when that adds to the line), with a ticking elapsed time and its cost. Each fact shows once: expanded with its
 * fn's own renderer (or a widget whose chips show its args, or a proposal), the line drops the args summary, and who started it is the
 * line's tooltip (the card sits under their message). Progress shows as a bar or steps; an agent run (a saved llm fn) also
 * shows the last two lines it has written while it runs. A failed run says why in place of its
 * summary; a call that went back to the model (its args didn't fit) reads "Thinking harder · no bearing on the result", quietly, as a dashed card, never red. The body is the fn's own renderer when its system has one,
 * else, once it is done, its system's result renderer (`client({ results })`, by fn or kind: a widget proposal is the
 * widgets system's), else rows in the result view, else a read file's text as highlighted code (`fileCodeOf`; an fs
 * read's foot adds "Open in files"), else the result in brief (an object or a list in the data viewer). The card
 * collapses to its one line; a tap anywhere on the line opens or closes it. Opened while it is going, it offers its own
 * Stop, Pause and Resume to its person or an admin (`RunControlsBar`), and what there is to watch live (`RunWatch`: a
 * plan as it is written, "Watch the plan"; an agent's own chat, "Watch the agent"). Opened, its foot holds "Details" (the run's
 * details) and "About this fn" (the fn's window), so the fn is one tap further, never in the way of the line. A finished outside action (an MCP
 * action whose words a model wrote) shows its done words on the line instead: its input summary is the line's tooltip
 * and description (shown on keyboard focus too), and, on a device without hover, a line of its expanded details. A call
 * its approver edited before it ran says so on its line ("edited") and, opened, what changed (`EditedArgs`).
 */
import { computed, ref, useId } from 'vue';
import { UiCodeBlock, UiDataView, UiIcon, UiIconButton } from '../../ui/index.ts';
import { FILES_PAGE, fileCodeOf, readLine } from '../logic/file-code.ts';
import { formatDuration } from '../logic/format.ts';
import { fnLabel } from '../logic/labels.ts';
import { MAIN_INSTANCE, SUBAGENT_FN, isSettled } from '@fnloom/core';
import { argSummary, invalidLine, invalidSummary, isBusy, lastLines, lineDoneWords, repeatsArgs, resultBrief, runElapsed, runError, runInvalid, runDeclined, runResult, runStopped, runText, shownStatus, type RunView } from '../logic/runs.ts';
import RendererHost from './RendererHost.vue';
import TableResult from '../../components/tables/TableResult.vue';
import { showsRows } from '../../components/tables/tables.ts';
import { useStoresIfAny } from '../../state/stores.ts';
import RunCostTag from './RunCostTag.vue';
import { useFnModal } from '../../fns/state/fn-modal.ts';
import OpenInFiles from './OpenInFiles.vue';
import RunDot from './RunDot.vue';
import RunProgress from './RunProgress.vue';
import RunWatch from './RunWatch.vue';
import RunControlsBar from './RunControlsBar.vue';
import SubagentPanel from './limits/SubagentPanel.vue';
import ApprovalWait from '../../components/approvals/ApprovalWait.vue';
import EditedArgs from '../../components/approvals/EditedArgs.vue';
import type { RenderView } from './types.ts';

const props = withDefaults(defineProps<{
  run: RunView;
  now: number;
  collapsed: boolean;
  /** The fn's renderer and its props, when its system has one. */
  view?: RenderView<'fn'> | undefined;
  /** Who started it, when it wasn't the agent ("You ran this"). */
  byline?: string;
  /** Its fn's notice ("This usually takes about 3 minutes."), shown until it ends. */
  notice?: string;
  /** Its own Stop, Pause and Resume in the opened card (a page that shows them elsewhere turns them off). */
  controls?: boolean;
}>(), { view: undefined, byline: '', notice: '', controls: true });

const emit = defineEmits<{ open: []; toggle: [collapsed: boolean]; background: [] }>();

const label = computed(() => fnLabel(props.run.fn));
/** The app's fn window ("About this fn"); none outside the app. */
const fnModal = useFnModal();
const stores = useStoresIfAny();
/** Its result drawn by its system's result renderer, when there is no fn renderer and a loaded build has one. */
const resultView = computed(() => (props.view === undefined ? stores?.chat.renderers.resultView(props.run, label.value) : undefined));
const summary = computed(() => argSummary(props.run.args));
/** The args summary on the line: left out while the fn's renderer or a result renderer (a widget's, with its chips), open below, show them. */
const about = computed(() => ((props.view !== undefined || resultView.value !== undefined) && !props.collapsed ? '' : summary.value));
const words = computed(() => runText(props.run));
/** A finished outside action's done words, shown on the line in place of its input summary. */
const doneWords = computed(() => lineDoneWords(props.run));
/** Its input summary while the done words have the line: the line's tooltip and description. */
const inputHint = computed(() => (doneWords.value !== undefined && summary.value !== '' ? `Input: ${summary.value}` : undefined));
const inputId = `run-input-${useId()}`;
/** A device without hover (a phone) can't show the tooltip, so the input goes into the expanded details. */
const noHover = typeof matchMedia === 'function' && matchMedia('(hover: none)').matches;
const showInput = computed(() => inputHint.value !== undefined && noHover);
/** Why its fn's output hook stopped it: said as a stop, not an error. */
const stopped = computed(() => runStopped(props.run));
const error = computed(() => (stopped.value === undefined ? runError(props.run) : undefined));
/** Why a policy or its approver declined it: said as a decision, not an error. */
const declined = computed(() => runDeclined(props.run));
/** Refused input the agent retries: said softly, never as a failure. */
const invalid = computed(() => runInvalid(props.run));
const result = computed(() => runResult(props.run));
const elapsed = computed(() => runElapsed(props.run, props.now));
const active = computed(() => isBusy(props.run));
const status = computed(() => shownStatus(props.run));
const brief = computed(() => resultBrief(result.value));
/** What it is doing now, while it runs, when the words add to the line (a renderer shows its own, but not approvals or questions). */
const showStatus = computed(() => !isSettled(props.run.status) && !repeatsArgs(words.value, summary.value)
  && (props.view === undefined || props.run.asking === true || props.run.status === 'awaiting-approval'));
/** A finished result that is rows (a shown result, or a result table): drawn as such rather than in brief. */
const rows = computed(() => props.view === undefined && resultView.value === undefined && props.run.status === 'done' && showsRows(result.value));
const showResult = computed(() => props.view === undefined && resultView.value === undefined && !rows.value && brief.value !== '' && props.run.status === 'done');
/** A result with no words to give in brief (an object or a list): shown in the data viewer rather than as JSON. */
const briefIsData = computed(() => result.value !== null && typeof result.value === 'object' && brief.value === JSON.stringify(result.value, null, 2));
/** A finished read of a file (fs/read, or a fn shaped like it): its text drawn as code in the file's language. */
const fileCode = computed(() => (showResult.value ? fileCodeOf(props.run.args, result.value) : undefined));
/** An fs read's file, to open in the Files page on the machine it ran on, at the window it read. */
const readSpot = computed(() => {
  if (fileCode.value === undefined || !props.run.fn.startsWith(`${FILES_PAGE.system}/`)) { return undefined; }
  const line = readLine(props.run.args);
  return { path: fileCode.value.path, instance: props.run.instance, lines: line === undefined ? undefined : { start: line, end: line } };
});
const showNotice = computed(() => props.notice !== '' && !isSettled(props.run.status));
/** The last two lines an agent run (a saved llm fn) has written so far, while it runs. */
const streamed = computed(() => (isSettled(props.run.status) ? [] : lastLines(props.run.streamed, 2)));
/** A `hub/subagent` call: its subagent's limits, what it used, its quick raises, Open and Continue (`SubagentPanel`). */
const subagent = computed(() => props.run.fn === SUBAGENT_FN);
/** The instance it ran on, shown when the system runs as a fleet (anything but its main instance). */
const instance = computed(() => (props.run.instance === undefined || props.run.instance === MAIN_INSTANCE ? undefined : props.run.instance));
/**
 * A run that failed because its system wasn't connected (it dropped or restarted mid-run) offers Try again: the same fn
 * and args, sent as a rerun of this one, so the person doesn't have to ask the chat again. Never automatic: the fn may write.
 */
const retryable = computed(() => error.value?.code === 'not-connected' && props.run.args !== undefined && stores?.chat.current.value !== undefined);
const retrying = ref(false);
async function tryAgain(): Promise<void> {
  const session = stores?.chat.current.value;
  if (session === undefined || props.run.args === undefined || retrying.value) { return; }
  retrying.value = true;
  try {
    await stores?.chat.thread(session).invoke(props.run.fn, props.run.args, props.run.instance, props.run.id);
  } finally {
    retrying.value = false;
  }
}
const canBackground = computed(() => props.run.allowed?.background === true && !props.run.background && !isSettled(props.run.status));
</script>

<template>
  <article
    :id="`r-${run.id}`" class="run-card" :class="[`status-${status}`, { active, collapsed, asking: run.asking === true, stopped: stopped !== undefined, retried: run.retried === true }]" data-testid="run-card" :data-run="run.id" :data-fn="run.fn" :data-status="status"
    :aria-label="`${label}: ${words}`"
  >
    <header class="line">
      <!-- the whole line opens and closes the card; the fn is in its foot (About this fn) -->
      <span class="lead" @click="emit('toggle', !collapsed)"><RunDot :status="status" /><span class="fn-name" :title="run.fn" data-testid="run-fn">{{ label }}</span></span>
      <button type="button" class="summary" :class="{ 'has-hint': inputHint !== undefined }" :title="byline === '' ? undefined : byline" :aria-describedby="inputHint === undefined ? undefined : inputId" :aria-label="`${collapsed ? 'Show' : 'Hide'} ${label}: ${words}`" :aria-expanded="collapsed ? 'false' : 'true'" data-testid="run-line" @click="emit('toggle', !collapsed)">
        <span v-if="stopped !== undefined" class="about stopped-text" data-testid="run-stopped" :title="stopped">Stopped · {{ stopped }}</span>
        <!-- a failure the agent tried again after: said softly, with the failure kept in the tooltip -->
        <span v-else-if="error && run.retried === true" class="about retried-text" data-testid="run-failed-retried" :title="error.message">Failed, retried · {{ error.message }}</span>
        <span v-else-if="error" class="about error-text" :title="error.message">{{ error.message }}</span>
        <span v-else-if="declined !== undefined" class="about" data-testid="run-declined" :title="declined">{{ declined }}</span>
        <span v-else-if="invalid" class="about retried-text" data-testid="run-retried" :title="invalidLine(invalid)">{{ invalidSummary(invalid) }}</span>
        <span v-else-if="doneWords !== undefined" class="about done-text" data-testid="run-done-words" :title="inputHint">{{ doneWords }}</span>
        <span v-else-if="about !== ''" class="about" :title="about">{{ about }}</span>
        <!-- the input summary of an action whose done words have the line: its description, and a tooltip on keyboard focus -->
        <span v-if="inputHint !== undefined" :id="inputId" class="input-hint" role="tooltip" data-testid="run-input-hint">{{ inputHint }}</span>
      </button>
      <span class="metrics">
        <span v-if="run.background" class="tag" data-testid="background-tag" title="Running in the background"><UiIcon name="to-background" :size="12" /> background</span>
        <span v-if="instance" class="instance" data-testid="run-instance" :title="`Ran on ${run.system ?? 'its system'}@${instance}`">@{{ instance }}</span>
        <span v-if="run.attempt > 1" class="attempt" :title="`Attempt ${run.attempt}`">×{{ run.attempt }}</span>
        <span v-if="run.edited" class="tag edited-tag" data-testid="run-edited-tag" title="Its args were changed when it was approved"><UiIcon name="edit" :size="12" /> edited</span>
        <ApprovalWait v-if="run.status === 'awaiting-approval' && (run.raisedAt ?? run.createdAt) !== undefined" compact :since="run.raisedAt ?? run.createdAt ?? 0" :left="run.timeLeft" />
        <span v-if="elapsed !== undefined" class="elapsed" :class="{ ticking: active }">{{ formatDuration(elapsed) }}</span>
        <RunCostTag class="cost" :run="run" />
      </span>
      <UiIconButton v-if="retryable" size="sm" icon="refresh" label="Try again" data-testid="run-try-again" :disabled="retrying" @click="tryAgain()" />
      <UiIconButton v-if="canBackground" size="sm" icon="to-background" label="Move to background" @click="emit('background')" />
      <!-- every card opens: at least its foot (Details, About this fn) is below its line -->
      <UiIconButton size="sm" :icon="collapsed ? 'chevron-down' : 'chevron-up'" :label="collapsed ? 'Expand' : 'Collapse'" @click="emit('toggle', !collapsed)" />
    </header>
    <div v-if="!collapsed" class="body">
      <p v-if="showInput" class="input" data-testid="run-input">{{ inputHint }}</p>
      <EditedArgs v-if="run.edited" :edited="run.edited" :after="run.args" compact />
      <p v-if="showStatus" class="status" data-testid="run-status"><span :class="{ shimmer: active }">{{ words }}</span></p>
      <p v-if="showNotice" class="notice" data-testid="run-notice"><UiIcon name="clock" :size="13" /><span>{{ notice }}</span></p>
      <div v-if="streamed.length > 0" class="streamed" data-testid="run-streamed" aria-live="polite">
        <p v-for="(line, i) in streamed" :key="i" class="streamed-line">{{ line }}</p>
      </div>
      <RunProgress v-if="run.progress && !isSettled(run.status)" :progress="run.progress" />
      <!-- watch it live: a plan as it is written, an agent's own chat -->
      <RunWatch v-if="view === undefined && resultView === undefined" :run="run" compact />
      <!-- its own Stop, Pause and Resume while it is going, for its person or an admin -->
      <RunControlsBar v-if="controls" :run="run.id" :status="run.status" :stopped="run.stopped" compact />
      <SubagentPanel v-if="subagent" :run="run" :now="now" />
      <RendererHost v-if="view" :view="view" :label="label" @inspect="emit('open')" />
      <RendererHost v-else-if="resultView" :view="resultView" :label="label" @inspect="emit('open')" />
      <TableResult v-else-if="rows" :value="result ?? null" :fn="run.fn" :args="run.args" :title="label" :view-key="run.id" />
      <UiCodeBlock v-else-if="fileCode" class="file-code" :code="fileCode.code" :language="fileCode.language" :filename="fileCode.path" :max-height="320" data-testid="run-file-code" />
      <UiDataView v-else-if="showResult && briefIsData" :value="result" :label="`${label} result`" compact :max-height="320" place="chat-card" data-testid="run-result-data" />
      <pre v-else-if="showResult" class="brief">{{ brief }}</pre>
      <footer class="foot">
        <button type="button" class="foot-link" data-testid="run-card-details" @click="emit('open')"><UiIcon name="info" :size="13" />Details</button>
        <button v-if="fnModal" type="button" class="foot-link" data-testid="run-card-about-fn" @click="fnModal.open(run.fn)"><UiIcon name="fn" :size="13" />About this fn</button>
        <OpenInFiles v-if="readSpot" :path="readSpot.path" :instance="readSpot.instance" :lines="readSpot.lines" />
      </footer>
    </div>
  </article>
</template>

<style scoped>
.run-card {
  display: grid; min-width: 0; border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface);
  animation: ui-rise-in var(--medium) var(--ease); transition: border-color var(--medium) var(--ease), box-shadow var(--medium) var(--ease);
}
.run-card.active { border-color: var(--accent-soft-strong); box-shadow: 0 0 0 3px var(--accent-soft); animation: ui-rise-in var(--medium) var(--ease), card-glow 2.4s var(--ease-in-out) infinite; }
.run-card.status-failed { border-color: var(--danger-soft); }
.run-card.status-failed.retried { border-color: var(--border); }
/* refused input the agent retries: quiet, dashed, never red */
.run-card.status-invalid-input { border-style: dashed; background: transparent; }
.run-card.status-invalid-input .lead { opacity: 0.7; }
/* a result its fn's own check stopped: the reason is for the person, in a calm warning, not an error */
.run-card.stopped { border-color: var(--warn-soft); }
.stopped-text { color: var(--warn); }
.run-card.status-awaiting-approval, .run-card.asking { border-color: var(--warn-soft); }
.run-card.status-done { animation: ui-rise-in var(--medium) var(--ease); }
@keyframes card-glow { 0%, 100% { box-shadow: 0 0 0 3px var(--accent-soft); } 50% { box-shadow: 0 0 0 1px var(--accent-soft); } }
.line { display: flex; align-items: center; gap: var(--space-1); min-width: 0; padding: 2px var(--space-1) 2px 0; }
.summary {
  display: flex; align-items: center; gap: var(--space-2); flex: 1; min-width: 0; min-height: 40px; padding: 0 var(--space-2) 0 var(--space-1);
  border: 0; border-radius: var(--radius); background: transparent; color: var(--text); text-align: left;
}
.summary:focus-visible { outline: none; box-shadow: inset var(--ring); }
.lead { display: inline-flex; align-items: center; gap: var(--space-2); flex: none; min-width: 0; max-width: 55%; padding-left: var(--space-3); }
.lead { cursor: pointer; }
/* a long fn name (an MCP action's) shortens with an ellipsis inside the lead, never over the line's summary */
.fn-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--text-sm); font-weight: var(--weight-medium); }
.foot { display: flex; flex-wrap: wrap; gap: var(--space-3); }
.foot-link { display: inline-flex; align-items: center; gap: 4px; min-height: 24px; padding: 2px 0; border: 0; background: transparent; color: var(--accent); font-size: var(--text-xs); cursor: pointer; }
.foot-link:hover { text-decoration: underline; }
.foot-link:focus-visible { outline: none; box-shadow: var(--ring); border-radius: var(--radius-sm); }
.about { flex: 1; min-width: 0; color: var(--text-dim); font-size: var(--text-sm); font-family: var(--mono); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.error-text { color: var(--danger); font-family: var(--font); }
/* an outside action's done words are plain words, not args */
.done-text { color: var(--text); font-family: var(--font); }
.summary.has-hint { position: relative; }
/* the input summary: read as the line's description; seen as a tooltip when the line has keyboard focus (hover has the title) */
.input-hint {
  position: absolute; left: var(--space-1); top: calc(100% + 2px); z-index: 2; max-width: min(60ch, 100%); padding: 2px var(--space-2);
  border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--surface-2); color: var(--text-dim);
  font-family: var(--mono); font-size: var(--text-xs); overflow-wrap: anywhere; white-space: normal; pointer-events: none;
  clip-path: inset(50%); width: 1px; height: 1px; overflow: hidden;
}
.summary:focus-visible .input-hint { clip-path: none; width: auto; height: auto; overflow: visible; }
.input { margin: 0; color: var(--text-dim); font-family: var(--mono); font-size: var(--text-xs); overflow-wrap: anywhere; }
.retried-text { color: var(--text-faint); font-family: var(--font); font-style: italic; }
.metrics { display: flex; align-items: center; gap: var(--space-2); flex: none; color: var(--text-faint); font-size: var(--text-xs); font-variant-numeric: tabular-nums; }
.attempt { color: var(--warn); }
.edited-tag { color: var(--accent); }
.instance { padding: 0 6px; border-radius: var(--radius-full); background: var(--surface-2); color: var(--text-dim); font-family: var(--mono); max-width: 12ch; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ticking { color: var(--accent); }
.body { display: grid; gap: var(--space-2); min-width: 0; padding: 0 var(--space-3) var(--space-3); }
.notice { display: flex; align-items: center; gap: var(--space-1); margin: 0; color: var(--text-dim); font-size: var(--text-xs); }
.status { margin: 0; color: var(--text-dim); font-size: var(--text-sm); overflow-wrap: anywhere; }
/* what an agent run is writing now: its last two lines, quiet */
.streamed { display: grid; gap: 2px; min-width: 0; padding-left: var(--space-2); border-left: 2px solid var(--accent-soft-strong); }
.streamed-line { margin: 0; color: var(--text-faint); font-size: var(--text-xs); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tag {
  display: inline-flex; align-items: center; gap: 2px; padding: 0 6px; border-radius: var(--radius-full);
  background: var(--surface-2); color: var(--text-dim); font-size: var(--text-xs); vertical-align: 1px;
}
.shimmer {
  background: linear-gradient(90deg, var(--text-dim) 40%, var(--text-faint) 50%, var(--text-dim) 60%) 0 0 / 300% 100%;
  -webkit-background-clip: text; background-clip: text; color: transparent; animation: ui-shimmer 2.2s linear infinite;
}
.brief {
  margin: 0; max-height: 200px; overflow: auto; padding: var(--space-2) var(--space-3); border-radius: var(--radius-sm); background: var(--code-bg);
  font-family: var(--mono); font-size: var(--text-xs); white-space: pre-wrap; overflow-wrap: anywhere;
}
/* a cite's "Show in result" brought it here: lit for a moment */
.run-card.cite-target { animation: ui-flash 1.6s var(--ease); box-shadow: var(--ring); }
</style>
