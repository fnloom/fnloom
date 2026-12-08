<script setup lang="ts">
/**
 * Installing a system for the hub to keep and run: from the marketplace (the first choice, and the one it opens on for
 * a new system: `MarketplacePicker`, the same listings and review → install flow as Browse systems), a package zip
 * (`harness system pack`, uploaded from here), an npm package, a folder or a git repository, and whether it starts
 * with the hub. The source fields come from the install source schema, so a new kind of source shows up here. Where the system keeps its own data (its store) is
 * asked too (`StorePlacementStep`): with the system unless the admin picks the hub or an external database. A system
 * the hub knows keeps no store isn't asked.
 */
import type { InstallSource, StoreDecl, StorePlacementInput } from '@fnloom/core';
import type { PackageOptions } from '../state/packages.ts';
import MarketplacePicker from './MarketplacePicker.vue';
import PackageDrop from './PackageDrop.vue';
import StorePlacementStep from './StorePlacementStep.vue';
import { computed, ref, watch } from 'vue';
import { UiBanner, UiButton, UiDialog, UiInput, UiSegmented, UiSwitch, type SegmentOption } from '../../ui/index.ts';
import { INSTALL_KINDS, installFields, installSource, type InstallField, type InstallKind } from '../logic/forms.ts';
import { emptyPlacement, placementInput, systemOfZip, type PlacementDraft } from '../logic/stores.ts';

const props = withDefaults(defineProps<{
  busy?: boolean;
  problem?: string;
  /** How far a package zip's upload is (0 to 1). */
  progress?: number;
  /** What the dialog opens on: the marketplace for a new system, unless given. */
  from?: Choice;
  /** The system being installed, when known (another instance of one the hub has). */
  system?: string | undefined;
  /** Its store, when the hub knows its contract: the placement step then says what it holds and checks the choice. */
  store?: StoreDecl | undefined;
  /** The hub knows its contract and it keeps no store: the placement step is left out (there is nothing to place). */
  noStore?: boolean;
}>(), { busy: false, problem: '', progress: 0, from: 'marketplace', system: undefined, store: undefined, noStore: false });
const open = defineModel<boolean>('open', { required: true });
const emit = defineEmits<{ install: [source: InstallSource, autoStart: boolean, store: StorePlacementInput | undefined]; installZip: [zip: File, options: PackageOptions] }>();

/**
 * A package zip is uploaded here, so it is a choice of its own beside the install sources typed in; the marketplace is
 * searched here. The marketplace installs a new system (as `main`), so it isn't offered for another instance of one.
 */
type Choice = InstallKind | 'zip' | 'marketplace';
const KIND_LABEL = { marketplace: 'Marketplace', zip: 'Zip', package: 'npm', path: 'Folder', git: 'Git' } as const satisfies Record<Choice, string>;
const FIELD = {
  package: { label: 'Package', placeholder: '@fnloom/system-notes' },
  version: { label: 'Version', placeholder: '1.2.0' },
  path: { label: 'Folder', placeholder: '/opt/systems/notes' },
  git: { label: 'Repository', placeholder: 'https://github.com/acme/notes-system.git' },
  ref: { label: 'Branch, tag or commit', placeholder: 'main' },
  zip: { label: 'Package zip', placeholder: '' },
  file: { label: 'File name', placeholder: 'notes-1.0.0.zip' },
} as const satisfies Record<InstallField, { label: string; placeholder: string }>;

