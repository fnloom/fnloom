<script setup lang="ts">
/**
 * The Machines page's Files tab (hitl's workspace, read-only plus comments): the picked machine's roots as a folder
 * tree beside the open folder or file, its git Changes and History, Search, and quick open (Ctrl+P). Everything is read
 * live from that machine through its fs instance, as the signed-in person, under fs's folder and sensitive-file rules.
 * Folders and the open file are looked at again every few seconds while the page is in view, and reload when they
 * changed on the machine; Refresh loads everything again.
 *
 * Its place (folder, file, tab, view, marked lines) is in the URL query, so a refresh or a shared link comes back to it.
 * A `find` in the query (a path as fs's fns take it, from a chat card's "Open in files") is looked up on the machine
 * first and replaced by the folder and file it is.
 */
import type { PageHost } from '@fnloom/sdk';
import { computed, onBeforeUnmount, onMounted, provide, ref, toRaw, watch } from 'vue';
import { hubFilesApi, type FilesApi } from './files/api.ts';
import ChangesPane from './files/ChangesPane.vue';
import FilePane from './files/FilePane.vue';
import FileTree from './files/FileTree.vue';
import FolderPane from './files/FolderPane.vue';
import HistoryPane from './files/HistoryPane.vue';
import QuickOpen from './files/QuickOpen.vue';
import SearchPane from './files/SearchPane.vue';
import { FILES_CONTEXT, FILES_VIEWS, FilesState, type FilesView } from './files/state.ts';

const props = defineProps<{
  /** The page host. */
  host: PageHost;
  /** The fs instance (machine) whose files are shown. */
  instance: string;
  /** Whether that machine is connected now; while it isn't, the tab says so instead of failing every read. */
  online: boolean;
  /** The api to the machine; the hub's, on `instance`, when left out (a preview or a test gives its own). */
  api?: FilesApi;
}>();

/** How often the open folder and file are looked at for changes while the page is in view (ms). */
const LIVE_EVERY = 5_000;

const host = props.host;
// the api is used as it is, never through a reactive proxy (a prop given in a test is one)
const api = props.api === undefined ? hubFilesApi(host, props.instance) : toRaw(props.api);
const state = new FilesState(api, host);
provide(FILES_CONTEXT, { api, host, ui: host.components, state });
const ui = host.components;

const quick = ref(false);
const wide = ref(true);
const VIEW_LABELS: Readonly<Record<FilesView, string>> = { browse: 'Files', changes: 'Changes', history: 'History', search: 'Search' };
const VIEW_ICONS: Readonly<Record<FilesView, string>> = { browse: 'folder', changes: 'edit', history: 'clock', search: 'search' };
/** Bumped by Refresh, so the Changes view is drawn (and loaded) afresh. */
const changesKey = ref(0);

// a path asked for with `find` ("Open in files" from a chat card) is looked up first, and nothing loads until it is
void state.find();
watch([state.dir, state.finding], ([, finding]) => { if (!finding) { void state.loadFolder(); } }, { immediate: true });
watch([state.open, state.finding], ([, finding]) => { if (!finding) { void state.loadFile(); } }, { immediate: true });
host.live(() => { if (state.view.value === 'browse') { void state.refreshIfChanged(); } }, LIVE_EVERY);

function keys(event: KeyboardEvent): void {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'p') { event.preventDefault(); quick.value = true; }
}
let media: MediaQueryList | undefined;
const fit = () => { wide.value = media?.matches ?? true; };
onMounted(() => {
  window.addEventListener('keydown', keys);
  media = window.matchMedia('(min-width: 900px)');
  fit();
  media.addEventListener('change', fit);
});
onBeforeUnmount(() => {
  window.removeEventListener('keydown', keys);
  media?.removeEventListener('change', fit);
});

async function refresh(): Promise<void> {
  await state.refresh();
  if (state.view.value === 'changes') { changesKey.value++; }
}
const showTree = computed(() => wide.value && state.view.value === 'browse');
</script>

<template>
  <div class="files" data-testid="machine-files">
    <div class="toolbar">
      <div class="views" role="tablist" aria-label="Files views">
        <button
          v-for="view in FILES_VIEWS" :key="view" type="button" role="tab" class="view" :aria-selected="state.view.value === view" @click="state.setView(view)"
        >
          <component :is="ui.Icon" :name="VIEW_ICONS[view]" :size="15" /><span>{{ VIEW_LABELS[view] }}</span>
        </button>
      </div>
      <span class="grow" />
      <component :is="ui.Button" variant="secondary" size="sm" icon="search" @click="quick = true">Go to file<kbd v-if="wide" class="kbd">Ctrl P</kbd></component>
      <component :is="ui.Button" variant="ghost" size="sm" icon="refresh" aria-label="Refresh" @click="refresh">{{ wide ? 'Refresh' : '' }}</component>
    </div>
    <component :is="ui.Banner" v-if="!online" tone="warn" icon="offline">{{ instance }} isn't connected now, so its files can't be read. They show again once it is back.</component>
    <template v-else>
      <component :is="ui.Banner" v-if="state.findProblem.value" tone="warn" icon="warning" data-testid="files-find-problem">{{ state.findProblem.value }}</component>
      <component :is="ui.LoadState" v-if="state.finding.value" loading :ready="false" :empty="false" problem="" />
      <div v-else class="body" :class="{ 'with-tree': showTree }">
        <aside v-if="showTree" class="side"><FileTree /></aside>
        <main class="main">
          <template v-if="state.view.value === 'browse'">
            <FilePane v-if="state.open.value !== ''" />
            <FolderPane v-else />
          </template>
          <ChangesPane v-else-if="state.view.value === 'changes'" :key="changesKey" />
          <HistoryPane v-else-if="state.view.value === 'history'" />
          <SearchPane v-else />
        </main>
      </div>
    </template>
    <QuickOpen v-model:open="quick" />
  </div>
</template>

<style scoped>
.files { display: grid; gap: var(--space-3); min-width: 0; }
.toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
.views { display: inline-flex; flex-wrap: wrap; gap: 2px; padding: 2px; border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface); }
.view { display: inline-flex; align-items: center; gap: 6px; padding: 5px 10px; border: 0; border-radius: calc(var(--radius) - 2px); background: transparent; color: var(--text-dim); font: inherit; font-size: var(--text-sm); cursor: pointer; }
.view[aria-selected='true'] { background: var(--accent-soft); color: var(--accent); font-weight: 600; }
.grow { flex: 1; }
.kbd { margin-left: 8px; padding: 0 5px; border: 1px solid var(--border); border-radius: 4px; color: var(--text-dim); font: 11px var(--mono); }
.body { display: grid; gap: var(--space-4); min-width: 0; }
.body.with-tree { grid-template-columns: minmax(200px, 260px) minmax(0, 1fr); align-items: start; }
.side { position: sticky; top: var(--space-3); max-height: calc(100vh - 140px); overflow: auto; border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface); }
.main { min-width: 0; }
</style>
