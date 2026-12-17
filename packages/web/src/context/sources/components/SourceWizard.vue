<script setup lang="ts">
/**
 * Add a source, step by step, or change one: its kind (cloud kinds shown locked, with why); for a kind that signs in
 * or asks where its files are, the sign-in and the location (`SourceWhere`); its name and the group
 * its context goes into; which files it takes (documents and text to start, folders in and out, name patterns, the
 * largest file); who decides (nobody, the Source file picker, or an LLM with a number of names per call), with the
 * decision instructions; its schedule (by hand, every so often, or live where the kind can), a budget (reaching it
 * pauses the source and asks its owner) and the personal-data check. A new source is then saved, the zip, files or
 * folder picked (a cloud kind's files the hub lists itself: "Preview"), and a dry run shows what would happen (nothing kept)
 * before "Start import". Changing the decision instructions of a source offers re-evaluating after saving
 * (`reevaluate`); changing a source can open on its sign-in, to sign in again.
 */
import type { ContextSourceView, FileType, SourceKind, SourceKindInfo, SourcePreview } from '@fnloom/core';
import { computed, ref, watch } from 'vue';
import { UiBanner, UiButton, UiChipInput, UiDialog, UiIcon, UiInput, UiSegmented, UiSelect, UiSwitch, UiTextarea } from '../../../ui/index.ts';
import {
  addArgs, asksWhere, blankDraft, DECIDE_WORDS, draftOf, FAMILIES, FAMILY_WORDS, KIND_ICONS, KIND_WORDS, listedByHub, logicChanged, PERSONAL_WORDS, readExtension, readFolder, readPattern,
  scheduleModes, updateArgs, whereProblem, withStartRules, type SourceDraft,
} from '../logic/sources.ts';
import type { SourcePick, SourcesStore } from '../state/sources.ts';
import SourcePicker from './SourcePicker.vue';
import { useExtensions } from '../../../extensions/inject.ts';
import { EDITIONS } from '../../../pro/catalog.ts';
import { missingSourceKind } from '../../../pro/missing.ts';
import ProLink from '../../../pro/ProLink.vue';
import ProNote from '../../../pro/ProNote.vue';
import SourcePreviewCard from './SourcePreviewCard.vue';
import SourceWhere from './SourceWhere.vue';

const props = withDefaults(defineProps<{
  store: SourcesStore;
  kinds: readonly SourceKindInfo[];
  /** The groups the person manages, where a new source may go. */
  groups: ReadonlyArray<{ readonly value: string; readonly label: string }>;
  defaultGroup?: string;
  /** The source to change; a new one when absent. */
  source?: ContextSourceView | undefined;
  /** Changing a source: open on its sign-in, to sign in again. */
  reconnect?: boolean;
}>(), { defaultGroup: '', source: undefined, reconnect: false });
const open = defineModel<boolean>('open', { required: true });
const emit = defineEmits<{
  /** Start importing a new source from what was picked (the page runs the sync, which outlives this dialog). */
  start: [view: ContextSourceView, pick: SourcePick];
  saved: [view: ContextSourceView, logicChanged: boolean];
}>();

type Step = 'kind' | 'connect' | 'basics' | 'files' | 'deciding' | 'schedule' | 'start';
const STEP_WORDS: Record<Step, string> = {
  kind: 'Kind', connect: 'Sign in and location', basics: 'Name and group', files: 'Files', deciding: 'Deciding', schedule: 'Schedule and limits', start: 'Preview and start',
};

const draft = ref<SourceDraft>(blankDraft());
const step = ref<Step>('kind');
const problem = ref('');
/** The new source once saved (at the last step), so the preview and start run against it. */
const made = ref<ContextSourceView | undefined>(undefined);
const pick = ref<SourcePick | undefined>(undefined);
const preview = ref<SourcePreview | undefined>(undefined);

const editing = computed(() => props.source !== undefined);
const kindInfo = computed(() => props.kinds.find((one) => one.kind === draft.value.kind));
/** The kind signs in or asks where its files are: the "Sign in and location" step. */
const where = computed(() => asksWhere(kindInfo.value));
/** The hub lists the kind's files itself: nothing to pick before the preview. */
const hubLists = computed(() => listedByHub(kindInfo.value));
const steps = computed((): Step[] => [
  ...(editing.value ? [] : ['kind' as const]), ...(where.value ? ['connect' as const] : []), 'basics', 'files', 'deciding', 'schedule', ...(editing.value ? [] : ['start' as const]),
]);
const at = computed(() => steps.value.indexOf(step.value));
const registry = useExtensions();
/** The edition a locked kind comes with (Google Drive and Dropbox: Pro; GitHub, GitLab and SharePoint: Enterprise). */
const lockedBy = (kind: SourceKind) => missingSourceKind(registry, kind);
/** What a locked kind says: which edition has it (or will). */
function lockedWords(kind: SourceKind): string | undefined {
  const feature = lockedBy(kind);
  return feature === undefined ? undefined : `${feature.status === 'coming' ? 'Coming to' : 'With'} ${EDITIONS[feature.edition].name}.`;
}
const modes = computed(() => scheduleModes(props.kinds, draft.value.kind));

