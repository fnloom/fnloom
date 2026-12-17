<script setup lang="ts">
/**
 * The plan agent's settings (Admin › Fns › hub/plan_agent › Plan agent settings): its instructions (the built-in ones
 * until changed), its model (blank: the Plan agent role's, else Chat's), how many steps it may take, the research
 * limits a run gets when it asks none and the most it may ask (minutes, US dollars, items staged, new questions), caps
 * per source, how staged items are checked against context (the Decisions model, or an LLM), how many nearest items
 * each is compared with, after how many days a staged item is checked again, and how many items one stage call may hold.
 * Save declares the agent again with them (a new version, listed under it); Reset puts every default back.
 */
import { computed, onMounted, ref, watch } from 'vue';
import LoadState from './LoadState.vue';
import { defOf, draftOf, LIMIT_FIELDS, type PlanAgentDraft } from '../../context/logic/plan-agent.ts';
import { useStores } from '../../state/stores.ts';
import { UiButton, UiCard, UiInput, UiSegmented, UiTextarea } from '../../ui/index.ts';
import { fullTime } from '../../ui/format.ts';

const { context, toasts } = useStores();
const plans = context.plans;
const view = computed(() => plans.agent.value.value);
const draft = ref<PlanAgentDraft | undefined>(undefined);
const problem = ref('');
const CHECKS = [{ value: 'decide', label: 'Decisions model' }, { value: 'llm', label: 'An LLM' }] as const;

watch(view, (now) => { if (now !== undefined) { draft.value = draftOf(now.def, now.base); problem.value = ''; } }, { immediate: true });
onMounted(() => { void plans.loadAgent(); });

async function save(): Promise<void> {
  const now = view.value;
  if (draft.value === undefined || now === undefined) return;
  const read = defOf(draft.value, now.base);
  if (!read.ok) { problem.value = read.problem; return; }
  problem.value = '';
  const outcome = await plans.saveAgent({ def: read.def });
  if (outcome.ok) toasts.ok('Saved the plan agent\'s settings', 'Research started from now on uses them.');
  else problem.value = outcome.problem;
}

async function reset(): Promise<void> {
  const outcome = await plans.saveAgent({ reset: true });
  if (outcome.ok) toasts.ok('Put the defaults back');
  else problem.value = outcome.problem;
}

function addCap(): void {
  draft.value?.caps.push({ source: '', calls: '', cost: '' });
}
</script>

