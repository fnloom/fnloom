<script setup lang="ts">
/**
 * One instance of a system (`/admin/systems/:name/instances/:instance`), its tab in the URL: the overview (its
 * hub-wide On switch, "Off (by an admin)" in its badge while off; its description, which the admin edits and people and the agent read, blank meaning its machine and roots; what it said about itself, status, version, address, key, pairing and last sighting, its process when the hub runs it, and
 * removing it), its own config (checked against the system's config type; secret fields as password inputs), the types
 * and fns it owns (a database's tables and saved queries) with the changes its system proposed waiting above the
 * types, each with its diff to approve or decline, and its data (the folders the hub gives it and an export of its data
 * folder as a zip, its config's secrets only when asked), and, for a system that keeps its own store, its Storage (where
 * it lives, its state, tables and migrations). A system that runs one instance shows it on its own page, so
 * this page sends there, to the same tab.
 */
import { InstanceName, SystemName, instanceDescription, type Approval, type ItemRef, type Json } from '@fnloom/core';
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import AppPage from '../../app/AppPage.vue';
import { links } from '../../app/routes.ts';
import { useParamChoice } from '../../app/url.ts';
import { useStores } from '../../state/stores.ts';
import { UiBanner, UiButton, UiCard, UiIcon, UiTabs, UiTextarea, type TabItem } from '../../ui/index.ts';
import { useNow } from '../../ui/now.ts';
import InboxApprovals from '../../components/inbox/InboxApprovals.vue';
import RemoveDialog from '../components/RemoveDialog.vue';
import FnList from '../components/FnList.vue';
import InstanceData from '../components/InstanceData.vue';
import StorageTab from '../components/StorageTab.vue';
import InstanceFacts from '../components/InstanceFacts.vue';
import InstanceOnCard from '../components/InstanceOnCard.vue';
import InstanceTypes from '../components/InstanceTypes.vue';
import LoadState from '../components/LoadState.vue';
import StatusBadge from '../components/StatusBadge.vue';
import ConfigWithCustom from '../components/ConfigWithCustom.vue';
import { configActionSender, configComponentsOf, configTarget } from '../state/config-component.ts';
import { instanceLook, secretFields } from '../logic/instances.ts';
import { INSTALLED_STATUS_LOOK } from '../logic/systems.ts';
import { InstanceTab } from '../sections.ts';

const { admin, toasts, chat } = useStores();
const store = admin.instance;
// the system's own settings page draws this instance's config too, its checks sent to this instance
const reviews = admin.review;
const loader = configComponentsOf(chat, configActionSender(admin.configActions));
const target = computed(() => (reviews.review.value.value === undefined ? undefined : configTarget(reviews.review.value.value)));
async function turnOnConfig(items: readonly ItemRef[]): Promise<void> {
  if (!await reviews.turnOn(items)) { toasts.error(reviews.switching.problem.value || 'Couldn’t switch it on.'); }
}
const parts = admin.instanceParts;
const route = useRoute();
const router = useRouter();
const now = useNow();
const tab = useParamChoice('tab', InstanceTab, 'overview');
const key = computed(() => {
  const system = SystemName.safeParse(route.params['name']);
  const instance = InstanceName.safeParse(route.params['instance']);
  return system.success && instance.success ? { system: system.data, instance: instance.data } : undefined;
});
const view = computed(() => store.view.value);
const problems = ref<readonly string[]>([]);
const removing = ref(false);
const exported = ref<{ readonly url: string; readonly size: number } | undefined>(undefined);
const title = computed(() => (key.value === undefined ? 'Instance' : `${key.value.system}@${key.value.instance}`));

const tabs = computed<readonly TabItem<InstanceTab>[]>(() => [
  { value: 'overview', label: 'Overview' },
  { value: 'config', label: 'Config' },
  { value: 'types', label: 'Types', count: parts.typeCount.value ?? parts.types.items.value.length },
  { value: 'fns', label: 'Fns', count: parts.fns.value.value?.length ?? 0 },
  { value: 'data', label: 'Data' },
  ...(store.configForm.value.value?.store === undefined ? [] : [{ value: 'storage' as const, label: 'Storage' }]),
]);


const secrets = computed(() => secretFields(store.configForm.value.value?.secrets, view.value?.config?.value));
const proposals = computed(() => parts.proposals.value);