/** The choice the dialog opens on: `from`, but never the marketplace for another instance of a system. */
const opening = (): Choice => (props.from === 'marketplace' && props.system !== undefined ? 'zip' : props.from);
const choice = ref<Choice>(opening());
const kind = computed<InstallKind>(() => (choice.value === 'zip' || choice.value === 'marketplace' ? 'package' : choice.value));
const fromMarketplace = computed(() => choice.value === 'marketplace');
const zip = ref<File | undefined>(undefined);
const data = ref<File | undefined>(undefined);
const instance = ref('');
const zipProblem = ref('');
const fields = ref<Partial<Record<InstallField, string>>>({});
const autoStart = ref(true);
const placement = ref<PlacementDraft>(emptyPlacement());
const placed = computed(() => placementInput(placement.value, props.store));
/** The system named in the question: the one given, else the zip's (`notes-1.2.0.zip`) or the npm package's name. */
const systemName = computed(() => {
  if (props.system !== undefined) { return props.system; }
  if (choice.value === 'zip') { return systemOfZip(zip.value?.name); }
  const typed = choice.value === 'package' ? (fields.value.package ?? '').trim() : '';
  return typed === '' ? undefined : typed;
});
const tried = ref(false);
const kinds = computed<SegmentOption<Choice>[]>(() => [
  ...(props.system === undefined ? [{ value: 'marketplace' as const, label: KIND_LABEL.marketplace }] : []),
  { value: 'zip', label: KIND_LABEL.zip },
  ...INSTALL_KINDS.map((k): SegmentOption<Choice> => ({ value: k, label: KIND_LABEL[k] })),
]);
const shown = computed(() => installFields(kind.value));
const checked = computed(() => installSource({ kind: kind.value, fields: fields.value }));
const errorOf = (field: InstallField): string => (tried.value && !checked.value.ok ? checked.value.problems[field] ?? '' : '');

watch(open, (isOpen) => {
  if (isOpen) { choice.value = opening(); fields.value = {}; tried.value = false; zip.value = undefined; data.value = undefined; instance.value = ''; zipProblem.value = ''; placement.value = emptyPlacement(); }
});

function set(field: InstallField, value: string): void {
  fields.value = { ...fields.value, [field]: value };
}

function install(): void {
  if (fromMarketplace.value) { return; }
  tried.value = true;
  const store = placed.value;
  // a system that keeps no store is given no place for one
  const where = props.noStore || !store.ok ? undefined : store.value;
  if (choice.value === 'zip') {
    zipProblem.value = zip.value === undefined ? 'Choose a package zip.' : '';
    if (zip.value !== undefined && (props.noStore || store.ok)) { emit('installZip', zip.value, { instance: instance.value, data: data.value, autoStart: autoStart.value, store: where }); }
    return;
  }
  if (checked.value.ok && (props.noStore || store.ok)) { emit('install', checked.value.value, autoStart.value, where); }
}
</script>

<template>
  <UiDialog v-model:open="open" title="Install a system" description="The hub keeps it on disk, pairs it and starts it." :width="fromMarketplace ? '640px' : '520px'">
    <form class="form" novalidate data-testid="install-form" @submit.prevent="install">
      <UiSegmented v-model="choice" :options="kinds" label="From" data-testid="install-from" />
      <MarketplacePicker v-if="fromMarketplace" @leave="open = false" />
      <template v-else-if="choice === 'zip'">
        <PackageDrop v-model:zip="zip" v-model:data="data" v-model:instance="instance" :busy="busy" :progress="progress" />
        <p v-if="zipProblem !== ''" class="problem" role="alert">{{ zipProblem }}</p>
      </template>
      <div v-else class="fields">
        <UiInput
          v-for="field in shown" :key="`${kind}-${field}`" :model-value="fields[field] ?? ''" :label="FIELD[field].label" :placeholder="FIELD[field].placeholder"
          :error="errorOf(field)" required @update:model-value="set(field, $event)"
        />
      </div>
      <template v-if="!fromMarketplace">
        <StorePlacementStep v-if="!noStore" v-model="placement" :system="systemName" :decl="store" :tried="tried" />
        <UiSwitch v-model="autoStart" label="Start with the hub" description="Restarted if it crashes." />
        <UiBanner v-if="problem !== ''" tone="danger">{{ problem }}</UiBanner>
      </template>
    </form>
    <template #footer>
      <UiButton variant="ghost" @click="open = false">{{ fromMarketplace ? 'Close' : 'Cancel' }}</UiButton>
      <UiButton v-if="!fromMarketplace" variant="primary" icon="plus" :loading="busy" data-testid="install-submit" @click="install">Install</UiButton>
    </template>
  </UiDialog>
</template>

<style scoped>
.form { display: grid; gap: var(--space-4); }
.fields { display: grid; gap: var(--space-3); }
.problem { margin: 0; color: var(--danger); font-size: var(--text-sm); }
</style>
