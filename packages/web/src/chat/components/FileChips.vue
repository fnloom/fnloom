<script setup lang="ts">
/**
 * Files staged in the composer: name, size, a ring that fills as the upload goes (a thumbnail for images), and
 * remove. A failed upload says so and offers Retry. A picture offers Mark up (its marks go with it, drawn on a copy the
 * model sees), and shows how many marks it carries. Tapping a file's thumbnail or name opens it before it is sent: a
 * picture in the chat's image viewer (full size, zoom), any file with its name, size and type, each with Remove and
 * Replace, so the person can check they picked the right one.
 */
import { computed, ref } from 'vue';
import { UiButton, UiIcon, UiIconButton, UiModal } from '../../ui/index.ts';
import UiImageViewer from '../../ui/UiImageViewer.vue';
import { formatBytes } from '../logic/format.ts';
import type { StagedFile } from '../state/uploads.ts';

const props = withDefaults(defineProps<{ files: readonly StagedFile[]; canMark?: boolean }>(), { canMark: false });
const emit = defineEmits<{ remove: [id: number]; retry: [id: number]; markup: [id: number]; replace: [id: number] }>();

/** The file opened before sending, by id. */
const opened = ref<number | undefined>(undefined);
const shown = computed(() => (opened.value === undefined ? undefined : props.files.find((f) => f.id === opened.value)));
const pictureOpen = computed({ get: () => shown.value?.preview !== undefined && shown.value.mime.startsWith('image/'), set: (open: boolean) => { if (!open) { opened.value = undefined; } } });
const fileOpen = computed({ get: () => shown.value !== undefined && !pictureOpen.value, set: (open: boolean) => { if (!open) { opened.value = undefined; } } });
function removeShown(): void { if (shown.value !== undefined) { emit('remove', shown.value.id); } opened.value = undefined; }
function replaceShown(): void { if (shown.value !== undefined) { emit('replace', shown.value.id); } opened.value = undefined; }

const RING = 2 * Math.PI * 9;

/** The line under a file's name: its problem, its progress, that its marks are being drawn in, or its size. */
function statusOf(file: StagedFile): string {
  if (file.status === 'failed') { return file.problem ?? 'Upload failed'; }
  if (file.marking === true) { return 'Adding marks…'; }
  if (file.status === 'uploading') { return `${Math.round(file.progress * 100)}%`; }
  const marks = file.markup?.shapes.length ?? 0;
  return marks > 0 ? `${formatBytes(file.size)} · ${marks} ${marks === 1 ? 'mark' : 'marks'}` : formatBytes(file.size);
}
</script>

