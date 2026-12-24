<script setup lang="ts">
/**
 * The resource browser (`/resources`), every part of it in the URL: a list (sortable), a grid of thumbnails (three
 * card sizes), or groups made by the hub by type, source, folder or date ("Show all" narrows to one); the folder tree
 * in a column of its own at the left on wide screens, as wide as its divider is dragged (saved per device); the list's search bar (words, filter pills, the sort, which the hub applies) on one row;
 * the folder trail; bulk select with the actions every
 * selected resource allows; the uploader (files, a pasted image, a web address); and the opened resource in the
 * viewer beside the list on roomy screens or in a sheet, with its mode, page and line in the URL too. The page takes the
 * whole width and height: the tree, the list and the viewer each scroll on their own, never one inside another. Live:
 * resource changes refresh what is shown.
 */
import AccessControl from '../components/access/AccessControl.vue';
import CrawlSummary from '../resources/browser/CrawlSummary.vue';
import { crawlOf, isCrawlRoot } from '../resources/logic/crawls.ts';
import { ResourceUri, sortOf, type QualifiedName, type ResourceRecord, type ResourceStat } from '@fnloom/core';
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import { useRouter } from 'vue-router';
import ListSearch from '../components/query/ListSearch.vue';
import { fieldsOf, useListQuery } from '../state/query.ts';
import { withSort } from '../ui/search.ts';
import AppPage from '../app/AppPage.vue';
import { links } from '../app/routes.ts';
import { toastContextMade } from '../context/made.ts';
import ConfirmDialog from '../admin/components/ConfirmDialog.vue';
import LoadState from '../admin/components/LoadState.vue';
import PanelFrame from '../chat/components/PanelFrame.vue';
import PanelHost from '../chat/components/PanelHost.vue';
import { formatBytes } from '../chat/logic/format.ts';
import { COMPACT_QUERY, TREE_WIDTH } from '../state/layout.ts';
import { useStores } from '../state/stores.ts';
import {
  copyText, UiButton, UiDialog, UiInput, UiSegmented, UiSelect, UiSplitter, useMediaQuery, type SegmentOption, type SelectOption,
} from '../ui/index.ts';
import { useNow } from '../ui/now.ts';
import ResourceViewer from '../resources/ResourceViewer.vue';
import FolderTree from '../resources/browser/FolderTree.vue';
import ResourceGrid from '../resources/browser/ResourceGrid.vue';
import ResourceGroups from '../resources/browser/ResourceGroups.vue';
import ResourceList from '../resources/browser/ResourceList.vue';
import ResourceUploader from '../resources/browser/ResourceUploader.vue';
import { bulkActions, contextConfirm, isMake, madeBy, type ResourceAction } from '../resources/logic/actions.ts';
import { columnSort, crumbsOf, DEFAULTS, isFiltered, isHubResource, nameOf, SORT_FIELDS, type BrowserSort, type BrowserView, type CardSize } from '../resources/logic/browse.ts';
import { FORM_LABEL, typeWord } from '../resources/logic/formats.ts';
import { useBrowserUrl } from '../resources/state/url.ts';

const { resources, toasts, layout } = useStores();
const router = useRouter();
const browser = resources.browser;
const url = useBrowserUrl();
const query = url.query;
const now = useNow();
const roomy = useMediaQuery('(min-width: 1360px)');
const wide = useMediaQuery('(min-width: 1100px)');
const phone = useMediaQuery(COMPACT_QUERY);

const VIEWS: readonly SegmentOption<BrowserView>[] = [{ value: 'list', label: 'List', icon: 'list' }, { value: 'grid', label: 'Grid', icon: 'grid' }, { value: 'groups', label: 'Groups', icon: 'layers' }];
const GROUPS = [{ value: 'type', label: 'By type' }, { value: 'source', label: 'By source' }, { value: 'path', label: 'By folder' }, { value: 'date', label: 'By date' }] as const satisfies readonly SelectOption<string>[];
const SIZES: readonly SegmentOption<CardSize>[] = [{ value: 's', label: 'S' }, { value: 'm', label: 'M' }, { value: 'l', label: 'L' }];

const view = computed({ get: () => query.value.view ?? DEFAULTS.view, set: (next: BrowserView) => { url.set({ view: next, in: '' }); } });
const group = computed({ get: () => query.value.group ?? DEFAULTS.group, set: (next: string) => { const parsed = GROUPS.find((g) => g.value === next); if (parsed) { url.set({ group: parsed.value, in: '' }); } } });
const size = computed({ get: () => query.value.size ?? DEFAULTS.size, set: (next: CardSize) => { url.set({ size: next }); } });