watch(key, (k) => { if (k !== undefined) { void store.open(k); void parts.open(k); void reviews.open(k.system); void admin.actors.load(); } }, { immediate: true });
watch(tab, () => { problems.value = []; });
// a single-instance system's one instance lives on the system's page: the same tab there (each of these tabs is one of the system's)
watch([key, () => store.configForm.value.value?.instanceMode, tab], ([k, mode, current]) => {
  if (k !== undefined && mode === 'one') { void router.replace(links.system(k.system, current)); }
}, { immediate: true });
onBeforeUnmount(() => { store.close(); parts.close(); reviews.close(); });

async function decide(approval: Approval, approve: boolean, reason: string): Promise<void> {
  if (!(await parts.decide(approval, approve, reason))) { toasts.error("Couldn't send your answer", parts.desk.problem.value); return; }
  toasts.ok(approve ? 'Approved' : 'Declined');
}

async function save(config: Json): Promise<void> {
  const result = await store.configure(config);
  problems.value = result.ok ? [] : result.problems;
  if (result.ok) { toasts.ok('Config saved', `Version ${result.version}`); }
}

/** The description being edited, saved with Save. */
const description = ref('');
watch(() => view.value?.description, (now) => { description.value = now ?? ''; }, { immediate: true });
const describedChanged = computed(() => description.value.trim() !== (view.value?.description ?? '').trim());
/** What people and the agent read when it is blank: its machine and roots. */
const fallbackDescription = computed(() => (view.value === undefined ? '' : instanceDescription({ machine: view.value.machine, roots: view.value.roots })));

async function saveDescription(): Promise<void> {
  const result = await store.describe(description.value);
  if (result.ok) { toasts.ok('Description saved'); } else { toasts.error(result.problem); }
}

/** Turn it off for the whole hub, or on again. */
async function switchOn(on: boolean): Promise<void> {
  const result = await store.switchOn(on);
  if (!result.ok) { toasts.error(result.problem); return; }
  toasts.ok(on ? `${title.value} is on` : `${title.value} is off`, on ? '' : 'Nothing can use it until an admin turns it on.');
}

async function exportData(withSecrets: boolean): Promise<void> {
  const result = await store.exportData(withSecrets);
  if (result.ok) { exported.value = result.value; toasts.ok('Data exported', 'The zip is ready to download.'); } else { toasts.error(result.problem); }
}

async function remove(keepStore?: boolean): Promise<void> {
  const k = key.value;
  if (k === undefined) { return; }
  const ok = await store.remove(keepStore);
  removing.value = false;
  if (!ok) { toasts.error(store.removing.problem.value || `Couldn't remove ${title.value}.`); return; }
  toasts.ok(`Removed ${title.value}`);
  await router.push(links.system(k.system, 'instances'));
}
</script>

