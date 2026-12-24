<script setup lang="ts">
/**
 * The input for a picture (`PictureField` gives it to forms as the input of `artifacts/Picture`): shown as it is, picked from the person's images, uploaded or dropped on
 * it, or its address typed. Uploading and picking need the page around it (`PAGE_HOST`); in a form elsewhere only the
 * address is asked for. With `readonly` it is the picture alone.
 */
import { ResourceUri } from '@fnloom/core';
import { APP_COMPONENTS, PAGE_HOST } from '@fnloom/sdk';
import { computed, inject, onBeforeUnmount, ref, useTemplateRef, watch } from 'vue';
import { cantImport, importHub } from './importing.ts';
import { Library, libraryHub } from './library.ts';

const props = withDefaults(defineProps<{ modelValue: string | undefined; problems: readonly string[]; readonly: boolean; note?: string }>(), { note: '' });
const emit = defineEmits<{ 'update:modelValue': [value: string | undefined] }>();
const parts = inject(APP_COMPONENTS, undefined);
const host = inject(PAGE_HOST, undefined);
/** What a browser and every export can draw. */
const PICTURES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/svg+xml'] as const;
const IMAGE = /^images:(rec_[\w]+)$/;

const files = host === undefined ? undefined : importHub(host);
const library = host === undefined ? undefined : new Library(libraryHub(host));
const picker = useTemplateRef<HTMLInputElement>('picker');
const address = computed(() => props.modelValue ?? '');
/** What is asked with: the buttons, the person's images, or the address. */
const asking = ref<'' | 'images' | 'address'>('');
const sent = ref<number | undefined>(undefined);
const problem = ref('');
const dragging = ref(false);
let stop: AbortController | undefined;
onBeforeUnmount(() => stop?.abort());

/** A library image's current picture, or '' when it can't be read. */
async function pictureOf(image: string): Promise<string> {
  return /\]\((hub:[^)\s]+)/.exec(await library?.withImages(`![](${image})`).catch(() => '') ?? '')?.[1] ?? '';
}

/** The picture as the browser can show it: a library image is its current one. */
const shown = ref('');
watch(address, async (now) => {
  problem.value = '';
  if (!IMAGE.test(now)) { shown.value = now; return; }
  shown.value = '';
  const uri = await pictureOf(now);
  if (address.value === now) { shown.value = uri; }
}, { immediate: true });
const uri = computed(() => ResourceUri.safeParse(shown.value).data);
/** The image picked last, and the picture it gave. */
const last = ref<{ id: string; uri: string }>();
const picked = computed(() => { const id = last.value !== undefined && last.value.uri === address.value ? last.value.id : IMAGE.exec(address.value)?.[1]; return id === undefined ? [] : [id]; });

function set(value: string): void { emit('update:modelValue', value.trim() === '' ? undefined : value.trim()); }
/** The picture itself, not `images:<id>`: only the image's owner reads that, and what is filled in may be shared. */
async function pick(ids: readonly string[]): Promise<void> {
  const id = ids.at(-1);
  if (id === undefined) { set(''); return; }
  asking.value = '';
  const image = `images:${id}`;
  const uri = await pictureOf(image) || image;
  last.value = { id, uri };
  set(uri);
}

async function take(file: File | undefined): Promise<void> {
  if (file === undefined || files === undefined || sent.value !== undefined) { return; }
  const cant = PICTURES.some((mime) => mime === file.type) ? cantImport(file) : 'Use a PNG, JPEG, GIF, WebP or SVG picture.';
  if (cant !== undefined) { problem.value = cant; return; }
  problem.value = '';
  sent.value = 0;
  stop = new AbortController();
  const { signal } = stop;
  try {
    const kept = await files.upload(file, (part) => { sent.value = part; }, signal);
    if (!signal.aborted) { set(kept); asking.value = ''; }
  } catch (error) {
    if (!signal.aborted) { problem.value = error instanceof Error ? error.message : 'The picture could not be uploaded.'; }
  } finally {
    sent.value = undefined;
  }
}
function chosen(event: Event): void {
  if (!(event.target instanceof HTMLInputElement)) { return; }
  void take(event.target.files?.[0]);
  event.target.value = '';
}
function dropped(event: DragEvent): void {
  dragging.value = false;
  if (files === undefined || event.dataTransfer?.types.includes('Files') !== true) { return; }
  event.preventDefault();
  event.stopPropagation();
  void take(event.dataTransfer.files[0]);
}
function over(event: DragEvent): void {
  if (files === undefined || event.dataTransfer?.types.includes('Files') !== true) { return; }
  event.preventDefault();
  event.stopPropagation();
  dragging.value = true;
}
</script>

