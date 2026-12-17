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
 */
import type { PlanAnswer, PlanReason, QualifiedName, RunId } from '@fnloom/core';
import { computed, nextTick, ref, watch } from 'vue';
import LoadState from '../../../admin/components/LoadState.vue';
import { useStores } from '../../../state/stores.ts';
import { copyText, UiButton, UiDialog, UiSegmented, UiTabs, type TabItem } from '../../../ui/index.ts';
import { exportName, outlineItems, outlineRows, planLine, stagedWaiting } from '../../logic/plans.ts';
import PlanContextList from './PlanContextList.vue';
import PlanGraph from './PlanGraph.vue';
import PlanQuestionRow from './PlanQuestionRow.vue';
import PlanRuledOutGroup from './PlanRuledOutGroup.vue';
import PlanResearchButton from './PlanResearchButton.vue';
import PlanStagedList from './PlanStagedList.vue';
import PlanResearchRuns from './PlanResearchRuns.vue';

const props = withDefaults(defineProps<{ run: RunId; canDeepen?: boolean }>(), { canDeepen: true });
const open = defineModel<boolean>('open', { required: true });
const emit = defineEmits<{ deeper: [under: QualifiedName | undefined] }>();

const { context, toasts } = useStores();
const plans = context.plans;
const view = ref<'outline' | 'graph'>('outline');
const VIEWS = [{ value: 'outline', label: 'Outline', icon: 'list' }, { value: 'graph', label: 'Graph', icon: 'graph' }] as const;
type PlanTab = 'questions' | 'staged' | 'context';
const tab = ref<PlanTab>('questions');

watch([open, () => props.run], ([isOpen]) => { if (isOpen) void plans.show(props.run); }, { immediate: true });
context.follow();

const plan = computed(() => (plans.open.value.value?.run === props.run ? plans.open.value.value.plan : undefined));
const items = computed(() => (plan.value === undefined ? [] : outlineItems(outlineRows(plan.value))));
const deeper = computed(() => new Set(plans.deeper.value));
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
          <PlanStagedList :run="run" :staged="plan.staged" />
          <PlanResearchRuns :plan="plan" />
        </template>
        <PlanContextList v-else-if="tab === 'context'" :run="run" :revision="plan.revision" />
        <div v-if="tab === 'questions'" class="top">
          <p class="line" data-testid="plan-dialog-counts">{{ planLine(plan) }}</p>
          <UiSegmented v-model="view" :options="VIEWS" label="Plan view" data-testid="plan-view" />
        </div>
        <ul v-if="tab === 'questions' && view === 'outline'" class="outline" data-testid="plan-outline">
          <template v-for="(item, index) in items" :key="item.kind === 'row' ? `${item.row.question.name}-${index}` : `ruled-${item.by.name}`">
            <PlanQuestionRow
              v-if="item.kind === 'row'" :row="item.row" :busy="plans.busyQuestion.value === item.row.question.name"
              :deeper="deeper.has(item.row.question.name)" :can-deepen="canDeepen"
              @answer="answer({ answer: $event })" @reason="answer({ reason: $event })" @deeper="emit('deeper', $event)" @jump="jump"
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
    <template v-if="tab === 'questions'" #footer>
      <UiButton variant="ghost" icon="copy" data-testid="plan-copy" @click="copy">Copy markdown</UiButton>
      <UiButton variant="ghost" icon="download" data-testid="plan-export" @click="download">Export</UiButton>
      <PlanResearchButton v-if="plan" :run="run" :description="plan.description" :target="plan.target" />
      <UiButton v-if="canDeepen" icon="tree" data-testid="plan-deeper" @click="emit('deeper', undefined)">Plan deeper</UiButton>
    </template>
  </UiDialog>
</template>

<style scoped>
.plan { display: grid; gap: var(--space-3); min-width: 0; }
.top { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2); }
.line { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.outline { display: grid; margin: 0; padding: 0; border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); list-style: none; overflow: hidden; }
</style>
