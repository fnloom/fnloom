<script setup lang="ts">
/**
 * One chat in the list: its title, when it was last active, and a live status dot (working, paused, idle); a chat
 * shared with other people says so. Its menu renames, files it in a folder (the list asks which), archives or restores,
 * or deletes it (the list asks first), for
 * its owner only: a chat someone shared with the person has none. A long press on the row (or a right-click) opens the
 * same menu, and with a mouse the row drags onto a folder's heading (`CHAT_DRAG`, the list files it). Renaming happens
 * in place: Enter saves, Escape cancels.
 */
import type { SessionSummary } from '@fnloom/core';
import { computed, nextTick, ref } from 'vue';
import { UiIconButton, UiMenu, fullTime, relativeTime, useLongPress, type MenuItem } from '../../ui/index.ts';
import { useStoresIfAny } from '../../state/stores.ts';
import { CHAT_DRAG } from '../logic/folders.ts';

type RowAction = 'rename' | 'folder' | 'archive' | 'restore' | 'delete';

const props = defineProps<{ session: SessionSummary; active: boolean; now: number }>();
const emit = defineEmits<{ open: []; rename: [title: string]; folder: []; archive: [archived: boolean]; remove: [] }>();

const editing = ref(false);
const draft = ref('');
const input = ref<HTMLInputElement | null>(null);

const items = computed<MenuItem<RowAction>[]>(() => [
  { value: 'rename', label: 'Rename', icon: 'edit' },
  { value: 'folder', label: props.session.folder === undefined ? 'Move to folder…' : 'Move to another folder…', icon: 'folder' },
  props.session.archived ? { value: 'restore', label: 'Restore', icon: 'refresh' } : { value: 'archive', label: 'Archive', icon: 'archive' },
  { kind: 'separator' },
  { value: 'delete', label: 'Delete…', icon: 'trash', danger: true },
]);
const me = useStoresIfAny()?.session.user;
/** Someone else's chat, shared with the person. */
const theirs = computed(() => me?.value !== undefined && props.session.owner !== me.value.id);
/** The chat has other people in it: shared with someone, or by someone. */
const shared = computed(() => props.session.participants.filter((p) => p.role !== 'agent').length > 1);
const status = computed(() => (props.session.status === 'running' ? 'Working' : props.session.status === 'paused' ? 'Paused' : ''));

const menu = ref<{ show: () => Promise<void> } | null>(null);
const long = useLongPress(() => { if (!theirs.value) { void menu.value?.show(); } });
function onOpen(event: MouseEvent): void {
  if (!long.consumed(event)) { emit('open'); }
}
/** A mouse drag carries the chat's id, for a folder's heading to take. */
function onDrag(event: DragEvent): void {
  event.dataTransfer?.setData(CHAT_DRAG, props.session.id);
  if (event.dataTransfer !== null) { event.dataTransfer.effectAllowed = 'move'; }
}

async function choose(action: RowAction): Promise<void> {
  if (action === 'rename') {
    draft.value = props.session.title;
    editing.value = true;
    await nextTick();
    input.value?.select();
    return;
  }
  if (action === 'delete') { emit('remove'); return; }
  if (action === 'folder') { emit('folder'); return; }
  emit('archive', action === 'archive');
}

function save(): void {
  if (!editing.value) { return; }
  editing.value = false;
  const title = draft.value.trim();
  if (title !== '' && title !== props.session.title) { emit('rename', title); }
}
</script>

<template>
  <li
    class="row" :class="{ active, [session.status]: true }" :draggable="!editing && !theirs ? 'true' : undefined" data-testid="session-row" :data-session="session.id"
    :data-status="session.status" @dragstart="onDrag"
  >
    <input
      v-if="editing" ref="input" v-model="draft" class="rename" aria-label="Chat title" maxlength="120"
      @keydown.enter.prevent="save" @keydown.escape.stop.prevent="editing = false" @blur="save"
    />
    <button v-else type="button" class="open" :aria-current="active ? 'page' : undefined" v-on="long.handlers" @click="onOpen">
      <span class="dot" :title="status || 'Idle'" :aria-label="status || 'Idle'" role="img" data-testid="session-dot" />
      <span class="text">
        <span class="title" :title="session.title">{{ session.title || 'New chat' }}</span>
        <span class="when" :title="fullTime(session.updatedAt)"><span v-if="shared" class="shared" data-testid="session-shared">{{ theirs ? 'Shared with you' : 'Shared' }} · </span>{{ status || relativeTime(session.updatedAt, now) }}</span>
      </span>
    </button>
    <UiMenu v-if="!editing && !theirs" ref="menu" :items="items" :label="`${session.title} actions`" @select="choose">
      <template #trigger="{ toggle, attrs }">
        <UiIconButton class="menu" size="sm" icon="more" :label="`More for ${session.title}`" v-bind="attrs" @click="toggle" />
      </template>
    </UiMenu>
  </li>
</template>

<style scoped>
.row { position: relative; display: flex; align-items: center; gap: 2px; padding-right: var(--space-1); list-style: none; border-radius: var(--radius); transition: background-color var(--fast) var(--ease); }
.row:hover { background: var(--surface-2); }
.row.active { background: var(--accent-soft); }
.open { display: flex; align-items: center; gap: var(--space-3); flex: 1; min-width: 0; min-height: 48px; padding: var(--space-2) var(--space-2) var(--space-2) var(--space-3); border: 0; border-radius: var(--radius); background: transparent; color: var(--text); text-align: left; }
.open:focus-visible { outline: none; box-shadow: inset var(--ring); }
.dot { flex: none; width: 8px; height: 8px; border-radius: 50%; background: var(--border-strong); transition: background-color var(--medium) var(--ease); }
.running .dot { background: var(--accent); animation: ui-pulse 1.4s var(--ease-in-out) infinite; }
.paused .dot { background: var(--warn); }
.text { display: grid; flex: 1; min-width: 0; }
.title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--text-sm); font-weight: var(--weight-medium); }
.active .title { color: var(--accent); }
.when { color: var(--text-faint); font-size: var(--text-xs); }
.running .when { color: var(--accent); }
.shared { color: var(--text-faint); }
.menu { opacity: 0; transition: opacity var(--fast) var(--ease); }
.row:hover .menu, .row:focus-within .menu, .row.active .menu { opacity: 1; }
@media (hover: none) { .menu { opacity: 1; } }
.rename { flex: 1; min-width: 0; height: 40px; margin: 4px; padding: 0 var(--space-3); border: 1px solid var(--accent); border-radius: var(--radius); background: var(--surface); color: var(--text); font: inherit; box-shadow: var(--ring); }
.rename:focus { outline: none; }
</style>