watch(open, (isOpen) => {
  if (!isOpen) { return; }
  draft.value = props.source === undefined ? blankDraft('zip', props.defaultGroup !== '' ? props.defaultGroup : (props.groups[0]?.value ?? '')) : draftOf(props.source.source);
  step.value = props.source === undefined ? 'kind' : props.reconnect && asksWhere(props.kinds.find((one) => one.kind === props.source?.source.kind)) ? 'connect' : 'basics';
  problem.value = '';
  made.value = undefined;
  pick.value = undefined;
  preview.value = undefined;
}, { immediate: true });

function set<K extends keyof SourceDraft>(key: K, value: SourceDraft[K]): void {
  draft.value = { ...draft.value, [key]: value };
}

function chooseKind(kind: SourceKind): void {
  const info = props.kinds.find((one) => one.kind === kind);
  if (info?.available !== true) { return; }
  // a new kind starts from its own file rules (fs leaves out node_modules and logs); a source being changed keeps its own
  if (draft.value.kind !== kind) { draft.value = { ...(editing.value ? draft.value : withStartRules(blankDraft(kind, draft.value.group), info)), name: draft.value.name, location: {}, connection: '' }; }
  set('kind', kind);
  if (draft.value.name === '') { set('name', ''); }
  if (!scheduleModes(props.kinds, kind).has(draft.value.scheduleMode)) { set('scheduleMode', 'manual'); }
}

function toggleFamily(family: FileType): void {
  const types = draft.value.types;
  set('types', types.includes(family) ? types.filter((one) => one !== family) : [...types, family]);
}
const extensions = computed({
  get: () => draft.value.types.filter((type) => type.startsWith('.')),
  set: (next: FileType[]) => { set('types', [...draft.value.types.filter((type) => !type.startsWith('.')), ...next]); },
});

/**
 * What is wrong on this step, or ''. Later steps' fields are read as their defaults, so a step is judged on its own
 * fields; the last step reads the whole form.
 */
function stepProblem(): string {
  const base = blankDraft(draft.value.kind, draft.value.group);
  const upTo: Record<Step, Partial<SourceDraft>> = {
    kind: {}, connect: {}, start: draft.value,
    basics: { name: draft.value.name, group: draft.value.group },
    files: { name: 'x', group: 'x', types: draft.value.types, maxMb: draft.value.maxMb },
    deciding: { ...draft.value, scheduleMode: 'manual', budget: '' },
    schedule: draft.value,
  };
  const trial: SourceDraft = { ...base, name: 'x', group: base.group === '' ? 'x' : base.group, ...upTo[step.value] };
  const read = editing.value && props.source !== undefined ? updateArgs(props.source.source, trial) : addArgs(trial);
  return read.ok ? '' : read.problem;
}

/** What is missing on the sign-in and location step, or '' (or when the kind asks for neither). */
const whereMissing = (): string => (where.value ? whereProblem(kindInfo.value, draft.value) : '');

function next(): void {
  problem.value = step.value === 'kind' ? '' : step.value === 'connect' ? whereMissing() : stepProblem();
  if (problem.value !== '') { return; }
  const following = steps.value[at.value + 1];
  if (following !== undefined) { step.value = following; }
}

function back(): void {
  problem.value = '';
  const before = steps.value[at.value - 1];
  if (before !== undefined) { step.value = before; }
}

/** Save a new source (once) at the last step, so its files can be previewed against it. */
async function saveNew(): Promise<ContextSourceView | undefined> {
  if (made.value !== undefined) { return made.value; }
  const missing = whereMissing();
  if (missing !== '') { problem.value = missing; return undefined; }
  const read = addArgs(draft.value);
  if (!read.ok) { problem.value = read.problem; return undefined; }
  const result = await props.store.add(read.value);
  if (!result.ok) { problem.value = result.problem; return undefined; }
  made.value = result.value;
  return result.value;
}

