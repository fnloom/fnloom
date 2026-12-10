<script setup lang="ts">
/**
 * The list of chats. Its toolbar is one row: New chat, how many chats are listed ("15 chats"), the search and filter
 * icons (the `sessions` list's query, written in `search`: the box opens over the row, see `ListSearch`'s compact), and
 * one menu that sorts the list, switches between the active and the archived chats, groups the chats by folder or not
 * (remembered on this device) and makes a new folder (`NewFolderDialog`); where the list has its own column
 * (`hideable`), a last button hides the list. Then the rows (newest activity first, live): grouped, chats filed in a
 * folder under the folder's heading with its count, which folds (remembered on this device), folders by name and then
 * the chats in none, under "Other chats" when there are folders. A row's menu (or a long press on it) moves its chat to
 * a folder ("Move to folder", `FolderDialog`); with a mouse a row also drags onto a folder's heading, or onto "Other
 * chats" to take it out. Loading shows skeleton rows, a problem shows Retry, and an empty list says how to start,
 * unless the page beside it already does (`homeShown`). "Load more" pages back.
 */
import type { SessionId, SessionSummary, SubagentChat } from '@fnloom/core';
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import ListSearch from '../../components/query/ListSearch.vue';
import { queryParam, readListQuery } from '../../state/query.ts';
import { useStoresIfAny } from '../../state/stores.ts';
import { UiBanner, UiButton, UiEmpty, UiIcon, UiIconButton, UiSkeleton, type MenuItem } from '../../ui/index.ts';
import type { SearchQuery } from '../../ui/search.ts';
import { CHAT_DRAG, folderedList, knownFolders } from '../logic/folders.ts';
import FolderDialog from './FolderDialog.vue';
import NewFolderDialog from './NewFolderDialog.vue';
import SessionRow from './SessionRow.vue';

const props = withDefaults(defineProps<{
  items: readonly SessionSummary[];
  current?: SessionId | undefined;
  search: string;
  archived: boolean;
  loading: boolean;
  loaded: boolean;
  problem?: string;
  hasMore: boolean;
  /** The hub stopped at its scan bound for this search: more chats may match. */
  partial?: boolean;
  loadingMore: boolean;
  creating: boolean;
  now: number;
  /** The chat's home ("Start a conversation") shows beside the list, so an empty list doesn't say how to start again. */
  homeShown?: boolean;
  /** The list has its own column, which its toolbar's last button hides (`hide`). */
  hideable?: boolean;
}>(), { current: undefined, problem: '', partial: false, homeShown: false, hideable: false });

const stores = useStoresIfAny();
/** The person's subagent chats by the chat that started them (a few each, newest first). */
const subagents = computed(() => {
  const byParent = new Map<SessionId, SubagentChat[]>();
  for (const sub of stores?.limits.subagentList.value ?? []) { byParent.set(sub.parent, [...(byParent.get(sub.parent) ?? []), sub]); }
  return byParent;
});
/** How many subagents show under a chat. */
const SUBAGENTS_SHOWN = 5;
function subagentsOf(id: SessionId): readonly SubagentChat[] {
  return (subagents.value.get(id) ?? []).slice(0, SUBAGENTS_SHOWN);
}
/** How long the list waits after it changes before it reads the subagents again (a running chat changes it often). */
const SUBAGENTS_SETTLE = 1_500;
let reading: ReturnType<typeof setTimeout> | undefined;
onMounted(() => { void stores?.limits.loadSubagentChats(); });
onBeforeUnmount(() => { if (reading !== undefined) { clearTimeout(reading); } });
// the list changed (a chat ran, a new one): its subagents may have too
watch(() => props.items, () => {
  if (reading !== undefined) { clearTimeout(reading); }
  reading = setTimeout(() => { reading = undefined; void stores?.limits.loadSubagentChats(); }, SUBAGENTS_SETTLE);
});

const emit = defineEmits<{
  open: [id: SessionId];
  create: [];
  search: [text: string];
  archived: [archived: boolean];
  rename: [id: SessionId, title: string];
  archive: [id: SessionId, archived: boolean];
  remove: [id: SessionId];
  /** File a chat in a folder, or take it out of its folder (`null`). */
  folder: [id: SessionId, folder: string | null];
  hide: [];
  more: [];
  retry: [];
}>();

const searchBox = ref<{ focus: () => void } | null>(null);
/** The search box's query, read from and written to `search`. */
const query = computed({
  get: (): SearchQuery => readListQuery('sessions', props.search),
  set: (next: SearchQuery) => { emit('search', queryParam('sessions', next)); },
});
/**
 * The count, named ("14 chats", "1 archived chat"): the toolbar's caption while the search is closed, the box's
 * placeholder while it is open.
 */
