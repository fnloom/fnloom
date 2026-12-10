<script setup lang="ts">
/**
 * The image actions' dialogs, drawn once at the app's root: the markup component over a picture (Mark up, a system's
 * `host.markup`), and, for "Add to chat" outside a chat, the chat picker: the open or last chat, a few recent chats,
 * or a new chat; the address "Screenshot a page" asks for; and where "Save to files" saves.
 */
import type { Markup } from '@fnloom/core';
import { computed, ref, watch } from 'vue';
import { UiButton, UiIcon, UiInput, UiModal } from '../ui/index.ts';
import UiImageMarkup from '../ui/markup/UiImageMarkup.vue';
import type { ImageActionsController } from './controller.ts';

const props = defineProps<{ controller: ImageActionsController }>();

const markupRequest = computed(() => props.controller.markupRequest.value);
const marks = ref<Markup | undefined>(undefined);
watch(markupRequest, (now) => { marks.value = now?.markup; });
const markupOpen = computed({ get: () => markupRequest.value !== undefined, set: (open: boolean) => { if (!open) { markupRequest.value?.resolve(undefined); } } });

const chatRequest = computed(() => props.controller.chatRequest.value);
const chatOpen = computed({ get: () => chatRequest.value !== undefined, set: (open: boolean) => { if (!open) { chatRequest.value?.resolve(undefined); } } });
function choose(choice: string): void {
  chatRequest.value?.resolve(choice);
}

const urlRequest = computed(() => props.controller.urlRequest.value);
const urlOpen = computed({ get: () => urlRequest.value !== undefined, set: (open: boolean) => { if (!open) { urlRequest.value?.resolve(undefined); } } });
const address = ref('');
watch(urlRequest, (now) => { if (now !== undefined) { address.value = ''; } });
function take(): void {
  if (address.value.trim() !== '') { urlRequest.value?.resolve(address.value); }
}

const saveRequest = computed(() => props.controller.saveRequest.value);
const saveOpen = computed({ get: () => saveRequest.value !== undefined, set: (open: boolean) => { if (!open) { saveRequest.value?.resolve(undefined); } } });
const savePath = ref('');
watch(saveRequest, (now) => { if (now !== undefined) { savePath.value = now.name; } });
function save(): void {
  if (savePath.value.trim() !== '') { saveRequest.value?.resolve(savePath.value); }
}
</script>

<template>
  <UiModal v-model:open="markupOpen" label="Mark up the picture" width="min(96vw, 1100px)">
    <div v-if="markupRequest" class="markup-dialog" data-testid="markup-dialog">
      <header class="head">
        <UiIcon name="pen" :size="18" />
        <h2 class="title">Mark up {{ markupRequest.view.name }}</h2>
      </header>
      <UiImageMarkup
        v-model:markup="marks" :src="markupRequest.view.src" :mode="markupRequest.mode" :alt="markupRequest.view.name"
        :width="markupRequest.view.width" :height="markupRequest.view.height"
        :done-label="markupRequest.view.where === 'composer' ? 'Done' : 'Add to chat'"
        @done="markupRequest.resolve($event)" @cancel="markupRequest.resolve(undefined)"
      />
    </div>
  </UiModal>

  <UiModal v-model:open="urlOpen" label="Screenshot a page" width="min(92vw, 460px)">
    <form v-if="urlRequest" class="url-dialog" data-testid="screenshot-url" @submit.prevent="take">
      <h2 class="title">Screenshot a page</h2>
      <p class="lead">Its picture opens to mark up, then goes in the composer.</p>
      <UiInput v-model="address" label="Page address" type="url" placeholder="example.com/page" icon="globe" autofocus required />
      <div class="url-actions">
        <UiButton variant="ghost" @click="urlRequest.resolve(undefined)">Cancel</UiButton>
        <UiButton variant="primary" type="submit" icon="camera" :disabled="address.trim() === ''" data-testid="screenshot-take">Take the picture</UiButton>
      </div>
    </form>
  </UiModal>

  <UiModal v-model:open="saveOpen" label="Save to files" width="min(92vw, 460px)">
    <form v-if="saveRequest" class="url-dialog" data-testid="save-to-files" @submit.prevent="save">
      <h2 class="title">Save {{ saveRequest.name }} to files</h2>
      <p class="lead">Where it goes in the files folders, with its file name. With several folders, start with the folder’s name.</p>
      <UiInput v-model="savePath" label="Save as" placeholder="pictures/screenshot.png" icon="folder" autofocus required data-testid="save-to-files-path" />
      <div class="url-actions">
        <UiButton variant="ghost" @click="saveRequest.resolve(undefined)">Cancel</UiButton>
        <UiButton variant="primary" type="submit" icon="folder" :disabled="savePath.trim() === ''" data-testid="save-to-files-go">Save</UiButton>
      </div>
    </form>
  </UiModal>

  <UiModal v-model:open="chatOpen" :label="chatRequest?.title ?? 'Pick a chat'" width="min(92vw, 420px)">
    <div v-if="chatRequest" class="chat-dialog" data-testid="attach-where">
      <h2 class="title">{{ chatRequest.title }}</h2>
      <ul class="chats">
        <li v-for="choice in chatRequest.choices" :key="choice.id">
          <button type="button" class="chat" :data-session="choice.id" @click="choose(choice.id)">
            <UiIcon name="chat" :size="16" />
            <span class="chat-title">{{ choice.title }}</span>
            <span v-if="choice.last" class="tag">Last chat</span>
          </button>
        </li>
        <li>
          <button type="button" class="chat new" data-session="new" @click="choose('new')">
            <UiIcon name="plus" :size="16" />
            <span class="chat-title">New chat</span>
          </button>
        </li>
      </ul>
    </div>
  </UiModal>
</template>

<style scoped>
.markup-dialog { display: grid; gap: var(--space-3); max-height: 94dvh; padding: var(--space-4); overflow: auto; }
.head { display: flex; align-items: center; gap: var(--space-2); color: var(--text-dim); }
.title { margin: 0; color: var(--text); font-size: var(--text-lg); font-weight: var(--weight-strong); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.url-dialog { display: grid; gap: var(--space-3); padding: var(--space-4); }
.lead { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.url-actions { display: flex; justify-content: flex-end; gap: var(--space-2); }
.chat-dialog { display: grid; gap: var(--space-3); padding: var(--space-4); }
.chats { display: grid; gap: 2px; margin: 0; padding: 0; list-style: none; }
.chat {
  display: flex; align-items: center; gap: var(--space-3); width: 100%; min-height: 44px; padding: 0 var(--space-3); border: 0; border-radius: var(--radius);
  background: transparent; color: var(--text); font: inherit; text-align: left; cursor: pointer;
}
.chat:hover { background: var(--surface-2); }
.chat:focus-visible { outline: none; box-shadow: var(--ring); }
.chat.new { color: var(--accent); }
.chat-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tag { padding: 2px 8px; border-radius: var(--radius-full); background: var(--accent-soft); color: var(--accent); font-size: var(--text-xs); }
@media (max-width: 560px) { .markup-dialog { padding: var(--space-3); } }
</style>