async function picked(chosen: SourcePick): Promise<void> {
  problem.value = '';
  const view = await saveNew();
  if (view === undefined) { return; }
  pick.value = chosen;
  preview.value = undefined;
  const result = await props.store.dryRun(view, chosen);
  if (result.ok) { preview.value = result.value; } else { problem.value = result.problem; }
}

async function sample(): Promise<void> {
  if (made.value === undefined || pick.value === undefined) { return; }
  const result = await props.store.dryRun(made.value, pick.value, true);
  if (result.ok) { preview.value = result.value; } else { problem.value = result.problem; }
}

function start(): void {
  if (made.value === undefined || pick.value === undefined) { return; }
  emit('start', made.value, pick.value);
  open.value = false;
}

async function save(): Promise<void> {
  if (props.source === undefined) { return; }
  const missing = whereMissing();
  if (missing !== '') { problem.value = missing; step.value = 'connect'; return; }
  const read = updateArgs(props.source.source, draft.value);
  if (!read.ok) { problem.value = read.problem; return; }
  const changedLogic = logicChanged(props.source.source, draft.value);
  const result = await props.store.update(read.value);
  if (!result.ok) { problem.value = result.problem; return; }
  emit('saved', result.value.view, changedLogic);
  open.value = false;
}

const decideOptions = (['none', 'model', 'llm'] as const).map((value) => ({ value, label: { none: 'Nobody', model: 'Source file picker', llm: 'LLM' }[value] }));
const scheduleOptions = computed(() => (['manual', 'periodic', 'live'] as const).map((value) => ({
  value, label: { manual: 'By hand', periodic: 'On a schedule', live: 'Live' }[value] + (modes.value.has(value) ? '' : ' (not for this kind yet)'), disabled: !modes.value.has(value),
})));
const everyOptions = [{ value: 'hourly' as const, label: 'Every hour' }, { value: 'daily' as const, label: 'Every day' }, { value: 'weekly' as const, label: 'Every week' }, { value: 'custom' as const, label: 'Every so many minutes' }];
const periodOptions = [{ value: 'day' as const, label: 'Per day (UTC)' }, { value: 'week' as const, label: 'Per week (UTC, from Monday)' }, { value: 'month' as const, label: 'Per month (UTC)' }, { value: 'total' as const, label: 'In all' }];
const personalOptions = (['hold', 'flag', 'off'] as const).map((value) => ({ value, label: PERSONAL_WORDS[value] }));
const groupOptions = computed(() => props.groups.map((group) => ({ value: group.value, label: group.label })));
const title = computed(() => (editing.value ? `Change ${props.source?.source.name ?? 'source'}` : 'Add a source'));
const liveNote = computed(() => (draft.value.kind === 'local-folder' ? 'A folder on this computer syncs on a schedule only while a tab with it stays open; a desktop helper that keeps it in sync comes later.' : ''));
</script>