const placeholder = computed(() => {
  const noun = `${props.archived ? 'archived ' : ''}${props.items.length === 1 && !props.hasMore && !props.partial ? 'chat' : 'chats'}`;
  if (!props.loaded) { return `Search ${noun}`; }
  return `${props.items.length.toLocaleString()}${props.hasMore || props.partial ? '+' : ''} ${noun}`;
});
/** Grouped by folder: kept in the layout on this device, else only while the list is shown. */
const groupedHere = ref(true);
const grouped = computed({
  get: () => stores?.layout.groupChats ?? groupedHere.value,
  set: (next: boolean) => { if (stores === undefined) { groupedHere.value = next; } else { stores.layout.groupChats = next; } },
});
/** The folders the hub knows of for the person (beyond the loaded chats'), read when a folder dialog opens. */
const hubFolders = ref<readonly string[]>([]);
const folders = computed(() => knownFolders(props.items, hubFolders.value));
/**
 * The list's own choices in the sort menu: the active or the archived chats, then the folders: grouping by them, a new
 * one, and while there are none a line saying so (a chat's menu files it too).
 */
const showItems = computed<MenuItem<string>[]>(() => [
  props.archived ? { value: 'active', label: 'Show active chats', icon: 'chat' } : { value: 'archived', label: 'Show archived chats', icon: 'archive' },
  { kind: 'separator' },
  { value: 'group', label: 'Group by folder', icon: grouped.value ? 'check' : 'folder', hint: grouped.value ? 'On' : 'Off', about: 'Show chats under their folders’ headings' },
  {
    value: 'new-folder', label: 'New folder…', icon: 'plus', disabled: props.items.length === 0,
    about: props.items.length === 0 ? 'Start a chat first: a folder holds chats' : 'Name a folder and pick the chats to put in it',
  },
  ...(folders.value.length === 0 ? [{ value: 'no-folders', label: 'No folders yet', icon: 'info' as const, disabled: true, about: 'Make one here, or from a chat’s ⋯ menu: Move to folder' }] : []),
]);
/** The new folder dialog is open. */
const newFolderOpen = ref(false);
function onExtra(value: string): void {
  switch (value) {
    case 'archived': case 'active': emit('archived', value === 'archived'); return;
    case 'group': grouped.value = !grouped.value; return;
    case 'new-folder': newFolderOpen.value = true; void readFolders(); return;
  }
}

const sections = computed(() => folderedList(props.items, grouped.value));
/** Folded folders: kept in the layout on this device, else only while the list is shown. */
const folded = ref(new Set<string>());
function isClosed(name: string): boolean {
  return stores === undefined ? folded.value.has(name) : stores.layout.folderClosed(name);
}
function toggleFolder(name: string): void {
  const closed = !isClosed(name);
  if (stores !== undefined) { stores.layout.setFolderClosed(name, closed); return; }
  const next = new Set(folded.value);
  if (closed) { next.add(name); } else { next.delete(name); }
  folded.value = next;
}

/** The chat being moved to a folder, while the dialog is open. */
const moving = shallowRef<SessionSummary | undefined>(undefined);
const moveOpen = computed({ get: () => moving.value !== undefined, set: (open: boolean) => { if (!open) { moving.value = undefined; } } });
async function askFolder(session: SessionSummary): Promise<void> {
  moving.value = session;
  await readFolders();
}
/** Read the person's folders from the hub (the loaded chats' are offered whatever it says). */
async function readFolders(): Promise<void> {
  const values = stores?.chat.listValues;
  if (values === undefined) { return; }
  try {
    hubFolders.value = (await values.call({ list: 'sessions', field: 'folder', limit: 50 })).flatMap((option) => (typeof option.value === 'string' ? [option.value] : []));
  } catch {
    // the loaded chats' folders are offered anyway
  }
}
function move(folder: string | null): void {
  const session = moving.value;
  if (session !== undefined) { emit('folder', session.id, folder); }
}

/** File the chats ticked in the new folder dialog, and show folders if the list was flat. */
function fileAll(folder: string, ids: readonly SessionId[]): void {
  for (const id of ids) {
    if (props.items.find((item) => item.id === id)?.folder !== folder) { emit('folder', id, folder); }
  }
  grouped.value = true;
}