/** The list's query (words, filters, sort) in `q`. */
const search = useListQuery('resources');

/** What the list shows: everything but the opened resource's mode, page and line. */
const listKey = computed(() => JSON.stringify({ ...query.value, uri: undefined, mode: undefined, page: undefined, section: undefined, size: undefined }));
watch(listKey, () => { void browser.show(query.value); }, { immediate: true });
watch(() => [query.value.group, query.value.q] as const, () => { void browser.openFolder('', true); }, { immediate: true });
onMounted(() => { browser.start(); });
onBeforeUnmount(() => { browser.stop(); });

/** The column the hub sorted by (the list's sort, its default when none is chosen): the headers show it and change it. */
const column = computed(() => columnSort(query.value));
const records = computed(() => browser.list.items.value);
function sortBy(next: BrowserSort): void {
  search.value = { ...search.value, sort: withSort(fieldsOf('resources'), sortOf('resources', search.value), SORT_FIELDS[next]) };
}
const showGroups = computed(() => view.value === 'groups' && query.value.in === undefined);
const inLabel = computed(() => browser.facets.value.find((f) => f.value === query.value.in)?.label ?? query.value.in ?? '');
const crumbs = computed(() => crumbsOf(query.value.under ?? ''));
/** The root being browsed (a top folder of the tree), whose sharing shows; undefined below or above the roots. */
const rootUri = computed(() => {
  const under = query.value.under ?? '';
  const isRoot = isCrawlRoot(under) || browser.folders.value.get('')?.value.value?.some((folder) => folder.value === under) === true;
  return isRoot ? under.replace(/\/$/, '') : undefined;
});
/** The web crawl being browsed (its folder or one inside it), with how many pages it kept when the tree knows. */
const crawl = computed(() => crawlOf(query.value.under ?? ''));
const crawlPages = computed(() => {
  const at = crawl.value?.root;
  if (at === undefined) { return undefined; }
  const parent = at.replace(/[^/]+\/$/, '');
  const counted = browser.folders.value.get(parent)?.value.value?.find((folder) => folder.value === at)?.count;
  // the tree may not be open (a phone): the list counts them once it holds every page of the crawl
  const listed = query.value.under === at && ![query.value.q, query.value.form, query.value.missing, query.value.in].some((v) => v !== undefined && v !== '') && browser.list.loaded.value && !browser.list.hasMore.value ? records.value.length : undefined;
  return counted ?? listed;
});
const peek = (record: ResourceRecord) => browser.peek(record).value.value;

// ─── The opened resource ──────────────────────────────────────────────────
const opened = computed(() => query.value.uri ?? '');
/** What the viewer loaded about the opened resource: its own stat, whatever the list holds (a deep link, a reload). */
const openedStat = shallowRef<ResourceStat | undefined>(undefined);
const shownStat = computed(() => (openedStat.value?.uri === opened.value ? openedStat.value : browser.list.items.value.find((r) => r.uri === opened.value)?.stat));
const panelTitle = computed(() => nameOf({ uri: opened.value, stat: shownStat.value ?? { name: '' } }) || 'Resource');
/** The opened resource's type and size; its address until those are known. */
const panelSubtitle = computed(() => {
  const stat = shownStat.value;
  if (stat === undefined) { return opened.value; }
  return stat.size === undefined ? typeWord(stat) : `${typeWord(stat)} · ${formatBytes(stat.size)}`;
});
const panel = computed({ get: () => opened.value !== '', set: (open: boolean) => { if (!open) { url.set({ uri: '', mode: '', page: '', section: '' }); } } });
/** The folder tree shows in its own column on wide screens. */
const rail = wide;
const treeWidth = computed({ get: () => layout.treeWidth, set: (width: number) => { layout.treeWidth = width; } });
function open(uri: string): void {
  const parsed = ResourceUri.safeParse(uri);
  if (parsed.success) { url.set({ uri: parsed.data, mode: '', page: '', section: '' }, { push: true }); }
}
const mode = computed({ get: () => query.value.mode ?? '', set: (next: string) => { url.set({ mode: next, page: '' }); } });
const page = computed({ get: () => Number(query.value.page ?? '1'), set: (next: number) => { url.set({ page: next <= 1 ? '' : String(next) }); } });
const line = ref(0);
watch(opened, () => { line.value = 0; });

