<script setup lang="ts">
/**
 * The hub's own approval card for a plan's research (`hub/ctx_plan_research`), drawn as a system's approval component
 * would be (`ApprovalView`'s props): what the hub says it would do (its preview), then the research's fields
 * (`PlanResearchForm`): the context it searches, the systems and instances it reads with, the group it stages into
 * (with whether items there wait for a manager, from the preview), and its limits with their ceilings. The plan and the
 * question it focuses on can't be changed. "Approve with changes" sends the edited call, which the hub checks again
 * (a refusal shows here); Deny takes an optional reason.
 */
import { Json, PlanResearchArgs, type ApprovalPreview as Preview } from '@fnloom/core';
import type { ApprovalOutcome } from '@fnloom/sdk';
import { computed, onMounted, ref, watch } from 'vue';
import { researchArgs, researchDraft, type ResearchDraft } from '../../context/logic/research.ts';
import PlanResearchForm from '../../context/components/plans/PlanResearchForm.vue';
import { useStores } from '../../state/stores.ts';
import { UiButton, UiInput } from '../../ui/index.ts';
import PreviewParts from './PreviewParts.vue';

const props = defineProps<{
  approval: string;
  args: Json;
  preview: Preview | undefined;
  editable: boolean;
  answer: (input: { readonly approve: boolean; readonly args?: Json; readonly reason?: string }) => Promise<ApprovalOutcome>;
}>();

const { context } = useStores();
const plans = context.plans;
const asked = computed(() => {
  const parsed = PlanResearchArgs.safeParse(props.args);
  return parsed.success ? parsed.data : undefined;
});
const draft = ref<ResearchDraft | undefined>(undefined);
const busy = ref(false);
const problem = ref('');
const againWhy = ref('');
const denying = ref(false);
const reason = ref('');

const choices = computed(() => plans.choices.value.value);
const groups = computed(() => context.groups.tree.value.value?.groups ?? []);
/** The call as the form has it now, or why it doesn't fit. */
const edited = computed(() => (draft.value === undefined || asked.value === undefined ? undefined : researchArgs(draft.value, { run: asked.value.run, focus: asked.value.focus, limits: asked.value.limits })));
const changed = computed(() => edited.value?.ok === true && JSON.stringify(edited.value.args) !== JSON.stringify(asked.value));

function reset(): void {
  const options = choices.value;
  draft.value = options === undefined || asked.value === undefined ? undefined : researchDraft(options, asked.value, asked.value.target);
}
watch([choices, () => props.approval], reset, { immediate: true });
onMounted(() => { void plans.loadChoices(); void context.groups.load(true); });

async function send(input: { readonly approve: boolean; readonly args?: Json; readonly reason?: string }): Promise<void> {
  busy.value = true;
  problem.value = '';
  try {
    const outcome = await props.answer(input);
    againWhy.value = outcome.status === 'asked-again' ? outcome.why : '';
  } catch (error) {
    problem.value = error instanceof Error ? error.message : String(error);
  } finally {
    busy.value = false;
  }
}

function approve(): void {
  const read = edited.value;
  if (read !== undefined && !read.ok) { problem.value = read.problem; return; }
  void send(changed.value && read?.ok === true ? { approve: true, args: Json.parse(read.args) } : { approve: true });
}
</script>

<template>
  <div class="research-approval" data-testid="plan-research-approval">
    <PreviewParts v-if="preview" :parts="preview.parts" />
    <template v-if="editable && draft && choices">
      <p class="note">Change what it reads or where it stages before it starts; the hub checks the changed research again.</p>
      <PlanResearchForm v-model="draft" :choices="choices" :groups="groups" />
    </template>
    <p v-if="againWhy !== ''" class="asked" role="status">{{ againWhy }}</p>
    <p v-if="problem !== ''" class="problem" role="alert" data-testid="plan-research-problem">{{ problem }}</p>
    <UiInput v-if="denying" v-model="reason" label="Why not? (optional)" placeholder="Tell the agent what to do instead" size="sm" />
    <div class="buttons">
      <UiButton v-if="changed" size="sm" variant="ghost" @click="reset">Undo my changes</UiButton>
      <UiButton size="sm" :variant="denying ? 'danger' : 'secondary'" :disabled="busy" data-testid="plan-research-deny" @click="denying ? send({ approve: false, reason: reason.trim() }) : (denying = true)">Deny</UiButton>
      <UiButton size="sm" variant="primary" icon="check" :loading="busy" data-testid="plan-research-approve" @click="approve">{{ changed ? 'Approve with changes' : 'Approve' }}</UiButton>
    </div>
  </div>
</template>

<style scoped>
.research-approval { display: grid; gap: var(--space-3); min-width: 0; }
.note { margin: 0; color: var(--text-dim); font-size: var(--text-xs); }
.asked { margin: 0; color: var(--warn); font-size: var(--text-sm); }
.problem { margin: 0; padding: var(--space-2) var(--space-3); border-radius: var(--radius-sm); background: var(--danger-soft); color: var(--danger); font-size: var(--text-sm); }
.buttons { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: var(--space-2); }
</style>
