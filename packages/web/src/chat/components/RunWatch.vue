<script setup lang="ts">
/**
 * "Watch it live" for a run, wherever it shows (its details, its chat card, its background chip's menu), said plainly so
 * it is found (`logic/watch.ts`):
 * - a plan (`hub/plan`): "Watch the plan" while it is written opens the plan viewer on the plan so far, questions
 *   appearing as they are written (`PlanDialog`); "Open the plan" once it is done. A plan made with research names its
 *   research run ("Its research") and its agent's chat; while the plan is written, that its research starts after.
 * - a run that hosts an agent in a chat of its own (a subagent, a plan's research): "Watch the agent" opens that chat,
 *   live while it works (`SubagentOpenLink`, for the run's person or an admin).
 * - an agent run with its own conversation (`transcript`, a saved llm fn another run called): "Watch the agent" opens
 *   the run's Transcript tab (`transcript`), live while it runs.
 * Outside the app (a component test) the plan viewer has nothing to open and is left out; the button still shows.
 */
import { computed, ref } from 'vue';
import { useStoresIfAny } from '../../state/stores.ts';
import { UiButton } from '../../ui/index.ts';
import PlanDialog from '../../context/components/plans/PlanDialog.vue';
import { isLive, planResearch, watchKind, watchLabel } from '../logic/watch.ts';
import type { RunView } from '../logic/runs.ts';
import type { RunId } from '@fnloom/core';
import SubagentOpenLink from './limits/SubagentOpenLink.vue';

const props = withDefaults(defineProps<{
  run: RunView;
  /** The run has a Transcript tab here (its details): an agent run's "Watch the agent" opens it. */
  transcript?: boolean;
  /** Smaller, for a card's body or a chip's menu. */
  compact?: boolean;
}>(), { transcript: false, compact: false });
const emit = defineEmits<{ transcript: []; run: [id: RunId] }>();

const stores = useStoresIfAny();
const kind = computed(() => watchKind(props.run, props.transcript));
const live = computed(() => isLive(props.run));
const research = computed(() => planResearch(props.run));
const planOpen = ref(false);
</script>

<template>
  <div v-if="kind" class="watch" :class="{ compact }" data-testid="run-watch" :data-kind="kind" :data-live="live ? 'yes' : 'no'">
    <template v-if="kind === 'plan'">
      <UiButton :size="compact ? 'sm' : 'md'" :variant="live ? 'primary' : 'secondary'" :icon="live ? 'eye' : 'list'" data-testid="run-watch-plan" @click="planOpen = true">{{ watchLabel('plan', live) }}</UiButton>
      <template v-if="research?.run">
        <UiButton size="sm" variant="ghost" icon="search" data-testid="run-watch-research" @click="research?.run && emit('run', research.run)">Its research</UiButton>
        <SubagentOpenLink :run="research.run" fn="hub/plan_research" :status="research.live ? 'running' : 'done'" prominent />
      </template>
      <p v-else-if="research?.asked && live" class="note" data-testid="run-watch-research-later">Its research starts once the plan is written, after you approve it on its card.</p>
      <PlanDialog v-if="stores && planOpen" v-model:open="planOpen" :run="run.id" :can-deepen="false" />
    </template>
    <template v-else-if="kind === 'agent'">
      <SubagentOpenLink :run="run.id" :fn="run.fn" :status="run.status" prominent />
      <p v-if="run.status === 'awaiting-approval' || run.status === 'queued'" class="note" data-testid="run-watch-agent-later">Its agent's chat opens here once it starts.</p>
    </template>
    <UiButton v-else :size="compact ? 'sm' : 'md'" :variant="live ? 'primary' : 'secondary'" :icon="live ? 'eye' : 'chat'" data-testid="run-watch-transcript" @click="emit('transcript')">{{ watchLabel('transcript', live) }}</UiButton>
  </div>
</template>

<style scoped>
.watch { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); min-width: 0; }
.note { flex: 1 1 100%; margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.compact .note { font-size: var(--text-xs); }
</style>
