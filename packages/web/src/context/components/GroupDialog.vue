<script setup lang="ts">
/**
 * A context group's settings, for its managers, or a new group under one (or, with no `parent`, a new top-level group,
 * which only admins are offered):
 * its name and what it is for; its three rules (who views it, who adds to it, who manages it; a sub-group can only
 * narrow who views it); what new items there start as; its sweep (every how many days, and which comparisons,
 * findings and items), with "Sweep now" and the last sweep's summary; export (a download of its items as context
 * files) and import (pasted or chosen files); turning it off (kept, but nothing in it reaches a chat, an agent or a search)
 * and back on; and removing it, its items and sub-groups going to another group, or (admins) with everything in it,
 * after a confirmation that says what goes (`count` asks the hub, `deleteCounts` is its answer). A removed system's group
 * says so and offers that removal.
 * Every change is emitted for the page to do. Extensions draw their components after the rules (the
 * `context.group-dialog` slot), given the group and the new group's parent. `inline`: the same settings drawn in the
 * page (the Context page's Settings tab) instead of a dialog, always open.
 */
import type { ContextFile, ContextGroupDeleted, ContextGroupAddArgs, ContextGroupId, ContextGroupUpdateArgs, ContextGroupView, ShareRule, SweepComparison, SweepFinding, SweepSummary } from '@fnloom/core';
import { computed, ref, watch } from 'vue';
import { UiBanner, UiButton, UiDialog, UiInput, UiSelect, UiTextarea, UiVisibility, fullTime } from '../../ui/index.ts';
import { usePickerSources } from '../../components/pickers/sources.ts';
import ExtensionSlot from '../../extensions/ExtensionSlot.vue';
import {
  COMPARISON_WORDS, FINDING_WORDS, groupDraft, groupPath, groupUpdate, importFiles, NEW_CONTEXT_STATUSES, NEW_STATUS_WORDS, SINCE_WORDS, SWEEP_COMPARISONS, SWEEP_FINDINGS, sweepSummaryText,
  type GroupDraft,
} from '../logic/groups.ts';

const props = withDefaults(defineProps<{
  /** The group to change; undefined with `parent` to make a new one. */
  group?: ContextGroupView | undefined;
  /** The new group's parent; undefined (with no `group`) for a new top-level group. */
  parent?: ContextGroupView | undefined;
  /** Every group the person sees, for where removed items go. */
  groups?: readonly ContextGroupView[];
  busy?: boolean;
  sweeping?: boolean;
  problem?: string;
  /** The sweep just run here, if any. */
  swept?: SweepSummary | undefined;
  /** Drawn in the page, not as a dialog. */
  inline?: boolean;
  /** The person is an admin: they may remove a group with everything in it. */
  admin?: boolean;
  /** What removing the group with everything in it would take away, once counted: the confirmation shows. */
  deleteCounts?: ContextGroupDeleted | undefined;
}>(), { group: undefined, parent: undefined, groups: () => [], busy: false, sweeping: false, problem: '', swept: undefined, inline: false, admin: false, deleteCounts: undefined });
const open = defineModel<boolean>('open', { required: true });
const emit = defineEmits<{
  add: [args: ContextGroupAddArgs];
  save: [args: ContextGroupUpdateArgs];
  sweep: [id: ContextGroupId];
  export: [id: ContextGroupId];
  import: [id: ContextGroupId, files: ContextFile[]];
  remove: [id: ContextGroupId, moveTo: ContextGroupId | undefined];
  switch: [id: ContextGroupId, on: boolean];
  count: [id: ContextGroupId];
  deleteAll: [id: ContextGroupId];
  cancelDelete: [];
}>();

/** The confirmation's words: what goes for good. */
function goesText(counts: ContextGroupDeleted): string {
  const parts = [
    `${String(counts.items)} ${counts.items === 1 ? 'item' : 'items'}`,
    ...(counts.groups > 1 ? [`${String(counts.groups - 1)} sub-${counts.groups === 2 ? 'group' : 'groups'}`] : []),
    ...(counts.sources > 0 ? [`${String(counts.sources)} ${counts.sources === 1 ? 'source' : 'sources'} with what they imported`] : []),
    ...(counts.resources > 0 ? [`${String(counts.resources)} stored ${counts.resources === 1 ? 'file' : 'files'} with their sections`] : []),
  ];
  return `This removes the group and ${parts.join(', ')}, with their links, history, search index and embeddings. It can't be undone.`;
}

