<script setup lang="ts">
/**
 * The fields of a plan's research (`hub/ctx_plan_research`), shared by the plan's Research form and the research's
 * approval card: what the person wants looked at, which context it searches (all, some groups, none), what it reads
 * with (every system with read fns, or chosen ones, each on all its instances or some), the group it stages into, the
 * model the plan agent uses (the app's model picker: the person's models, deprecated ones hidden; or the agent's own), and
 * its limits (blank: the plan agent's defaults, each shown with the most it may ask). Edits the draft in place
 * (`logic/research.ts` turns it into args).
 */
import type { ContextGroupView, PlanResearchChoices } from '@fnloom/core';
import { computed } from 'vue';
import { UiInput, UiSegmented, UiSelect, UiTextarea } from '../../../ui/index.ts';
import { RESEARCH_LIMITS, type ResearchDraft } from '../../logic/research.ts';
import PlanModelField from './PlanModelField.vue';

const props = defineProps<{ choices: PlanResearchChoices; groups: readonly ContextGroupView[] }>();
const draft = defineModel<ResearchDraft>({ required: true });


const SOURCES = [{ value: 'all', label: 'All context' }, { value: 'groups', label: 'These groups' }, { value: 'none', label: 'None' }] as const;
const SYSTEMS = [{ value: 'all', label: 'Every system with reads' }, { value: 'chosen', label: 'Chosen ones' }] as const;
const pathOf = (group: ContextGroupView): string => group.path.join(' › ');
/** Where it may stage: groups the person may add to. */
const targets = computed(() => props.groups.filter((group) => group.level === 'add' || group.level === 'manage').map((group) => ({ value: group.id, label: pathOf(group) })));

function toggleGroup(id: string, on: boolean): void {
  draft.value.groups = on ? [...new Set([...draft.value.groups, id])] : draft.value.groups.filter((one) => one !== id);
}
function toggleInstance(system: string, instance: string, on: boolean): void {
  const one = draft.value.chosen[system] ?? { on: true, instances: [] };
  one.instances = on ? [...new Set([...one.instances, instance])] : one.instances.filter((name) => name !== instance);
  draft.value.chosen[system] = one;
}
function limitHint(key: (typeof RESEARCH_LIMITS)[number]['key']): string {
  const fallback = props.choices.defaults[key];
  const ceiling = props.choices.ceilings[key];
  return [fallback === undefined ? undefined : `default ${String(fallback)}`, ceiling === undefined ? undefined : `at most ${String(ceiling)}`].filter((part) => part !== undefined).join(', ');
}
</script>

<template>
  <div class="research-form" data-testid="plan-research-form">
    <UiTextarea v-model="draft.guidance" label="What to look at" placeholder="Anything the research should check or read first (optional)" :rows="2" :max-rows="6" data-testid="plan-research-guidance" />
    <fieldset class="group">
      <legend>Searches</legend>
      <UiSegmented v-model="draft.sources" :options="SOURCES" label="Context it searches" data-testid="plan-research-sources" />
      <ul v-if="draft.sources === 'groups'" class="checks" data-testid="plan-research-groups">
        <li v-for="group in groups" :key="group.id">
          <label><input type="checkbox" :checked="draft.groups.includes(group.id)" @change="toggleGroup(group.id, ($event.target as HTMLInputElement).checked)"> {{ pathOf(group) }}</label>
        </li>
      </ul>
    </fieldset>
    <fieldset class="group">
      <legend>Reads with</legend>
      <UiSegmented v-model="draft.systems" :options="SYSTEMS" label="Systems it reads with" data-testid="plan-research-systems" />
      <p v-if="choices.systems.length === 0" class="note">No system you can use has read fns yet.</p>
      <ul v-else-if="draft.systems === 'chosen'" class="checks" data-testid="plan-research-system-list">
        <li v-for="one in choices.systems" :key="one.system">
          <label>
            <input type="checkbox" :checked="draft.chosen[one.system]?.on === true" :data-testid="`plan-research-system-${one.system}`" @change="draft.chosen[one.system] = { on: ($event.target as HTMLInputElement).checked, instances: draft.chosen[one.system]?.instances ?? [] }">
            {{ one.title }} <span class="dim">{{ one.reads }} read fn{{ one.reads === 1 ? '' : 's' }}</span>
          </label>
          <ul v-if="draft.chosen[one.system]?.on && one.instances.length > 1" class="checks inner">
            <li v-for="instance in one.instances" :key="instance.name">
              <label :class="{ off: !instance.connected }">
                <input type="checkbox" :disabled="!instance.connected" :checked="draft.chosen[one.system]?.instances.includes(instance.name)" @change="toggleInstance(one.system, instance.name, ($event.target as HTMLInputElement).checked)">
                {{ instance.title }}<span v-if="!instance.connected" class="dim"> · not connected</span>
              </label>
            </li>
            <li class="dim">None ticked: any of them.</li>
          </ul>
        </li>
      </ul>
    </fieldset>
    <PlanModelField v-model="draft.model" fallback="The plan agent's own (its settings, else the Plan agent role)" testid="plan-research-model" />
    <UiSelect v-model="draft.target" :options="targets.length > 0 ? targets : [{ value: draft.target, label: draft.target }]" label="Stages into" hint="What it finds waits here until you approve the plan." data-testid="plan-research-target" />
    <fieldset class="group">
      <legend>Limits</legend>
      <div class="limits">
        <UiInput v-for="field in RESEARCH_LIMITS" :key="field.key" v-model="draft[field.key]" type="number" :label="field.label" :hint="limitHint(field.key)" :data-testid="`plan-research-${field.key}`" />
      </div>
    </fieldset>
  </div>
</template>

<style scoped>
.research-form { display: grid; gap: var(--space-3); min-width: 0; }
.group { display: grid; gap: var(--space-2); min-width: 0; margin: 0; padding: 0; border: 0; }
legend { margin-bottom: var(--space-1); padding: 0; font-size: var(--text-sm); font-weight: var(--weight-medium); }
.checks { display: grid; gap: var(--space-1); margin: 0; padding: 0; list-style: none; font-size: var(--text-sm); }
.checks.inner { padding: var(--space-1) 0 0 var(--space-5); }
.checks label { display: inline-flex; flex-wrap: wrap; align-items: center; gap: var(--space-1); min-height: 32px; overflow-wrap: anywhere; }
.checks label.off { color: var(--text-faint); }
.dim, .note { color: var(--text-dim); font-size: var(--text-xs); }
.note { margin: 0; }
.limits { display: grid; grid-template-columns: repeat(auto-fit, minmax(130px, 1fr)); gap: var(--space-2); }
</style>