// ─── Actions ──────────────────────────────────────────────────────────────
const uploading = ref(false);
const renaming = shallowRef<ResourceRecord | undefined>(undefined);
const newName = ref('');
const renameOpen = computed({ get: () => renaming.value !== undefined, set: (show: boolean) => { if (!show) { renaming.value = undefined; } } });
const deleting = shallowRef<readonly ResourceRecord[]>([]);
const deleteOpen = computed({ get: () => deleting.value.length > 0, set: (show: boolean) => { if (!show) { deleting.value = []; } } });
const deleteTitle = computed(() => { const [only] = deleting.value; return deleting.value.length === 1 && only !== undefined ? `Delete ${nameOf(only)}?` : `Delete ${deleting.value.length} resources?`; });
const selectedRecords = computed(() => browser.list.items.value.filter((r) => browser.selected.value.has(r.uri)));
const bulk = computed(() => bulkActions(selectedRecords.value));
/** The resources "Make context" waits to confirm for. */
const contexting = shallowRef<readonly ResourceRecord[]>([]);
const contextOpen = computed({ get: () => contexting.value.length > 0, set: (show: boolean) => { if (!show) { contexting.value = []; } } });
const contextText = computed(() => contextConfirm(contexting.value.map(nameOf)));
async function makeContext(): Promise<void> {
  const targets = contexting.value;
  contexting.value = [];
  const made = await browser.makeContext(targets.map((r) => r.uri));
  if (made === undefined) { toasts.error("Couldn't make context", browser.acting.problem.value); return; }
  toastContextMade(toasts, made, openContext);
}

async function act(action: ResourceAction, targets: readonly ResourceRecord[]): Promise<void> {
  const first = targets[0];
  if (first === undefined) { return; }
  if (isMake(action)) {
    const made = madeBy(action);
    if (made === undefined) { return; }
    const what = targets.length === 1 ? nameOf(first) : `${targets.length} resources`;
    if (await browser.make(targets.map((r) => r.uri), made)) { toasts.ok(`Making ${FORM_LABEL[made].toLowerCase()}`, `for ${what}`); } else { toasts.error("Couldn't make that", browser.acting.problem.value); }
    return;
  }
  switch (action) {
    case 'open': open(first.uri); return;
    case 'copy': if (await copyText(first.uri)) { toasts.ok('Address copied'); } return;
    case 'download': {
      const got = await browser.downloadUrl(first.uri);
      if (got === undefined) { toasts.error("Couldn't start the download", browser.acting.problem.value); return; }
      const link = document.createElement('a');
      link.href = got;
      link.download = nameOf(first);
      link.rel = 'noopener';
      link.click();
      return;
    }
    case 'context': contexting.value = targets; return;
    case 'refetch': {
      const fetched = await browser.refetch(targets);
      if (fetched === undefined) { toasts.error("Couldn't fetch that again", browser.acting.problem.value); return; }
      toasts.ok(fetched === 1 ? 'Fetched again' : `Fetched ${fetched} pages again`);
      return;
    }
    case 'rename': renaming.value = first; newName.value = nameOf(first); return;
    case 'delete': deleting.value = targets.filter((r) => isHubResource(r.uri)); return;
  }
}
async function rename(): Promise<void> {
  const target = renaming.value;
  if (target === undefined || newName.value.trim() === '') { return; }
  if (await browser.rename(target.uri, newName.value.trim())) { renaming.value = undefined; toasts.ok('Renamed'); } else { toasts.error("Couldn't rename it", browser.acting.problem.value); }
}
async function remove(): Promise<void> {
  const done = await browser.remove(deleting.value.map((r) => r.uri));
  deleting.value = [];
  if (done === undefined) { toasts.error("Couldn't delete that", browser.acting.problem.value); return; }
  if (done.deleted > 0 && opened.value !== '' && !browser.list.items.value.some((r) => r.uri === opened.value)) { panel.value = false; }
  toasts.ok(`Deleted ${done.deleted}`, done.kept > 0 ? `${done.kept} are still used and were kept.` : undefined);
}
async function importUrl(address: string): Promise<void> {
  const done = await browser.importUrl(address);
  if (done.ok) { toasts.ok('Imported', nameOf(done.value)); }
}
/** Go to a context item's page. */
function openContext(name: QualifiedName): void {
  void router.push(links.contextItem(name));
}

function notice(text: string, tone: 'ok' | 'danger'): void {
  if (tone === 'ok') { toasts.ok(text); } else { toasts.error(text); }
}
</script>

