<script setup lang="ts">
/**
 * A plan, opened from its chat card or the Context page's Plans tab (`v-model:open`): what it is for and its counts,
 * then two views. Outline: every question indented under the option that raised it, its options as chips to pick (one
 * or more), a text area for the person's own detail, a link to each question's context item, and the questions a pick
 * ruled out gathered into one collapsed row under it (opened: each compactly, its reason editable, and a way to take
 * the pick back). Graph: the same plan as boxes and edges. Answers save at once and the
 * plan redraws with what the hub answered (what they ruled out, what came back, where planning deeper would help).
 * "Plan deeper" (the whole plan, or "here" on one question), Research (the plan agent, `PlanResearchButton`) and the
 * markdown export are in the footer. Two more tabs beside the questions: Staged context (what the plan's research found,
 * waiting for approval, with each item's choice and the approve buttons, and the research runs under it) and Context (a
 * search within the plan's context).
 *
 * The plan's people-only notes are read beside it (`ContextPlansStore.notes`): each question shows its own (a
 * recommendation, why it matters, pictures, files, a before/after slider, each option's pros and cons) and offers the
 * knob menu; a knob runs as the person's own run (`hub/plan_knob`) with a spinner on that question, then a toast
 * with Undo. "Research this more" opens the research form on that question, filled from the plan's last research. The
 * Staged tab shows each item's quotes, attachments and the item it matched, side by side. "Plan deeper" uses the model
 * picked above the outline (blank: the Plan role's).
 *
 * A plan still being written (its `hub/plan` run going on: the hub gives it `live`, the plan so far) opens to watch it
 * grow: it is read again every couple of seconds, so questions appear as they are written, with a line saying so; it
 * can't be answered, planned deeper, researched or exported until it is done, and then it turns into the plan itself.
 */
import { Json, PlanKnobResult, type PlanAnswer, type PlanKnobArgs, type PlanReason, type PlanResearchArgs, type QualifiedName, type RunId } from '@fnloom/core';
import { HUB_FNS } from '../../../chat/logic/hub-fns.ts';
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import LoadState from '../../../admin/components/LoadState.vue';
import { useStores } from '../../../state/stores.ts';
import { PersonRuns, runsDeps } from '../../../system-pages/runs.ts';
import { copyText, UiButton, UiDialog, UiSegmented, UiSpinner, UiTabs, type TabItem } from '../../../ui/index.ts';
import { exportName, outlineItems, outlineRows, planLine, stagedWaiting } from '../../logic/plans.ts';
import { KNOB_DOING, knobArgs, notesByQuestion, notesByStaged, type KnobMenuEntry } from '../../logic/plan-notes.ts';
import PlanModelField from './PlanModelField.vue';
import PlanContextList from './PlanContextList.vue';
import PlanGraph from './PlanGraph.vue';
import PlanQuestionRow from './PlanQuestionRow.vue';
import PlanRuledOutGroup from './PlanRuledOutGroup.vue';
import PlanResearchButton from './PlanResearchButton.vue';
import PlanStagedList from './PlanStagedList.vue';
import PlanResearchRuns from './PlanResearchRuns.vue';

const props = withDefaults(defineProps<{ run: RunId; canDeepen?: boolean }>(), { canDeepen: true });
const open = defineModel<boolean>('open', { required: true });
const emit = defineEmits<{ deeper: [under: QualifiedName | undefined, model?: string] }>();

const { chat, context, toasts } = useStores();
const runs = new PersonRuns(runsDeps(chat));
onBeforeUnmount(() => { runs.close(); });
const plans = context.plans;
const view = ref<'outline' | 'graph'>('outline');
const VIEWS = [{ value: 'outline', label: 'Outline', icon: 'list' }, { value: 'graph', label: 'Graph', icon: 'graph' }] as const;
type PlanTab = 'questions' | 'staged' | 'context';
const tab = ref<PlanTab>('questions');

watch([open, () => props.run], ([isOpen]) => { if (isOpen) void plans.show(props.run); }, { immediate: true });
context.follow();