/** The heading a chat is dragged over (a folder's name, or `null` for "Other chats"), for its highlight. */
const dropOn = ref<string | null | undefined>(undefined);
function onDragOver(event: DragEvent, folder: string | null): void {
  if (event.dataTransfer?.types.includes(CHAT_DRAG) !== true) { return; }
  event.preventDefault();
  event.dataTransfer.dropEffect = 'move';
  dropOn.value = folder;
}
function onDrop(event: DragEvent, folder: string | null): void {
  dropOn.value = undefined;
  const id = event.dataTransfer?.getData(CHAT_DRAG) ?? '';
  const chat = props.items.find((item) => item.id === id);
  if (chat === undefined) { return; }
  event.preventDefault();
  if ((chat.folder ?? null) !== folder) { emit('folder', chat.id, folder); }
}

defineExpose({ focusSearch: () => { searchBox.value?.focus(); } });
</script>

<template>
  <nav class="sessions" aria-label="Chats" data-testid="session-list">
    <div class="top" data-testid="session-toolbar">
      <ListSearch
        ref="searchBox" v-model="query" list="sessions" label="chats" :placeholder="placeholder" compact :extra="showItems"
        :count="loaded ? items.length : undefined" :more="hasMore" :partial="partial" @extra="onExtra"
      >
        <template #before>
          <UiButton variant="primary" icon="message-plus" class="new" :loading="creating" aria-label="New chat" title="New chat" data-testid="new-chat" @click="emit('create')" />
        </template>
        <UiIconButton v-if="hideable" icon="sidebar" label="Hide the chat list" data-testid="hide-list" @click="emit('hide')" />
      </ListSearch>
      <p v-if="archived" class="archived">
        <UiIcon name="archive" :size="14" />Archived chats
        <button type="button" class="back" data-testid="show-active" @click="emit('archived', false)">Show active</button>
      </p>
    </div>
    <UiBanner v-if="problem !== ''" tone="danger" class="problem">
      {{ problem }}
      <template #actions><UiButton size="sm" variant="ghost" @click="emit('retry')">Retry</UiButton></template>
    </UiBanner>
    <ul v-if="loading && !loaded" class="rows" aria-label="Loading chats">
      <li v-for="n in 6" :key="n" class="skeleton"><UiSkeleton shape="lines" :lines="2" /></li>
    </ul>
    <UiEmpty
      v-else-if="loaded && items.length === 0 && (search !== '' || archived || !homeShown)" icon="chat" :title="search !== '' ? 'No chats match' : archived ? 'Nothing archived' : 'No chats yet'"
      :body="search !== '' ? 'Try other words.' : archived ? 'Archived chats show here.' : 'Start one with New chat.'"
    />
    <div v-else class="rows">
      <section v-for="folder in sections.folders" :key="`folder:${folder.name}`" class="folder" data-testid="session-folder" :data-folder="folder.name">
        <button
          type="button" class="folder-head" :class="{ drop: dropOn === folder.name }" :aria-expanded="isClosed(folder.name) ? 'false' : 'true'" :title="isClosed(folder.name) ? `Open ${folder.name}` : `Fold ${folder.name}`"
          data-testid="folder-head" @click="toggleFolder(folder.name)" @dragover="onDragOver($event, folder.name)" @dragleave="dropOn = undefined" @drop="onDrop($event, folder.name)"
        >
          <UiIcon :name="isClosed(folder.name) ? 'chevron-right' : 'chevron-down'" :size="14" />
          <UiIcon name="folder" :size="14" />
          <span class="folder-name">{{ folder.name }}</span>
          <span class="folder-count" :aria-label="`${folder.items.length} ${folder.items.length === 1 ? 'chat' : 'chats'}`">{{ folder.items.length }}</span>
        </button>
        <TransitionGroup v-if="!isClosed(folder.name)" tag="ul" name="row" class="list">
          <template v-for="session in folder.items" :key="session.id">
            <SessionRow
              :session="session" :active="session.id === current" :now="now"
              @open="emit('open', session.id)" @rename="emit('rename', session.id, $event)" @archive="emit('archive', session.id, $event)" @remove="emit('remove', session.id)"
              @folder="askFolder(session)"
            />
            <!-- the chat's subagents, each a chat of its own, listed under it -->
            <li v-for="sub in subagentsOf(session.id)" :key="sub.session" class="subagent-row" data-testid="subagent-chat-row">
              <button type="button" class="subagent-link" :class="{ active: sub.session === current }" :aria-current="sub.session === current ? 'page' : undefined" @click="emit('open', sub.session)">
                <span class="sub-dot" :class="{ working: sub.working }" aria-hidden="true" /><span class="sub-title">{{ sub.title }}</span>
              </button>
            </li>
          </template>
        </TransitionGroup>
      </section>
      <h3
        v-if="sections.folders.length > 0 && sections.loose.length > 0" class="loose-head" :class="{ drop: dropOn === null }" data-testid="session-loose-head"
        @dragover="onDragOver($event, null)" @dragleave="dropOn = undefined" @drop="onDrop($event, null)"
      >
        Other chats
      </h3>
      <TransitionGroup tag="ul" name="row" class="list" :aria-label="sections.folders.length > 0 ? 'Other chats' : undefined">
        <template v-for="session in sections.loose" :key="session.id">
          <SessionRow
            :session="session" :active="session.id === current" :now="now"
            @open="emit('open', session.id)" @rename="emit('rename', session.id, $event)" @archive="emit('archive', session.id, $event)" @remove="emit('remove', session.id)"
            @folder="askFolder(session)"
          />
          <!-- the chat's subagents, each a chat of its own, listed under it -->
          <li v-for="sub in subagentsOf(session.id)" :key="sub.session" class="subagent-row" data-testid="subagent-chat-row">
            <button type="button" class="subagent-link" :class="{ active: sub.session === current }" :aria-current="sub.session === current ? 'page' : undefined" @click="emit('open', sub.session)">
              <span class="sub-dot" :class="{ working: sub.working }" aria-hidden="true" /><span class="sub-title">{{ sub.title }}</span>
            </button>
          </li>
        </template>
      </TransitionGroup>
      <div v-if="hasMore && items.length > 0" class="more">
        <UiButton size="sm" variant="ghost" :loading="loadingMore" @click="emit('more')">Load more</UiButton>
      </div>
    </div>
    <FolderDialog v-model:open="moveOpen" :title="moving?.title ?? ''" :current="moving?.folder" :folders="folders" @move="move" />
    <NewFolderDialog v-model:open="newFolderOpen" :chats="items" :folders="folders" :start="current" @create="fileAll" />
  </nav>