<template>
  <div v-if="readonly" class="picture" data-testid="picture-input">
    <component :is="parts.Image" v-if="parts && shown !== ''" :src="shown" :uri="uri" where="artifact" size="thumb" name="picture" alt="" />
    <span class="where">{{ address }}</span>
  </div>
  <div v-else class="picture" :class="{ dragging, bad: problems.length > 0 }" data-testid="picture-input" @dragenter="over" @dragover="over" @dragleave="dragging = false" @drop="dropped">
    <div class="line">
      <component :is="parts.Image" v-if="parts && shown !== ''" class="shown" :src="shown" :uri="uri" where="artifact" size="thumb" name="picture" alt="The picture chosen" :actions="false" />
      <span v-else class="empty" aria-hidden="true"><component :is="parts.Icon" v-if="parts" name="image" :size="20" /></span>
      <div class="ways">
        <p v-if="note !== ''" class="note">{{ note }}</p>
        <p v-if="sent !== undefined" class="note" role="status">Uploading, {{ Math.round(sent * 100) }}%</p>
        <div v-else-if="parts && host" class="buttons">
          <component :is="parts.Button" size="sm" variant="secondary" icon="upload" data-testid="picture-upload" @click="picker?.click()">{{ address === '' ? 'Upload' : 'Upload another' }}</component>
          <component :is="parts.Button" size="sm" variant="ghost" icon="image" :aria-expanded="asking === 'images'" data-testid="picture-images" @click="asking = asking === 'images' ? '' : 'images'">Your images</component>
          <component :is="parts.Button" size="sm" variant="ghost" icon="link" :aria-expanded="asking === 'address'" data-testid="picture-address" @click="asking = asking === 'address' ? '' : 'address'">Address</component>
          <component :is="parts.Button" v-if="address !== ''" size="sm" variant="ghost" icon="x" aria-label="Take the picture out" data-testid="picture-remove" @click="set('')" />
        </div>
      </div>
    </div>
    <input ref="picker" type="file" hidden :accept="PICTURES.join(',')" aria-label="A picture" data-testid="picture-file" @change="chosen">
    <component :is="parts.RecordPicker" v-if="parts && asking === 'images'" :model-value="picked" type="images/Image" label="One of your images" hide-label placeholder="Search your images" :max="1" testid="picture-library" @update:model-value="pick" />
    <component
      :is="parts.Input" v-if="parts && (asking === 'address' || host === undefined)" :model-value="address" label="Address" hide-label size="sm" placeholder="hub://resources/… or images:rec_…"
      data-testid="picture-typed" @update:model-value="set"
    />
    <p v-if="problem !== ''" class="problem" role="alert" data-testid="picture-problem">{{ problem }}</p>
  </div>
</template>

<style scoped>
.picture { display: grid; gap: var(--space-2); min-width: 0; border-radius: var(--radius); }
.picture.dragging { outline: 2px dashed var(--accent); outline-offset: 4px; }
.line { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-3); min-width: 0; }
.shown, .empty { flex: none; width: 4rem; height: 4rem; border: 1px solid var(--border); border-radius: var(--radius); overflow: hidden; }
.empty { display: grid; place-items: center; border-style: dashed; background: var(--surface-2); color: var(--text-faint); }
.bad .empty { border-color: var(--danger); }
.ways { display: grid; flex: 1 1 12rem; gap: var(--space-1); min-width: 0; }
.buttons { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-1); }
.note, .where { margin: 0; color: var(--text-dim); font-size: var(--text-sm); overflow-wrap: anywhere; }
.problem { margin: 0; color: var(--danger); font-size: var(--text-sm); }
</style>