const plan = computed(() => (plans.open.value.value?.run === props.run ? plans.open.value.value.plan : undefined));
/** Still being written: the plan so far, read again while the viewer is open until it is done. */
const live = computed(() => plans.open.value.value?.run === props.run && plans.open.value.value.live === true);
/** How often a plan being written is read again. */
const LIVE_EVERY = 2_000;
let liveTimer: ReturnType<typeof setInterval> | undefined;
watch([open, live], ([isOpen, isLive]) => {
  if (isOpen && isLive && liveTimer === undefined) liveTimer = setInterval(() => { void plans.show(props.run); }, LIVE_EVERY);
  if ((!isOpen || !isLive) && liveTimer !== undefined) { clearInterval(liveTimer); liveTimer = undefined; }
}, { immediate: true });
onBeforeUnmount(() => { if (liveTimer !== undefined) clearInterval(liveTimer); });
const items = computed(() => (plan.value === undefined ? [] : outlineItems(outlineRows(plan.value))));
const deeper = computed(() => new Set(plans.deeper.value));
const questionNotes = computed(() => notesByQuestion(plans.notes.value.value?.run === props.run ? plans.notes.value.value : undefined));
const stagedNotes = computed(() => notesByStaged(plans.notes.value.value?.run === props.run ? plans.notes.value.value : undefined));
/** The model planning deeper uses ('' for the Plan role's). */
const deeperModel = ref('');
/** The research form opened on one question (`PlanResearchButton` without its button). */
const research = ref<{ show: () => Promise<void> } | null>(null);
const researchFocus = ref<QualifiedName | undefined>(undefined);
const researchPrefill = ref<PlanResearchArgs | undefined>(undefined);

/** Plan deeper (here, or the whole plan), with the model picked. */
function goDeeper(under: QualifiedName | undefined): void {
  emit('deeper', under, deeperModel.value === '' ? undefined : deeperModel.value);
}

/** What a knob running on a question is doing, for its spinner. */
function knobbingFor(name: QualifiedName): string | undefined {
  const now = plans.knobbing.value;
  return now?.question === name ? KNOB_DOING[now.knob] : undefined;
}

/** Run a knob (or undo) on a question as the person's own run, then show what it did, with Undo. */
async function runKnob(args: PlanKnobArgs): Promise<void> {
  if (plans.knobbing.value !== undefined) return;
  plans.knobbing.value = { question: args.question, knob: args.knob };
  try {
    const outcome = await runs.run(HUB_FNS.plan_knob, Json.parse(args));
    if (!outcome.ok) { toasts.error(args.knob === 'undo' ? "Couldn't undo that" : "Couldn't change the question", outcome.problem); return; }
    const result = PlanKnobResult.safeParse(outcome.output);
    if (!result.success) { toasts.error("Couldn't read what the knob did"); return; }
    plans.knobbed(result.data);
    if (args.knob === 'undo') { toasts.ok(result.data.message); return; }
    toasts.push({ tone: 'ok', title: result.data.message, action: { label: 'Undo', run: () => { void runKnob({ run: props.run, question: args.question, knob: 'undo' }); } }, duration: 10_000 });
  } finally {
    plans.knobbing.value = undefined;
  }
}

/** A knob from a question's menu: "Research this more" opens the research form on it; any other runs. */
async function knob(name: QualifiedName, entry: KnobMenuEntry): Promise<void> {
  if (entry.knob === 'research') {
    const last = plans.notes.value.value?.research;
    researchFocus.value = name;
    researchPrefill.value = last === undefined ? undefined : { ...last, focus: name };
    await nextTick();
    await research.value?.show();
    return;
  }
  await runKnob(knobArgs(props.run, name, entry));
}
const tabs = computed<readonly TabItem<PlanTab>[]>(() => [
  { value: 'questions', label: 'Questions' },
  { value: 'staged', label: 'Staged context', count: plan.value === undefined ? 0 : stagedWaiting(plan.value) },
  { value: 'context', label: 'Context' },
]);

async function answer(change: { answer?: PlanAnswer; reason?: PlanReason }): Promise<void> {
  const outcome = await plans.answer(props.run, change);
  if (!outcome.ok) { toasts.error("Couldn't save that", outcome.problem); return; }
  const [skipped] = outcome.value.skipped;
  if (skipped !== undefined) toasts.error("Part of that wasn't saved", skipped.reason);
}

