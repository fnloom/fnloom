<script setup lang="ts">
/**
 * "New folder" from the chat list's menu: name a folder and tick the chats to put in it (the chat open now ticked to
 * start). A folder is only a name its chats carry, so it needs at least one. Creating emits `create` with the name
 * (an existing folder's own spelling when the name is one already, in any case) and the chats; the list files them.
 */
import { SESSION_FOLDER_MAX, type SessionId, type SessionSummary } from '@fnloom/core';
import { computed, ref, watch } from 'vue';
import { UiButton, UiDialog, UiIcon, UiInput } from '../../ui/index.ts';

const props = defineProps<{
  /** The chats that can go in it (the list's), in the list's order. */
  chats: readonly SessionSummary[];
  /** The folders there are, by name. */
  folders: readonly string[];
  /** The chat to tick to start, if any (the one open). */
  start?: SessionId | undefined;
}>();
const open = defineModel<boolean>('open', { required: true });
const emit = defineEmits<{ create: [folder: string, chats: SessionId[]] }>();

const name = ref('');
const picked = ref(new Set<SessionId>());
watch(open, (now) => {
  if (!now) { return; }
  name.value = '';
  picked.value = new Set(props.start !== undefined && props.chats.some((c) => c.id === props.start) ? [props.start] : []);
});
const typed = computed(() => name.value.replace(/\s+/g, ' ').trim().slice(0, SESSION_FOLDER_MAX));
const existing = computed(() => props.folders.find((f) => f.toLocaleLowerCase() === typed.value.toLocaleLowerCase()));
const ready = computed(() => typed.value !== '' && picked.value.size > 0);

function toggle(id: SessionId): void {
  const next = new Set(picked.value);
  if (next.has(id)) { next.delete(id); } else { next.add(id); }
  picked.value = next;
}
function create(): void {
  if (!ready.value) { return; }
  emit('create', existing.value ?? typed.value, props.chats.filter((c) => picked.value.has(c.id)).map((c) => c.id));
  open.value = false;
}
</script>

<template>
  <UiDialog v-model:open="open" title="New folder" description="Name it, then tick the chats to put in it." width="420px">
    <form class="body" data-testid="new-folder-dialog" @submit.prevent="create">
      <UiInput v-model="name" label="Folder name" placeholder="Like Work or Trips" data-testid="new-folder-name" />
      <fieldset class="chats">
        <legend class="legend">Chats <span class="picked">{{ picked.size }} ticked</span></legend>
        <p v-if="chats.length === 0" class="none">No chats to file yet. Start one with New chat.</p>
        <ul v-else class="list">
          <li v-for="chat in chats" :key="chat.id">
            <label class="chat" data-testid="new-folder-chat" :data-session="chat.id">
              <input type="checkbox" :checked="picked.has(chat.id)" @change="toggle(chat.id)" />
              <span class="title">{{ chat.title || 'New chat' }}</span>
              <span v-if="chat.folder !== undefined" class="from"><UiIcon name="folder" :size="12" />{{ chat.folder }}</span>
            </label>
          </li>
        </ul>
      </fieldset>
      <UiButton type="submit" variant="primary" icon="folder" :disabled="!ready" data-testid="new-folder-create">{{ existing ? `Add to “${existing}”` : 'Create folder' }}</UiButton>
    </form>
  </UiDialog>
</template>

<style scoped>
.body { display: grid; gap: var(--space-4); }
.chats { display: grid; gap: var(--space-2); min-width: 0; margin: 0; padding: 0; border: 0; }
.legend { display: flex; width: 100%; padding: 0; color: var(--text-dim); font-size: var(--text-sm); font-weight: var(--weight-medium); }
.picked { margin-left: auto; color: var(--text-faint); font-weight: normal; }
.none { margin: 0; color: var(--text-faint); font-size: var(--text-sm); }
.list { display: grid; gap: 2px; max-height: 40vh; margin: 0; padding: 0; overflow-y: auto; list-style: none; }
.chat { display: flex; align-items: center; gap: var(--space-2); min-height: 40px; padding: 0 var(--space-2); border-radius: var(--radius); cursor: pointer; }
.chat:hover { background: var(--surface-2); }
.chat input { flex: none; width: 16px; height: 16px; accent-color: var(--accent); }
.title { flex: 1; min-width: 0; overflow: hidden; font-size: var(--text-sm); text-overflow: ellipsis; white-space: nowrap; }
.from { display: inline-flex; align-items: center; gap: 4px; flex: none; max-width: 40%; overflow: hidden; color: var(--text-faint); font-size: var(--text-xs); white-space: nowrap; }
.body > :last-child { justify-self: end; }
</style>