const people = usePickerSources().people();
const PRIVATE: ShareRule = { visibility: 'private', with: [] };
const draft = ref<GroupDraft>(blank());
const tried = ref(false);
const pasted = ref('');
const moveTo = ref('');

function blank(): GroupDraft {
  const rules = props.parent?.rules;
  return {
    name: '', about: '', view: rules?.view ?? PRIVATE, add: rules?.add ?? PRIVATE, manage: rules?.manage ?? PRIVATE, newStatus: '', every: '', compare: ['same_owner', 'same_group', 'own_vs_shared'],
    findings: [...SWEEP_FINDINGS], since: 'last', days: '30',
  };
}

watch(() => [open.value, props.inline, props.group?.id], () => {
  if (!open.value && !props.inline) { return; }
  draft.value = props.group === undefined ? blank() : groupDraft(props.group);
  tried.value = false;
  pasted.value = '';
  moveTo.value = props.group?.parent ?? '';
}, { immediate: true });

const making = computed(() => props.group === undefined);
const checked = computed(() => (props.group === undefined ? undefined : groupUpdate(props.group, draft.value)));
const nameError = computed(() => (tried.value && draft.value.name.trim() === '' ? 'Give the group a name.' : ''));
const formProblem = computed(() => (tried.value && checked.value !== undefined && !checked.value.ok ? checked.value.problem : ''));
const last = computed(() => props.swept ?? props.group?.sweep?.last);
const statusOptions = [{ value: '' as const, label: NEW_STATUS_WORDS[''] }, ...NEW_CONTEXT_STATUSES.map((value) => ({ value, label: NEW_STATUS_WORDS[value] }))];
const sinceOptions = (['last', 'all', 'days'] as const).map((value) => ({ value, label: SINCE_WORDS[value] }));
const elsewhere = computed(() => props.groups.filter((one) => one.id !== props.group?.id && (one.level === 'add' || one.level === 'manage')).map((one) => ({ value: one.id, label: groupPath(one) })));

function set<K extends keyof GroupDraft>(key: K, value: GroupDraft[K]): void {
  draft.value = { ...draft.value, [key]: value };
}

function toggle<T extends SweepComparison | SweepFinding>(list: readonly T[], value: T): T[] {
  return list.includes(value) ? list.filter((one) => one !== value) : [...list, value];
}

function save(): void {
  tried.value = true;
  if (props.group === undefined) {
    if (draft.value.name.trim() === '') { return; }
    emit('add', {
      name: draft.value.name.trim(), ...(props.parent === undefined ? {} : { parent: props.parent.id }), ...(draft.value.about.trim() === '' ? {} : { about: draft.value.about.trim() }),
      view: draft.value.view, add: draft.value.add, manage: draft.value.manage,
    });
    return;
  }
  if (checked.value?.ok === true) { emit('save', checked.value.value); }
}

async function readChosen(event: Event): Promise<void> {
  const input = event.target instanceof HTMLInputElement ? event.target : undefined;
  const files: ContextFile[] = [];
  for (const file of Array.from(input?.files ?? [])) { files.push({ path: file.name, text: await file.text() }); }
  if (props.group !== undefined && files.length > 0) { emit('import', props.group.id, files); }
}

function importPasted(): void {
  const files = importFiles(pasted.value);
  if (props.group !== undefined && files.length > 0) { emit('import', props.group.id, files); pasted.value = ''; }
}
</script>