<template>
  <UiDialog v-model:open="open" :title="title" width="720px" description="Files from somewhere else, kept as context in a group. Only file names are used to decide; nothing is read before a file is chosen.">
    <ol class="steps" aria-label="Steps">
      <li v-for="(one, i) in steps" :key="one" :class="{ on: one === step, done: i < at }">{{ STEP_WORDS[one] }}</li>
    </ol>

    <div v-if="step === 'kind'" class="kinds" role="radiogroup" aria-label="Kind of source" data-testid="source-kinds">
      <button
        v-for="info in kinds" :key="info.kind" type="button" role="radio" class="kind" :class="{ on: draft.kind === info.kind, locked: !info.available }"
        :aria-checked="draft.kind === info.kind ? 'true' : 'false'" :aria-disabled="info.available ? undefined : 'true'" :data-kind="info.kind" @click="chooseKind(info.kind)"
      >
        <UiIcon :name="info.available ? KIND_ICONS[info.kind] : 'key'" :size="20" />
        <span class="kind-text">
          <strong>{{ info.label || KIND_WORDS[info.kind] }}</strong>
          <span class="dim">{{ info.available ? info.about : (lockedWords(info.kind) ?? info.unavailable ?? 'Not on this hub yet.') }}</span>
        </span>
      </button>
      <p v-if="kinds.some((info) => !info.available && lockedBy(info.kind))" class="locked-links" data-testid="source-kinds-locked">
        <ProLink v-if="kinds.some((info) => !info.available && lockedBy(info.kind)?.edition === 'pro')" edition="pro" quiet />
        <ProLink v-if="kinds.some((info) => !info.available && lockedBy(info.kind)?.edition === 'enterprise')" edition="enterprise" quiet />
      </p>
    </div>

    <SourceWhere
      v-else-if="step === 'connect' && kindInfo !== undefined" :store="store" :info="kindInfo" :location="draft.location" :connection="draft.connection" :reconnect="reconnect"
      @update:location="set('location', $event)" @update:connection="set('connection', $event)"
    />

    <div v-else-if="step === 'basics'" class="form">
      <UiInput :model-value="draft.name" label="Name" placeholder="Team handbook" required data-testid="source-name" @update:model-value="set('name', $event)" />
      <UiSelect
        v-if="!editing" :model-value="draft.group" :options="groupOptions" label="Group" hint="Everything it imports goes here, and the group decides who sees it." required
        @update:model-value="set('group', $event)"
      />
      <ProNote v-if="!editing" page="source-group" />
    </div>

    <div v-else-if="step === 'files'" class="form">
      <fieldset class="families">
        <legend>Kinds of file</legend>
        <label v-for="family in FAMILIES" :key="family" class="check">
          <input type="checkbox" :checked="draft.types.includes(family)" :data-family="family" @change="toggleFamily(family)" />{{ FAMILY_WORDS[family] }}
        </label>
      </fieldset>
      <UiChipInput v-model="extensions" label="Also these extensions" placeholder=".log" :read="readExtension" refusal="An extension like .md." />
      <UiChipInput :model-value="draft.dirsInclude" label="Only these folders" hint="Leave empty for every folder." placeholder="policies" :read="readFolder" refusal="A folder from the top, like docs/policies." @update:model-value="set('dirsInclude', $event)" />
      <UiChipInput :model-value="draft.dirsExclude" label="Never these folders" hint="Excluding a folder rules out everything under it." placeholder="drafts" :read="readFolder" refusal="A folder from the top, like docs/old." @update:model-value="set('dirsExclude', $event)" />
      <UiChipInput :model-value="draft.include" label="Only names like" hint="Patterns: * any name part, ** any folders, ? one letter." placeholder="**/*policy*" :read="readPattern" @update:model-value="set('include', $event)" />
      <UiChipInput :model-value="draft.exclude" label="Never names like" placeholder="*.tmp" :read="readPattern" @update:model-value="set('exclude', $event)" />
      <div class="row">
        <UiInput :model-value="draft.maxMb" type="number" label="Largest file (MB)" @update:model-value="set('maxMb', $event)" />
        <UiSwitch :model-value="draft.hidden" label="Hidden files and folders" description="Names starting with a dot." @update:model-value="set('hidden', $event)" />
      </div>
    </div>

    <div v-else-if="step === 'deciding'" class="form">
      <UiSegmented :model-value="draft.decideBy" :options="decideOptions" label="Who decides which files to import" @update:model-value="set('decideBy', $event)" />
      <p class="dim">{{ DECIDE_WORDS[draft.decideBy] }}. A decided file is never asked about again; your own include or exclude is final.</p>
      <UiTextarea
        v-if="draft.decideBy !== 'none'" :model-value="draft.logic" label="Decision instructions" :rows="4" data-testid="source-logic"
        placeholder="Only policies, handbooks and how-tos. Skip drafts, old versions and anything personal."
        hint="Given with each file's name, folder, type and size; never its contents." @update:model-value="set('logic', $event)"
      />
      <div v-if="draft.decideBy === 'llm'" class="row">
        <UiInput :model-value="draft.llmBatch" type="number" label="File names per call" hint="256 unless you change it." data-testid="source-llm-batch" @update:model-value="set('llmBatch', $event)" />
        <UiInput :model-value="draft.llmModel" label="Model" hint="Empty: the Context metadata model." placeholder="openai/gpt-5-mini" @update:model-value="set('llmModel', $event)" />
      </div>
      <UiInput
        v-if="draft.decideBy === 'model'" :model-value="draft.threshold" label="How sure a yes must be (0 to 1)" hint="Empty: the role’s threshold. Admin › Models › Source file picker; without one it uses the Decisions model."
        @update:model-value="set('threshold', $event)"
      />
    </div>

    <div v-else-if="step === 'schedule'" class="form">
      <UiSelect :model-value="draft.scheduleMode" :options="scheduleOptions" label="Sync" @update:model-value="set('scheduleMode', $event)" />
      <p v-if="liveNote !== '' && draft.scheduleMode !== 'manual'" class="dim">{{ liveNote }}</p>
      <div v-if="draft.scheduleMode === 'periodic'" class="row">
        <UiSelect :model-value="draft.every" :options="everyOptions" label="How often" @update:model-value="set('every', $event)" />
        <UiInput v-if="draft.every === 'custom'" :model-value="draft.minutes" type="number" label="Minutes" @update:model-value="set('minutes', $event)" />
      </div>
      <div class="row">
        <UiInput :model-value="draft.budget" type="number" label="Budget (dollars)" hint="Empty: no budget. Reaching it pauses the source and asks its owner." data-testid="source-budget" @update:model-value="set('budget', $event)" />
        <UiSelect :model-value="draft.period" :options="periodOptions" label="Per" @update:model-value="set('period', $event)" />
      </div>
      <UiSelect :model-value="draft.personalData" :options="personalOptions" label="Personal data check before import" @update:model-value="set('personalData', $event)" />
    </div>

    <div v-else class="form" data-testid="source-start">
      <p v-if="hubLists">{{ made === undefined ? 'Preview saves the source, then lists its files.' : `${made.source.name} is saved.` }} A dry run shows what would happen first; nothing is imported until you start.</p>
      <p v-else>{{ made === undefined ? 'Saving the source, then pick what it imports from.' : `${made.source.name} is saved.` }} A dry run shows what would happen first; nothing is imported until you start.</p>
      <p v-if="draft.kind === 'local-folder'" class="dim">Keep this tab open while the folder syncs: only the names leave this computer until a file is chosen, then its bytes are uploaded.</p>
      <div class="row">
        <div v-if="hubLists"><UiButton variant="secondary" icon="eye" :loading="store.previewing.busy.value || store.saving.busy.value" data-testid="source-preview" @click="picked({ kind: 'hub' })">Preview</UiButton></div>
        <SourcePicker v-else :kind="draft.kind" :disabled="store.previewing.busy.value || store.saving.busy.value" @picked="picked" />
        <UiButton v-if="preview !== undefined && draft.decideBy !== 'none'" variant="ghost" :loading="store.previewing.busy.value" data-testid="source-sample" @click="sample">Ask about one batch</UiButton>
      </div>
      <SourcePreviewCard v-if="preview !== undefined" :preview="preview" />
      <p v-else-if="store.previewing.busy.value" class="dim">Looking at the files…</p>
    </div>

    <UiBanner v-if="problem !== ''" tone="danger" data-testid="source-problem">{{ problem }}</UiBanner>

    <template #footer>
      <UiButton v-if="at > 0 && !(step === 'start' && made !== undefined)" variant="ghost" @click="back">Back</UiButton>
      <UiButton v-else variant="ghost" @click="open = false">Cancel</UiButton>
      <UiButton v-if="editing" variant="primary" icon="check" :loading="store.saving.busy.value" data-testid="source-save" @click="save">Save</UiButton>
      <UiButton v-else-if="step !== 'start'" variant="primary" icon-right="arrow-right" :disabled="step === 'kind' && kindInfo?.available !== true" data-testid="source-next" @click="next">Next</UiButton>
      <UiButton v-else variant="primary" icon="play" :disabled="preview === undefined" data-testid="source-begin" @click="start">Start import</UiButton>
    </template>
  </UiDialog>