<template>
  <ul class="files" data-testid="staged-files">
    <li v-for="file in files" :key="file.id" class="file" :class="file.status" :data-status="file.status" :data-marks="file.markup?.shapes.length ?? 0">
      <button type="button" class="open" :aria-label="`Look at ${file.name} before sending`" data-testid="staged-open" @click="opened = file.id">
        <span class="thumb">
          <img v-if="file.preview" :src="file.preview" alt="" width="28" height="28" />
          <UiIcon v-else :name="file.status === 'failed' ? 'warning' : 'file'" :size="14" />
          <span v-if="(file.markup?.shapes.length ?? 0) > 0" class="marked" aria-hidden="true"><UiIcon name="pen" :size="9" /></span>
          <svg v-if="file.status === 'uploading'" class="ring" viewBox="0 0 22 22" aria-hidden="true">
            <circle cx="11" cy="11" r="9" class="track" />
            <circle cx="11" cy="11" r="9" class="bar" :stroke-dasharray="RING" :stroke-dashoffset="RING * (1 - file.progress)" />
          </svg>
        </span>
        <span class="text">
          <span class="name" :title="file.name">{{ file.name }}</span>
          <span class="size">{{ statusOf(file) }}</span>
        </span>
      </button>
      <UiIconButton v-if="file.status === 'failed'" size="sm" icon="refresh" :label="`Retry ${file.name}`" @click="emit('retry', file.id)" />
      <UiIconButton
        v-if="canMark && file.preview && file.mime.startsWith('image/') && file.ref !== undefined" size="sm" icon="pen" :label="`Mark up ${file.name}`"
        :disabled="file.marking === true" data-testid="markup-file" @click="emit('markup', file.id)"
      />
      <UiIconButton size="sm" icon="x" :label="`Remove ${file.name}`" @click="emit('remove', file.id)" />
    </li>
  </ul>
  <UiImageViewer v-if="shown && shown.preview" v-model:open="pictureOpen" :src="shown.preview" :alt="shown.name">
    <template #actions>
      <div class="preview-actions">
        <span class="facts preview-facts">{{ formatBytes(shown.size) }}{{ shown.mime === '' ? '' : ` · ${shown.mime}` }}</span>
        <span class="preview-buttons">
          <UiButton size="sm" icon="refresh" data-testid="staged-replace" @click="replaceShown">Replace</UiButton>
          <UiButton size="sm" variant="danger" icon="trash" data-testid="staged-remove" @click="removeShown">Remove</UiButton>
        </span>
      </div>
    </template>
  </UiImageViewer>
  <UiModal v-if="shown" v-model:open="fileOpen" :label="shown.name" width="min(92vw, 420px)">
    <div class="file-view" data-testid="staged-file-view">
      <UiIcon name="file" :size="28" />
      <p class="facts-name">{{ shown.name }}</p>
      <p class="facts">{{ formatBytes(shown.size) }}{{ shown.mime === '' ? '' : ` · ${shown.mime}` }}</p>
      <div class="file-actions">
        <UiButton size="sm" icon="refresh" data-testid="staged-replace" @click="replaceShown">Replace</UiButton>
        <UiButton size="sm" variant="danger" icon="trash" data-testid="staged-remove" @click="removeShown">Remove</UiButton>
      </div>
    </div>
  </UiModal>
</template>

<style scoped>
.files { display: flex; flex-wrap: wrap; gap: var(--space-2); margin: 0; padding: 0; list-style: none; }
.file { display: flex; align-items: center; gap: var(--space-2); max-width: 280px; min-width: 0; padding: 4px 2px 4px 4px; border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface-2); animation: ui-pop-in var(--fast) var(--ease); }
.file.failed { border-color: var(--danger-soft); }
.thumb { position: relative; display: grid; place-items: center; flex: none; width: 28px; height: 28px; border-radius: var(--radius-sm); background: var(--surface-3); color: var(--text-dim); overflow: hidden; }
.thumb img { width: 100%; height: 100%; object-fit: cover; }
.marked { position: absolute; right: 1px; bottom: 1px; display: grid; place-items: center; width: 13px; height: 13px; border: 1.5px solid #fff; border-radius: 50%; background: #e11d48; color: #fff; }
.ring { position: absolute; inset: 3px; transform: rotate(-90deg); }
.track { fill: none; stroke: var(--border-strong); stroke-width: 2.5; }
.bar { fill: none; stroke: var(--accent); stroke-width: 2.5; stroke-linecap: round; transition: stroke-dashoffset var(--medium) var(--ease); }
.text { display: grid; flex: 1; min-width: 0; line-height: 1.25; }
.name { font-size: var(--text-sm); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.size { color: var(--text-faint); font-size: var(--text-xs); font-variant-numeric: tabular-nums; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.failed .size { color: var(--danger); }
.open { display: flex; align-items: center; gap: var(--space-2); flex: 1; min-width: 0; padding: 0; border: 0; border-radius: var(--radius-sm); background: transparent; color: inherit; text-align: left; cursor: pointer; }
.open:focus-visible { outline: none; box-shadow: var(--ring); }
.facts { margin: 0; color: var(--text-dim); font-size: var(--text-sm); overflow-wrap: anywhere; }
.file-view { display: grid; justify-items: center; gap: var(--space-2); padding: var(--space-4); text-align: center; }
.facts-name { margin: 0; font-weight: var(--weight-medium); overflow-wrap: anywhere; }
.preview-actions { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2); width: 100%; }
.preview-facts { flex: 1 1 12ch; min-width: 0; }
.preview-buttons { display: flex; flex-wrap: wrap; gap: var(--space-2); margin-left: auto; }
.file-actions { display: flex; gap: var(--space-2); margin-top: var(--space-2); }
</style>