<template>
  <component
    :is="inline ? 'section' : UiDialog"
    v-bind="inline ? { class: 'inline-settings', 'data-testid': 'group-settings' } : {
      open, 'onUpdate:open': (value: boolean) => { open = value; }, title: making ? (parent === undefined ? 'New top-level group' : 'New group') : (group?.name ?? 'Group'), width: '680px',
      description: making ? (parent === undefined ? 'At the top of the tree. It starts with only you viewing, adding to and managing it; admins manage every group.' : `Under ${groupPath(parent)}. It starts with its parent's rules; it can only narrow who views it.`) : (group === undefined ? '' : groupPath(group)),
    }"
  >
    <form class="form" data-testid="group-form" @submit.prevent="save">
      <UiInput
        v-if="making || group?.wellKnown !== true" :model-value="draft.name" label="Name" placeholder="Family" :error="nameError" autofocus data-testid="group-name"
        @update:model-value="set('name', $event)"
      />
      <UiInput :model-value="draft.about" label="What it is for" placeholder="What the family keeps together." @update:model-value="set('about', $event)" />
      <section class="rules" data-testid="group-rules">
        <UiVisibility :model-value="draft.view" :people="people" label="Who views it" @update:model-value="set('view', $event)" />
        <UiVisibility :model-value="draft.add" :people="people" label="Who adds to it" @update:model-value="set('add', $event)" />
        <UiVisibility :model-value="draft.manage" :people="people" label="Who manages it" @update:model-value="set('manage', $event)" />
        <p class="hint">Its owner and the managers of the groups above it manage it too; admins manage every group.</p>
      </section>
      <ExtensionSlot name="context.group-dialog" :bind="{ group, parent }" />
      <template v-if="!making && group">
        <UiSelect :model-value="draft.newStatus" :options="statusOptions" label="New items here" data-testid="group-new-status" @update:model-value="set('newStatus', $event)" />
        <section class="sweep" data-testid="group-sweep">
          <h3>Sweep</h3>
          <p class="hint">Compares items by meaning and proposes merges, splits, links, moves and checks. Nothing changes until someone accepts a proposal.</p>
          <UiInput :model-value="draft.every" type="number" label="Every how many days" placeholder="By hand only" data-testid="group-every" @update:model-value="set('every', $event)" />
          <fieldset>
            <legend>Compare</legend>
            <label v-for="value in SWEEP_COMPARISONS" :key="value" class="tick">
              <input type="checkbox" :checked="draft.compare.includes(value)" :data-testid="`sweep-compare-${value}`" @change="set('compare', toggle(draft.compare, value))" />{{ COMPARISON_WORDS[value] }}
            </label>
          </fieldset>
          <fieldset>
            <legend>Look for</legend>
            <label v-for="value in SWEEP_FINDINGS" :key="value" class="tick">
              <input type="checkbox" :checked="draft.findings.includes(value)" :data-testid="`sweep-finding-${value}`" @change="set('findings', toggle(draft.findings, value))" />{{ FINDING_WORDS[value] }}
            </label>
          </fieldset>
          <div class="since">
            <UiSelect :model-value="draft.since" :options="sinceOptions" label="Start from" @update:model-value="set('since', $event)" />
            <UiInput v-if="draft.since === 'days'" :model-value="draft.days" type="number" label="Days" @update:model-value="set('days', $event)" />
          </div>
          <div class="sweep-now">
            <UiButton icon="sparkles" :loading="sweeping" data-testid="group-sweep-now" @click="emit('sweep', group.id)">Sweep now</UiButton>
            <span v-if="last" class="last" data-testid="group-last-sweep">{{ fullTime(last.at) }}: {{ sweepSummaryText(last) }}</span>
          </div>
        </section>
        <section class="files">
          <h3>Files</h3>
          <div class="file-row">
            <UiButton icon="download" data-testid="group-export" @click="emit('export', group.id)">Export</UiButton>
            <label class="choose">Import files<input type="file" accept=".md,text/markdown,text/plain" multiple data-testid="group-import-files" @change="readChosen" /></label>
          </div>
          <UiTextarea v-model="pasted" label="Or paste context files" :rows="3" placeholder="---&#10;key: report-day&#10;description: Report day&#10;summary: Reports go out on Fridays.&#10;---&#10;Reports go out on Fridays." />
          <UiButton v-if="pasted.trim() !== ''" size="sm" data-testid="group-import-pasted" @click="importPasted">Import pasted</UiButton>
        </section>
        <section class="switch" data-testid="group-switch">
          <h3>On or off</h3>
          <UiBanner v-if="group.orphaned" tone="warn" icon="warning" data-testid="group-orphaned">
            Its system is no longer installed. Turn it off to keep it out of everything, or remove it with everything in it below.
          </UiBanner>
          <p v-if="group.offAbove !== undefined" class="hint" data-testid="group-off-above">Off because {{ group.offAbove }}, a group above it, is turned off.</p>
          <p class="hint">
            {{ group.off ? 'Off: kept, but nothing in it (or in its sub-groups) is offered, injected or searched, and chats never see it.' : 'On: what it holds is offered to chats and agents and found by search, as each item’s status says.' }}
          </p>
          <div>
            <UiButton
              :variant="group.off ? 'primary' : 'secondary'" :icon="group.off ? 'check' : 'eye-off'" :loading="busy" :data-testid="group.off ? 'group-turn-on' : 'group-turn-off'"
              @click="emit('switch', group.id, group.off === true)"
            >
              {{ group.off ? 'Turn on' : 'Turn off' }}
            </UiButton>
          </div>
        </section>
        <section v-if="!group.wellKnown || (admin && group.orphaned)" class="danger">
          <h3>Remove</h3>
          <template v-if="!group.wellKnown">
            <UiSelect v-model="moveTo" :options="[{ value: '', label: 'Only when empty' }, ...elsewhere]" label="Move its items and groups to" />
            <div><UiButton variant="danger" icon="trash" data-testid="group-remove" @click="emit('remove', group.id, moveTo === '' ? undefined : moveTo)">Remove the group</UiButton></div>
          </template>
          <template v-if="admin && (!group.wellKnown || group.orphaned)">
            <p class="hint">{{ group.wellKnown ? 'Remove it completely' : 'Or remove it completely' }}: its items, sub-groups and sources go too, for good.</p>
            <UiBanner v-if="deleteCounts !== undefined" tone="danger" icon="warning" data-testid="group-delete-confirm">
              {{ goesText(deleteCounts) }}
              <div class="confirm-row">
                <UiButton variant="danger" icon="trash" :loading="busy" data-testid="group-delete-yes" @click="emit('deleteAll', group.id)">Remove for good</UiButton>
                <UiButton variant="ghost" data-testid="group-delete-no" @click="emit('cancelDelete')">Keep it</UiButton>
              </div>
            </UiBanner>
            <div v-else><UiButton variant="danger" icon="trash" :loading="busy" data-testid="group-delete" @click="emit('count', group.id)">Remove with everything in it…</UiButton></div>
          </template>
        </section>
      </template>
      <UiBanner v-if="formProblem !== ''" tone="danger" icon="warning">{{ formProblem }}</UiBanner>
      <UiBanner v-if="problem !== ''" tone="danger" icon="warning">{{ problem }}</UiBanner>
      <div v-if="inline" class="inline-actions">
        <UiButton variant="primary" icon="check" :loading="busy" data-testid="group-save" @click="save">Save</UiButton>
      </div>
    </form>
    <template v-if="!inline" #footer>
      <UiButton variant="ghost" @click="open = false">Close</UiButton>
      <UiButton variant="primary" icon="check" :loading="busy" data-testid="group-save" @click="save">{{ making ? 'Add' : 'Save' }}</UiButton>
    </template>
  </component>
