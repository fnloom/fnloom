<script setup lang="ts">
/**
 * "Move to folder" for one chat of the list: pick a folder there is, name a new one, or take the chat out of its folder.
 * Choosing emits `move` with the folder's name, or `null` for no folder; the list files it (`SessionListStore.move`).
 */
import { SESSION_FOLDER_MAX } from '@fnloom/core';
import { computed, ref, watch } from 'vue';
import { UiButton, UiDialog, UiIcon, UiInput } from '../../ui/index.ts';

const props = defineProps<{
  /** The chat's title, for the dialog's words. */
  title: string;
  /** The folder it is in now, if any. */
  current?: string | undefined;
  /** The folders there are, by name. */
  folders: readonly string[];
}>();
const open = defineModel<boolean>('open', { required: true });
const emit = defineEmits<{ move: [folder: string | null] }>();

const name = ref('');
watch(open, (now) => { if (now) { name.value = ''; } });
const typed = computed(() => name.value.replace(/\s+/g, ' ').trim().slice(0, SESSION_FOLDER_MAX));
/** A typed name that is one of the folders already, in any case. */
const existing = computed(() => props.folders.find((f) => f.toLocaleLowerCase() === typed.value.toLocaleLowerCase()));

function move(folder: string | null): void {
  // said before closing: the list forgets which chat it was once the dialog closes
  if (folder !== (props.current ?? null)) { emit('move', folder); }
  open.value = false;
}

function create(): void {
  if (typed.value === '') { return; }
  move(existing.value ?? typed.value);
}
</script>

<template>
  <UiDialog v-model:open="open" title="Move to folder" :description="`Where “${title || 'New chat'}” is listed.`" width="400px">
    <div class="body" data-testid="folder-dialog">
      <ul v-if="folders.length > 0" class="folders" aria-label="Folders">
        <li v-for="folder in folders" :key="folder">
          <button type="button" class="folder" :aria-current="folder === current ? 'true' : undefined" data-testid="folder-choice" @click="move(folder)">
            <UiIcon name="folder" :size="16" />
            <span class="name">{{ folder }}</span>
            <UiIcon v-if="folder === current" name="check" :size="16" class="check" />
          </button>
        </li>
      </ul>
      <form class="new" @submit.prevent="create">
        <UiInput v-model="name" label="New folder" placeholder="Name it, like Work or Trips" data-testid="folder-name" />
        <UiButton type="submit" variant="primary" :disabled="typed === ''" data-testid="folder-create">{{ existing ? 'Move' : 'Create and move' }}</UiButton>
      </form>
    </div>
    <template v-if="current !== undefined" #footer>
      <UiButton variant="ghost" icon="x" data-testid="folder-none" @click="move(null)">Take out of “{{ current }}”</UiButton>
    </template>
  </UiDialog>
</template>

<style scoped>
.body { display: grid; gap: var(--space-4); }
.folders { display: grid; gap: 2px; margin: 0; padding: 0; list-style: none; max-height: 40vh; overflow-y: auto; }
.folder { display: flex; align-items: center; gap: var(--space-2); width: 100%; min-height: 40px; padding: 0 var(--space-3); border: 0; border-radius: var(--radius); background: transparent; color: var(--text); font: inherit; text-align: left; }
.folder:hover { background: var(--surface-2); }
.folder:focus-visible { outline: none; box-shadow: var(--ring); }
.name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.check { color: var(--accent); }
.new { display: grid; gap: var(--space-2); }
.new > :last-child { justify-self: end; }
</style>