<template>
  <LoadState :loading="plans.agent.loading.value && view === undefined" :problem="plans.agent.problem.value" :ready="view !== undefined" :empty="false" data-testid="plan-agent-settings" @retry="plans.loadAgent()">
    <div v-if="view && draft" class="settings">
      <p class="lead">
        The agent a plan's research runs: it reads with the read fns a research chooses and stages the cited context the plan needs.
        <template v-if="view.stored && view.updatedAt">Changed {{ fullTime(view.updatedAt) }}.</template>
        <template v-else>Its defaults are in use.</template>
      </p>
      <UiCard title="Instructions">
        <UiTextarea v-model="draft.instructions" label="What the agent is told" :rows="8" :max-rows="24" hint="Leave the built-in words to keep the default; they change with the hub." data-testid="plan-agent-instructions" />
      </UiCard>
      <UiCard title="Model and steps">
        <div class="row">
          <UiInput v-model="draft.model" label="Model" placeholder="The Plan agent role's" hint="A model id or category; blank uses the Plan agent role (else Chat)." data-testid="plan-agent-model" />
          <UiInput v-model="draft.maxIterations" type="number" label="Most steps" data-testid="plan-agent-steps" />
        </div>
      </UiCard>
      <UiCard title="Research limits">
        <p class="note">A research run gets the defaults unless it asks for others; anything it asks over a ceiling is lowered to it.</p>
        <div class="limits" role="table" aria-label="Research limits">
          <div class="limits-row head" role="row"><span role="columnheader" /><span role="columnheader">Default</span><span role="columnheader">Ceiling</span></div>
          <div v-for="field in LIMIT_FIELDS" :key="field.key" class="limits-row" role="row">
            <span role="rowheader">{{ field.label }}</span>
            <UiInput v-model="draft.defaults[field.key]" type="number" :label="`Default ${field.label.toLowerCase()}`" :data-testid="`plan-agent-default-${field.key}`" />
            <UiInput v-model="draft.ceilings[field.key]" type="number" :label="`Ceiling ${field.label.toLowerCase()}`" :data-testid="`plan-agent-ceiling-${field.key}`" />
          </div>
        </div>
      </UiCard>
      <UiCard title="Caps per source">
        <p class="note">The most one research may call or spend on a system (<code>web</code>) or a system on one instance (<code>fs/laptop</code>).</p>
        <div v-for="(cap, index) in draft.caps" :key="index" class="cap" data-testid="plan-agent-cap">
          <UiInput v-model="cap.source" label="Source" placeholder="web" />
          <UiInput v-model="cap.calls" type="number" label="Calls" />
          <UiInput v-model="cap.cost" type="number" label="US dollars" />
          <UiButton size="sm" variant="ghost" icon="x" :aria-label="`Remove ${cap.source || 'this cap'}`" @click="draft.caps.splice(index, 1)" />
        </div>
        <UiButton size="sm" variant="ghost" icon="plus" data-testid="plan-agent-add-cap" @click="addCap">Add a cap</UiButton>
      </UiCard>
      <UiCard title="Checking staged context">
        <p class="note">Each staged item is compared with its nearest items in context and marked new, updates, conflicts or already known.</p>
        <UiSegmented v-model="draft.check" :options="CHECKS" label="Checked by" data-testid="plan-agent-check" />
        <div class="row">
          <UiInput v-if="draft.check === 'llm'" v-model="draft.checkModel" label="Check model" placeholder="The Planning role's" data-testid="plan-agent-check-model" />
          <UiInput v-model="draft.nearest" type="number" label="Nearest items compared" />
          <UiInput v-model="draft.recheckDays" type="number" label="Re-check after days" />
          <UiInput v-model="draft.maxStagedPerCall" type="number" label="Items per stage call" />
        </div>
      </UiCard>
      <UiCard title="Versions">
        <p v-if="view.versions.length === 0" class="note">No versions yet.</p>
        <ol v-else class="versions" data-testid="plan-agent-versions">
          <li v-for="one in view.versions.slice(0, 8)" :key="one.version">Version {{ one.version }} · {{ fullTime(one.at) }}</li>
        </ol>
      </UiCard>
      <p v-if="problem !== ''" class="problem" role="alert" data-testid="plan-agent-problem">{{ problem }}</p>
      <div class="actions">
        <UiButton variant="ghost" :disabled="!view.stored" :loading="plans.savingAgent.busy.value" data-testid="plan-agent-reset" @click="reset">Reset to default</UiButton>
        <UiButton variant="primary" icon="check" :loading="plans.savingAgent.busy.value" data-testid="plan-agent-save" @click="save">Save</UiButton>
      </div>
    </div>
  </LoadState>
</template>

<style scoped>
.settings { display: grid; gap: var(--space-3); min-width: 0; }
.lead, .note { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.row { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: var(--space-2); align-items: start; }
.limits { display: grid; gap: var(--space-2); }
.limits-row { display: grid; grid-template-columns: minmax(90px, 1fr) minmax(0, 1fr) minmax(0, 1fr); gap: var(--space-2); align-items: end; }
.limits-row.head { color: var(--text-dim); font-size: var(--text-xs); }
.limits-row :deep(label) { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
.cap { display: grid; grid-template-columns: minmax(0, 2fr) minmax(0, 1fr) minmax(0, 1fr) auto; gap: var(--space-2); align-items: end; }
.versions { display: grid; gap: 2px; margin: 0; padding-left: var(--space-4); color: var(--text-dim); font-size: var(--text-sm); }
.problem { margin: 0; padding: var(--space-2) var(--space-3); border-radius: var(--radius-sm); background: var(--danger-soft); color: var(--danger); font-size: var(--text-sm); }
.actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: var(--space-2); }
</style>