</template>

<style scoped>
.sessions { display: flex; flex-direction: column; gap: var(--space-2); min-width: 0; min-height: 0; height: 100%; }
.top { display: grid; gap: var(--space-1); padding: var(--space-3) var(--space-3) var(--space-1); }
.archived { display: flex; align-items: center; gap: var(--space-1); margin: 0; color: var(--text-dim); font-size: var(--text-xs); }
.back { margin-left: auto; padding: 0; border: 0; background: transparent; color: var(--accent); font: inherit; }
.problem { margin: 0 var(--space-3); }
.rows { display: grid; align-content: start; gap: var(--space-1); flex: 1; min-height: 0; margin: 0; padding: 0 var(--space-2) var(--space-3); overflow-y: auto; }
.list { display: grid; gap: 2px; margin: 0; padding: 0; }
/* the chats in no folder, under the folders: a plain heading, styled as a folder's, that doesn't fold */
.loose-head { display: flex; align-items: center; min-height: 32px; margin: 0; padding: 0 var(--space-2); color: var(--text-dim); font-size: var(--text-xs); font-weight: var(--weight-medium); }
.folder { display: grid; gap: 2px; }
.folder-head {
  display: flex; align-items: center; gap: var(--space-2); min-height: 32px; padding: 0 var(--space-2); border: 0; border-radius: var(--radius-sm);
  background: transparent; color: var(--text-dim); font: inherit; font-size: var(--text-xs); font-weight: var(--weight-medium); text-align: left;
}
.folder-head:hover { background: var(--surface-2); color: var(--text); }
.folder-head:focus-visible { outline: none; box-shadow: var(--ring); }
/* a dragged chat over a heading it can drop on */
.folder-head.drop, .loose-head.drop { border-radius: var(--radius-sm); background: var(--accent-soft); color: var(--text); box-shadow: inset 0 0 0 1px var(--accent); }
.folder-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.folder-count { color: var(--text-faint); font-variant-numeric: tabular-nums; }
.skeleton { padding: var(--space-3); list-style: none; }
.subagent-row { list-style: none; padding-left: var(--space-5); }
.subagent-link { display: flex; align-items: center; gap: var(--space-2); width: 100%; min-width: 0; min-height: 32px; padding: 0 var(--space-2); border: 0; border-radius: var(--radius); background: transparent; color: var(--text-dim); font-size: var(--text-sm); text-align: left; }
.subagent-link:hover, .subagent-link.active { background: var(--surface-2); color: var(--text); }
.sub-dot { flex: none; width: 6px; height: 6px; border-radius: 50%; background: var(--text-faint); }
.sub-dot.working { background: var(--accent); }
.sub-title { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.more { display: flex; justify-content: center; padding-bottom: var(--space-3); }
.row-enter-active { transition: opacity var(--medium) var(--ease), transform var(--medium) var(--ease); }
.row-enter-from { opacity: 0; transform: translateY(-4px); }
.row-leave-active { transition: opacity var(--fast) var(--ease); }
.row-leave-to { opacity: 0; }
.row-move { transition: transform var(--medium) var(--ease); }
</style>