</template>

<style scoped>
.form { display: grid; gap: var(--space-3); }
.inline-settings { display: block; max-width: 760px; padding: var(--space-4); border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); }
.inline-actions { display: flex; justify-content: flex-end; }
.confirm-row { display: flex; flex-wrap: wrap; gap: var(--space-2); margin-top: var(--space-2); }
.rules, .sweep, .files, .switch, .danger { display: grid; gap: var(--space-2); padding-top: var(--space-2); border-top: 1px solid var(--border); }
h3 { margin: 0; font-size: var(--text-sm); font-weight: var(--weight-medium); }
.hint { margin: 0; color: var(--text-faint); font-size: var(--text-xs); }
fieldset { display: flex; flex-wrap: wrap; gap: var(--space-1) var(--space-3); margin: 0; padding: 0; border: 0; }
legend { margin-bottom: var(--space-1); color: var(--text-dim); font-size: var(--text-xs); }
.tick { display: inline-flex; align-items: center; gap: 6px; font-size: var(--text-sm); cursor: pointer; }
.tick input { accent-color: var(--accent); }
.since { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 12rem), 1fr)); gap: var(--space-2); }
.sweep-now, .file-row { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
.last { color: var(--text-dim); font-size: var(--text-sm); }
.choose { display: inline-flex; align-items: center; gap: var(--space-1); color: var(--accent); font-size: var(--text-sm); cursor: pointer; }
.choose input { max-width: 14rem; }
</style>