<template>
  <AppPage :title="title" :description="view?.description ?? ''" keep-title>
    <template #crumb>
      <RouterLink v-if="key" :to="links.system(key.system, 'instances')" class="crumb" data-testid="back-to-system"><UiIcon name="chevron-left" :size="14" />{{ key.system }}</RouterLink>
    </template>
    <LoadState :loading="store.instances.loading.value" :problem="store.instances.problem.value" :ready="store.instances.value.value !== undefined" :empty="view === undefined" empty-icon="server" empty-title="No such instance" empty-body="It may have been removed." :lines="8" @retry="key && store.open(key)">
      <template v-if="view && key">
        <div class="status-row">
          <StatusBadge :look="instanceLook(view)" />
          <span class="dim">v{{ view.version }}</span>
        </div>
        <UiTabs v-model="tab" :tabs="tabs" label="Instance" />
        <UiBanner v-if="tab === 'overview' && proposals.length > 0" tone="warn" data-testid="instance-waiting">
          <div class="row">
            <span>{{ proposals.length === 1 ? 'A change it found waits' : `${proposals.length} changes it found wait` }} for your approval.</span>
            <RouterLink :to="links.instance(key.system, key.instance, 'types')">Review</RouterLink>
          </div>
        </UiBanner>
        <div v-if="tab === 'overview'" class="overview" data-testid="instance-overview">
          <InstanceOnCard :instance="view" :now="now" :name-of="admin.actors.nameOf" :busy="store.switching.busy.value" @switch="switchOn" />
          <UiCard title="Description" subtitle="What it is for. People see it in a chat’s settings and the agent reads it when it picks a machine." data-testid="instance-description">
            <UiTextarea v-model="description" label="Description" hide-label :rows="2" :max-rows="6" :placeholder="fallbackDescription" data-testid="instance-description-input" />
            <p v-if="description.trim() === ''" class="dim">Blank: they read “{{ fallbackDescription }}”</p>
            <div class="row">
              <span />
              <UiButton size="sm" :disabled="!describedChanged" :loading="store.describing.busy.value" data-testid="instance-description-save" @click="saveDescription">Save</UiButton>
            </div>
          </UiCard>
          <UiCard title="Details">
            <InstanceFacts :source="view" :now="now" :name-of="admin.actors.nameOf" />
          </UiCard>
          <UiCard v-if="view.installed" title="Process" :subtitle="`Run by the hub from ${view.installed.dir}`">
            <template #actions><StatusBadge :look="INSTALLED_STATUS_LOOK[view.installed.status]" /></template>
            <dl class="facts">
              <div><dt>Running</dt><dd>{{ view.installed.version }}</dd></div>
              <div v-if="view.installed.pid !== undefined"><dt>Process</dt><dd>{{ view.installed.pid }}</dd></div>
              <div><dt>Starts with hub</dt><dd>{{ view.installed.autoStart ? 'Yes' : 'No' }}</dd></div>
            </dl>
          </UiCard>
          <UiCard title="Remove">
            <div class="row">
              <p class="dim">Its key, config and folders go. The system’s other instances stay.</p>
              <UiButton variant="danger" icon="trash" data-testid="remove-instance" @click="removing = true">Remove</UiButton>
            </div>
          </UiCard>
        </div>
        <ConfigWithCustom
          v-else-if="tab === 'config'" :type="store.configForm.value.value?.type" :value="view.config?.value" :version="view.config?.version" :set-at="view.config?.setAt"
          :needs-config="view.config === undefined" :now="now" :busy="store.config.busy.value" :problems="problems" :secrets="secrets"
          :target="target" :loader="loader" :instance="key?.instance" :turning="reviews.switching.busy.value" @save="save" @turn-on="turnOnConfig"
        />
        <div v-else-if="tab === 'types'" class="stack" data-testid="instance-types-tab">
          <InboxApprovals :items="proposals" @decide="decide" />
          <LoadState
            :loading="parts.types.loading.value" :problem="parts.types.problem.value || parts.waitingRuns.problem.value" :ready="parts.types.loaded.value"
            :empty="parts.types.items.value.length === 0" empty-icon="braces" empty-title="No types yet" empty-body="Types it makes (a database's tables) show here once it reports them." :lines="4" @retry="parts.open(key)"
          >
            <InstanceTypes :types="parts.types.items.value" :changing="parts.changing.value" />
            <UiButton v-if="parts.types.hasMore.value" class="more" variant="ghost" size="sm" :loading="parts.types.loadingMore.value" data-testid="types-more" @click="parts.types.more()">Show more types</UiButton>
          </LoadState>
        </div>
        <LoadState
          v-else-if="tab === 'fns'" :loading="parts.fns.loading.value" :problem="parts.fns.problem.value" :ready="parts.fns.value.value !== undefined"
          :empty="(parts.fns.value.value ?? []).length === 0" empty-icon="fn" empty-title="No fns of its own" empty-body="Fns it adds while running (a database's saved queries) show here." :lines="4" @retry="parts.open(key)"
        >
          <FnList :fns="parts.fns.value.value ?? []" :now="now" :runs-of="links.fnRuns" />
        </LoadState>
        <StorageTab v-else-if="tab === 'storage' && key" :system="key.system" :instance="key.instance" :now="now" />
        <InstanceData v-else :dirs="view.dirs" :busy="store.exporting.busy.value" :exported="exported" @export="exportData" />
      </template>
    </LoadState>
    <RemoveDialog
      v-model:open="removing" :title="`Remove ${title}?`" :busy="store.removing.busy.value" :keeps-store="store.configForm.value.value?.store !== undefined"
      body="Its key, config and folders go. It must pair again to come back." @confirm="remove"
    />
  </AppPage>
</template>

<style scoped>
.status-row { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2) var(--space-3); }
.overview { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 420px), 1fr)); align-items: start; gap: var(--space-4); }
.facts { display: grid; gap: var(--space-3); margin: 0; }
.facts > div { display: grid; grid-template-columns: minmax(96px, 30%) minmax(0, 1fr); gap: var(--space-3); }
dt { color: var(--text-dim); font-size: var(--text-sm); }
dd { margin: 0; overflow-wrap: anywhere; font-size: var(--text-sm); }
.dim { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-3); }
.stack { display: grid; gap: var(--space-4); min-width: 0; }
.more { justify-self: start; }
.crumb { display: inline-flex; align-items: center; gap: 2px; margin-left: -2px; color: var(--text-dim); font-weight: var(--weight-medium); text-decoration: none; }
.crumb:hover { color: var(--accent); }
</style>