/** Show a question in the outline (from the graph, or a "shown above" row). */
async function jump(name: QualifiedName): Promise<void> {
  tab.value = 'questions';
  view.value = 'outline';
  await nextTick();
  document.querySelector(`[data-testid="plan-question"][data-question="${CSS.escape(name)}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
}

async function download(): Promise<void> {
  const markdown = await plans.markdown(props.run);
  if (markdown === undefined) { toasts.error("Couldn't export the plan"); return; }
  const url = URL.createObjectURL(new Blob([markdown], { type: 'text/markdown' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = exportName(plan.value?.description ?? 'plan');
  link.click();
  URL.revokeObjectURL(url);
}

async function copy(): Promise<void> {
  const markdown = await plans.markdown(props.run);
  if (markdown === undefined || !(await copyText(markdown))) { toasts.error("Couldn't copy the plan"); return; }
  toasts.ok('Copied the plan as markdown');
}
</script>

<template>
  <UiDialog v-model:open="open" title="Plan" :description="plan?.description ?? ''" width="min(920px, 100vw)" data-testid="plan-dialog">
    <LoadState :loading="plans.open.loading.value && plan === undefined" :problem="plans.open.problem.value" :ready="plan !== undefined" :empty="false" @retry="plans.show(run)">
      <div v-if="plan" class="plan">
        <UiTabs v-model="tab" :tabs="tabs" label="Plan" data-testid="plan-tabs" />
        <template v-if="tab === 'staged'">
          <PlanStagedList :run="run" :staged="plan.staged" :notes="stagedNotes" />
          <PlanResearchRuns :plan="plan" />
        </template>
        <PlanContextList v-else-if="tab === 'context'" :run="run" :revision="plan.revision" />
        <p v-if="live" class="live" role="status" data-testid="plan-live"><UiSpinner :size="13" />Being written: questions appear here as they are written. You can answer them once it is done.</p>
        <div v-if="tab === 'questions'" class="top">
          <p class="line" data-testid="plan-dialog-counts">{{ live ? `${plan.counts.questions} question${plan.counts.questions === 1 ? '' : 's'} so far` : planLine(plan) }}</p>
          <UiSegmented v-model="view" :options="VIEWS" label="Plan view" data-testid="plan-view" />
        </div>
        <PlanModelField v-if="tab === 'questions' && canDeepen && !live" v-model="deeperModel" label="Plans deeper with" fallback="The Plan role's model" testid="plan-deeper-model" />
        <ul v-if="tab === 'questions' && view === 'outline'" class="outline" data-testid="plan-outline">
          <template v-for="(item, index) in items" :key="item.kind === 'row' ? `${item.row.question.name}-${index}` : `ruled-${item.by.name}`">
            <PlanQuestionRow
              v-if="item.kind === 'row'" :row="item.row" :busy="live || plans.busyQuestion.value === item.row.question.name"
              :deeper="deeper.has(item.row.question.name)" :can-deepen="canDeepen && !live" :knobs="!live" :notes="questionNotes.get(item.row.question.name)" :knobbing="knobbingFor(item.row.question.name)"
              @answer="answer({ answer: $event })" @reason="answer({ reason: $event })" @deeper="goDeeper($event)" @jump="jump"
              @knob="knob(item.row.question.name, $event)" @undo="runKnob({ run, question: item.row.question.name, knob: 'undo' })"
            />
            <PlanRuledOutGroup
              v-else :group="item" :busy="plans.busyQuestion.value === item.by.name"
              @answer="answer({ answer: $event })" @reason="answer({ reason: $event })" @jump="jump"
            />
          </template>
        </ul>
        <PlanGraph v-else-if="tab === 'questions'" :plan="plan" @pick="jump" />
      </div>
    </LoadState>
    <template v-if="tab === 'questions' && !live" #footer>
      <UiButton variant="ghost" icon="copy" data-testid="plan-copy" @click="copy">Copy markdown</UiButton>
      <UiButton variant="ghost" icon="download" data-testid="plan-export" @click="download">Export</UiButton>
      <PlanResearchButton v-if="plan" :run="run" :description="plan.description" :target="plan.target" />
      <UiButton v-if="canDeepen" icon="tree" data-testid="plan-deeper" @click="goDeeper(undefined)">Plan deeper</UiButton>
    </template>
    <PlanResearchButton
      v-if="plan && !live" ref="research" :run="run" :description="plan.description" :target="plan.target" :focus="researchFocus" :prefill="researchPrefill" :button="false"
    />
  </UiDialog>
</template>

<style scoped>
.plan { display: grid; gap: var(--space-3); min-width: 0; }
.top { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2); }
.line { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.live { display: flex; align-items: center; gap: var(--space-2); margin: 0; padding: var(--space-2) var(--space-3); border-radius: var(--radius); background: var(--accent-soft); color: var(--text); font-size: var(--text-sm); }
.outline { display: grid; margin: 0; padding: 0; border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); list-style: none; overflow: hidden; }
</style>
