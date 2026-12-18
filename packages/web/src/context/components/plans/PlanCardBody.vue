<script setup lang="ts">
/**
 * A plan on a chat card: what it is for, "N answered · M open · K decisions to make now" (and why it stopped, when a
 * limit stopped it), Open (the plan modal: outline and graph), Plan deeper (runs `hub/plan_expand` in the chat,
 * so its progress shows on a card of its own; the plan's card redraws when it is done, since its run's saved result
 * changes) and Research (the research form, `PlanResearchButton`); under the counts, its latest research (waiting for
 * approval on its card when `hub/plan` started it with the plan, running, or how it ended). The chat agent's planning guide names these buttons
 * (packages/hub/context/planning.md), so keep the two in step. Outside the app (a component test) Open and Research have
 * nothing to open and are left out.
 */
import { PLAN_STOP_WORDS, type ContextPlan, type QualifiedName, type RunId } from '@fnloom/core';
import { computed, ref } from 'vue';
import { useStoresIfAny } from '../../../state/stores.ts';
import { UiButton, UiIcon } from '../../../ui/index.ts';
import { countsLine, researchLine } from '../../logic/plans.ts';
import PlanDialog from './PlanDialog.vue';
import PlanResearchButton from './PlanResearchButton.vue';

const props = withDefaults(defineProps<{
  /** The run of hub/plan whose result the plan is. */
  planRun: RunId;
  plan: ContextPlan;
  /** A line above the description (a deeper planning's card says what it did). */
  lead?: string;
}>(), { lead: '' });
const emit = defineEmits<{ deeper: [under: QualifiedName | undefined, model?: string] }>();

const stores = useStoresIfAny();
const open = ref(false);
const limited = computed(() => (props.plan.stop === 'complete' ? '' : PLAN_STOP_WORDS[props.plan.stop]));
/** Its latest research: waiting on its card, running, or how it ended. */
const research = computed(() => researchLine(props.plan));
const researchState = computed(() => props.plan.research.at(-1)?.status);
const deepening = ref(false);

function deeper(under: QualifiedName | undefined, model?: string): void {
  open.value = false;
  deepening.value = true;
  emit('deeper', under, model);
  setTimeout(() => { deepening.value = false; }, 1500);
}
</script>

<template>
  <section class="plan-card" data-testid="plan-card" :data-run="planRun">
    <p v-if="lead !== ''" class="lead">{{ lead }}</p>
    <div class="title">
      <UiIcon name="tree" :size="16" />
      <p class="description" :title="plan.description">{{ plan.description }}</p>
    </div>
    <p class="counts" data-testid="plan-card-counts">
      <strong>{{ countsLine(plan.counts) }}</strong>
      <span v-if="plan.counts.ruledOut > 0"> · {{ plan.counts.ruledOut }} ruled out</span>
    </p>
    <p v-if="limited !== ''" class="limited" data-testid="plan-card-stop">{{ limited }}; Plan deeper goes on from there.</p>
    <p v-if="research !== ''" class="research" :data-state="researchState" data-testid="plan-card-research">{{ research }}</p>
    <div class="actions">
      <UiButton v-if="stores" size="sm" variant="primary" icon="maximize" data-testid="plan-card-open" @click="open = true">Open</UiButton>
      <UiButton size="sm" icon="tree" :loading="deepening" data-testid="plan-card-deeper" @click="deeper(undefined)">Plan deeper</UiButton>
      <PlanResearchButton v-if="stores" size="sm" :run="planRun" :description="plan.description" :target="plan.target" />
    </div>
    <PlanDialog v-if="stores && open" v-model:open="open" :run="planRun" @deeper="deeper" />
  </section>
</template>

<style scoped>
.plan-card { display: grid; gap: var(--space-2); min-width: 0; padding: var(--space-3); }
.lead { margin: 0; color: var(--text-dim); font-size: var(--text-xs); }
.title { display: flex; align-items: flex-start; gap: var(--space-2); min-width: 0; color: var(--accent); }
.title :deep(svg) { flex: none; margin-top: 3px; }
.description {
  margin: 0; color: var(--text); font-weight: var(--weight-medium); line-height: 1.4; overflow-wrap: anywhere;
  display: -webkit-box; -webkit-line-clamp: 3; line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden;
}
.counts { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.counts strong { color: var(--text); font-weight: var(--weight-medium); }
.limited { margin: 0; color: var(--warn); font-size: var(--text-xs); }
.research { margin: 0; color: var(--text-dim); font-size: var(--text-xs); overflow-wrap: anywhere; display: -webkit-box; -webkit-line-clamp: 3; line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
.research[data-state='waiting'] { color: var(--accent); }
.actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }
</style>
