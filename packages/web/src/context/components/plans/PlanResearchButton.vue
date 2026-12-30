<script setup lang="ts">
/**
 * A plan's "Research" (or "Research this one more" with `focus`): a dialog with the research's fields
 * (`PlanResearchForm`), then a new chat where `hub/plan_research` runs as the person's own run. Its approval card
 * shows there first (the same fields, to change before it starts), then its progress and what it staged. `prefill`
 * starts the form from a research's args (the plan's last research, from the "Research this more" knob); without the
 * button (`button: false`), the dialog opens from `show()`. `size` is its button's (`sm` on a plan's chat card).
 */
import { HUB_FNS } from '../../../chat/logic/hub-fns.ts';
import { Json, type ContextGroupId, type PlanResearchArgs, type QualifiedName, type RunId } from '@fnloom/core';
import { computed, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { openChat } from '../../../chat/state/open-chat.ts';
import { useStores } from '../../../state/stores.ts';
import { UiButton, UiDialog, type ControlSize } from '../../../ui/index.ts';
import { researchArgs, researchDraft, type ResearchDraft } from '../../logic/research.ts';
import PlanResearchForm from './PlanResearchForm.vue';

const props = withDefaults(defineProps<{
  run: RunId; description: string; focus?: QualifiedName | undefined; target?: ContextGroupId | undefined; prefill?: PlanResearchArgs | undefined; button?: boolean;
  size?: ControlSize;
}>(), { focus: undefined, target: undefined, prefill: undefined, button: true, size: 'md' });

const { chat, context, toasts } = useStores();
const router = useRouter();
const plans = context.plans;
const open = ref(false);
const busy = ref(false);
const problem = ref('');
const draft = ref<ResearchDraft | undefined>(undefined);
const choices = computed(() => plans.choices.value.value);
const groups = computed(() => context.groups.tree.value.value?.groups ?? []);
/** Where it stages by default: the plan's group once research chose one, else the person's own. */
const home = computed(() => props.target ?? groups.value.find((group) => group.id.startsWith('people/') && group.level === 'manage')?.id ?? 'shared');

watch([open, choices, home], ([isOpen, options]) => {
  if (isOpen && options !== undefined && draft.value === undefined) draft.value = researchDraft(options, props.prefill, home.value);
});

async function show(): Promise<void> {
  open.value = true;
  draft.value = undefined;
  problem.value = '';
  await Promise.all([plans.loadChoices(), context.groups.load(true)]);
}
defineExpose({ show });

async function start(): Promise<void> {
  if (draft.value === undefined) return;
  const read = researchArgs(draft.value, { run: props.run, focus: props.focus, limits: props.prefill?.limits });
  if (!read.ok) { problem.value = read.problem; return; }
  busy.value = true;
  try {
    await openChat({ chat, push: (to) => router.push(to) }, { title: `Research: ${props.description.split('\n')[0]?.slice(0, 60) ?? 'a plan'}`, run: { fn: HUB_FNS.plan_research, args: Json.parse(read.args) } });
    open.value = false;
  } catch (error) {
    toasts.error("Couldn't start the research", error instanceof Error ? error.message : undefined);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <UiButton v-if="button" :size="size" icon="search" data-testid="plan-research" @click="show">{{ focus === undefined ? 'Research' : 'Research this more' }}</UiButton>
  <UiDialog
    v-model:open="open" :title="focus === undefined ? 'Research the plan' : 'Research this question'" width="min(640px, 100vw)" data-testid="plan-research-dialog"
    description="The plan agent reads with the systems you choose and stages what the plan needs that your context doesn't hold yet, citing each source. Nothing is added until you approve the plan."
  >
    <PlanResearchForm v-if="draft && choices" v-model="draft" :choices="choices" :groups="groups" />
    <p v-else-if="plans.choices.problem.value" class="problem" role="alert">{{ plans.choices.problem.value }}</p>
    <p v-if="problem !== ''" class="problem" role="alert" data-testid="plan-research-start-problem">{{ problem }}</p>
    <template #footer>
      <UiButton variant="ghost" @click="open = false">Cancel</UiButton>
      <UiButton variant="primary" icon="search" :disabled="draft === undefined" :loading="busy" data-testid="plan-research-start" @click="start">Start research</UiButton>
    </template>
  </UiDialog>
</template>

<style scoped>
.problem { margin: 0; padding: var(--space-2) var(--space-3); border-radius: var(--radius-sm); background: var(--danger-soft); color: var(--danger); font-size: var(--text-sm); }
</style>