<template>
  <div class="resources" :class="{ split: roomy && panel, rail }" :style="rail ? { '--tree': `${treeWidth}px` } : undefined" data-testid="resources-page">
    <template v-if="rail">
      <aside class="tree" aria-label="Folders">
        <FolderTree :folders="browser.folders.value" :under="query.under ?? ''" @open="browser.openFolder($event)" @choose="url.set({ under: $event, in: '' })" />
      </aside>
      <UiSplitter v-model="treeWidth" label="Folder tree width" :min="TREE_WIDTH.min" :max="TREE_WIDTH.max" :reset="TREE_WIDTH.reset" />
    </template>

    <AppPage class="main" width="full" title="Resources" description="Files, pages and uploads, as the hub keeps them: open any to see it, its converted forms, and what is known about it.">
      <template #actions>
        <UiButton variant="primary" icon="upload" data-testid="open-uploader" @click="uploading = true">Add</UiButton>
      </template>

      <section class="list" aria-label="Resources">
        <div class="toolbar" role="search" aria-label="Filter resources">
          <!-- one row: the search bar with the sort, then what the layout adds (grouping, card size) beside the layout switch -->
          <ListSearch v-model="search" list="resources" label="resources" placeholder="Search names, addresses and contents" :count="showGroups ? undefined : records.length" :more="browser.list.hasMore.value" :partial="browser.list.partial.value" data-testid="resource-search">
            <UiSelect v-if="view === 'groups'" v-model="group" class="pick" :options="GROUPS" label="Group" hide-label size="sm" data-testid="resource-grouping" />
            <UiSegmented v-if="view === 'grid'" v-model="size" :options="SIZES" label="Card size" />
            <UiSegmented v-model="view" :options="VIEWS" label="Layout" icon-only data-testid="resource-view" />
          </ListSearch>
        </div>

        <nav v-if="crumbs.length > 1 || query.in" class="crumbs" aria-label="Where">
          <template v-for="(crumb, i) in crumbs" :key="crumb.under">
            <span v-if="i > 0" class="sep" aria-hidden="true">/</span>
            <button type="button" class="crumb" :aria-current="i === crumbs.length - 1 ? 'page' : undefined" @click="url.set({ under: crumb.under })">{{ crumb.label }}</button>
          </template>
          <template v-if="query.in">
            <span class="sep" aria-hidden="true">›</span>
            <span class="crumb current">{{ inLabel }}</span>
            <UiButton size="sm" variant="ghost" icon="x" @click="url.set({ in: '' })">{{ view === 'groups' ? 'Back to groups' : 'Every group' }}</UiButton>
          </template>
        </nav>

        <CrawlSummary v-if="crawl !== undefined" :crawl="crawl" :pages="crawlPages" />
        <AccessControl v-if="rootUri !== undefined" :target="{ kind: 'root', uri: rootUri }" title="Sharing this root" />

        <div v-if="browser.selectedCount.value > 0" class="bulk" role="toolbar" aria-label="Selected resources" data-testid="bulk-bar">
          <span class="bulk-count">{{ browser.selectedCount.value }} selected</span>
          <UiButton v-for="action in bulk" :key="action.value" size="sm" :variant="action.danger ? 'danger' : 'secondary'" :icon="action.icon" @click="act(action.value, selectedRecords)">{{ action.label }}</UiButton>
          <UiButton size="sm" variant="ghost" @click="browser.clearSelection()">Clear</UiButton>
        </div>

        <ResourceGroups
          v-if="showGroups" :facets="browser.facets.value" :groups="browser.groups.value" :selected="browser.selected.value" :opened="opened" :peek="peek"
          @open="open" @toggle="browser.toggle($event)" @action="(action, record) => act(action, [record])" @all="url.set({ in: $event })"
        />
        <LoadState
          v-else :loading="browser.list.loading.value" :problem="browser.list.problem.value" :ready="browser.list.loaded.value" :empty="records.length === 0"
          empty-icon="layers" :empty-title="isFiltered(query) ? 'No resources match' : 'No resources yet'"
          :empty-body="isFiltered(query) ? 'Try other words or filters.' : 'Resources show here as systems serve them, or add files and pages.'" :lines="8" @retry="browser.list.load()"
        >
          <ResourceGrid
            v-if="view === 'grid' || view === 'groups'" :records="records" :selected="browser.selected.value" :opened="opened" :size="size" :peek="peek"
            @open="open" @toggle="browser.toggle($event)" @action="(action, record) => act(action, [record])"
          />
          <ResourceList
            v-else :records="records" :selected="browser.selected.value" :opened="opened" :sort="column.sort" :descending="column.descending" :now="now"
            @open="open" @toggle="browser.toggle($event)" @toggle-all="browser.toggleAll()" @sort="sortBy" @action="(action, record) => act(action, [record])"
          />
          <div v-if="browser.list.hasMore.value" class="more">
            <UiButton variant="ghost" :loading="browser.list.loadingMore.value" data-testid="more" @click="browser.list.more()">Show more</UiButton>
          </div>
        </LoadState>
      </section>
    </AppPage>

    <PanelHost v-model:open="panel" :inline="roomy" :phone="phone" :label="panelTitle">
      <PanelFrame :title="panelTitle" :subtitle="panelSubtitle" @close="panel = false">
        <!-- a file the hub keeps says who sees it itself; a system's resource follows its root (above) -->
        <AccessControl
          v-if="openedStat !== undefined && openedStat.uri === opened && isHubResource(openedStat.uri)" class="sharing" :target="{ kind: 'file', uri: openedStat.uri }" label="Who can see it" compact
          note="Also seen by whoever sees a chat, an artifact or a context item its owner used it in."
        />
        <ResourceViewer
          v-if="opened !== '' && query.uri" v-model:mode="mode" v-model:page="page" v-model:line="line" :uri="query.uri" v-bind="query.section === undefined ? {} : { section: query.section }"
          @navigate="open" @notice="notice" @context="(made) => toastContextMade(toasts, made, openContext)" @opened="openedStat = $event"
        />
      </PanelFrame>
    </PanelHost>

    <ResourceUploader
      v-model:open="uploading" :uploads="browser.uploads.value" :importing="browser.importing.busy.value" :problem="browser.importing.problem.value"
      @files="browser.upload($event)" @url="importUrl" @dismiss="browser.dismissUpload($event)"
    />
    <UiDialog v-model:open="renameOpen" title="Rename" description="Only the name changes; the address stays the same.">
      <form class="rename" @submit.prevent="rename">
        <UiInput v-model="newName" label="Name" autofocus @enter="rename" />
      </form>
      <template #footer>
        <UiButton variant="ghost" @click="renameOpen = false">Cancel</UiButton>
        <UiButton variant="primary" :loading="browser.acting.busy.value" :disabled="newName.trim() === ''" @click="rename">Rename</UiButton>
      </template>
    </UiDialog>
    <ConfirmDialog
      v-model:open="deleteOpen" :title="deleteTitle"
      body="Its content and forms are removed from the hub. Context made from it stays until it is forgotten." confirm="Delete" :busy="browser.acting.busy.value" @confirm="remove"
    />
    <ConfirmDialog
      v-model:open="contextOpen" :title="contextText.title" :body="contextText.body" :confirm="contextText.confirm" :danger="false" @confirm="makeContext"
    />
  </div>