</template>

<style scoped>
.steps { display: flex; flex-wrap: wrap; gap: var(--space-2); margin: 0 0 var(--space-3); padding: 0; list-style: none; font-size: var(--text-xs); color: var(--text-dim); }
.steps li { padding: 2px 8px; border-radius: var(--radius-full); border: 1px solid var(--border); }
.steps li.on { border-color: var(--accent); color: var(--accent); }
.steps li.done { color: var(--text); }
.kinds { display: grid; grid-template-columns: repeat(auto-fill, minmax(200px, 1fr)); gap: var(--space-2); }
.kind { display: flex; gap: var(--space-2); align-items: flex-start; padding: var(--space-3); border: 1px solid var(--border); border-radius: var(--radius-md); background: var(--surface); color: var(--text); text-align: left; cursor: pointer; }
.kind.on { border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent); }
.kind.locked { opacity: 0.6; cursor: not-allowed; }
.locked-links { display: flex; flex-wrap: wrap; gap: var(--space-4); margin: 0; grid-column: 1 / -1; }
.kind-text { display: grid; gap: 2px; }
.form { display: grid; gap: var(--space-3); }
.row { display: flex; flex-wrap: wrap; gap: var(--space-3); align-items: flex-end; }
.row > * { flex: 1 1 200px; }
.families { display: flex; flex-wrap: wrap; gap: var(--space-2) var(--space-4); margin: 0; padding: 0; border: 0; }
.families legend { margin-bottom: var(--space-1); font-weight: var(--weight-medium); }
.check { display: inline-flex; align-items: center; gap: var(--space-1); cursor: pointer; }
.dim { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
p { margin: 0; }
</style>