</template>

<style scoped>
/* the page fills the shell's height: each column scrolls by itself */
.resources { display: grid; grid-template-columns: minmax(0, 1fr); grid-template-rows: minmax(0, 1fr); min-width: 0; min-height: 0; overflow: hidden; }
.resources.rail { grid-template-columns: var(--tree) 1px minmax(0, 1fr); }
.resources.split { grid-template-columns: minmax(0, 1fr) minmax(420px, 1fr); }
.resources.rail.split { grid-template-columns: var(--tree) 1px minmax(0, 1fr) minmax(420px, 1fr); }
.tree { min-width: 0; min-height: 0; overflow: auto; padding: var(--space-5) var(--space-3); }
.sharing { margin-bottom: var(--space-3); }
.main { min-width: 0; min-height: 0; overflow: auto; overscroll-behavior: contain; }
.resources.split :deep([data-testid='chat-panel']) { min-height: 0; overflow: hidden; }
.list { display: grid; align-content: start; gap: var(--space-3); min-width: 0; }
.toolbar { display: grid; min-width: 0; }
.pick { width: auto; min-width: 128px; flex: 0 1 160px; }
.crumbs { display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-1); font-size: var(--text-sm); }
.crumb { padding: 2px 6px; border: 0; border-radius: 6px; background: none; color: var(--accent); font: inherit; cursor: pointer; overflow-wrap: anywhere; }
.crumb[aria-current], .crumb.current { color: var(--text); font-weight: var(--weight-medium); cursor: default; }
.crumb:focus-visible { outline: none; box-shadow: var(--ring); }
.sep { color: var(--text-faint); }
.bulk { display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-2); padding: var(--space-2) var(--space-3); border: 1px solid color-mix(in oklab, var(--accent) 40%, var(--border)); border-radius: var(--radius); background: color-mix(in oklab, var(--accent) 6%, var(--surface)); }
.bulk-count { font-size: var(--text-sm); font-weight: var(--weight-medium); margin-right: auto; }
.more { display: grid; place-items: center; padding: var(--space-3); }
.rename { display: grid; }
</style>
