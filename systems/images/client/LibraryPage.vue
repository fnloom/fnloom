<script setup lang="ts">
/**
 * The Images page (`/s/images/library`): the person's pictures, or the shared library (`?library=shared`), as a
 * gallery found by words and by what the pictures show (`?q=`), filtered by how they came (`?origin=`) and by tag
 * (`?tag=`). `?folder=` opens the image a library picture belongs to; `?picture=` offers to keep a picture that isn't
 * in the library yet. `/s/images/library/<id>` opens one image: the picture under the app's markup component, the
 * edit panel under it (what to change, the model with its price per picture and whether it keeps to a painted area,
 * the quality, the estimated cost; Edit runs `images/edit` as the person's own run, so it has its approval, cost and
 * undo), marks saved as named layers, and the history as a strip of versions (what made each, its prompt, model, cost
 * and who; Restore, Compare, Copy from here). Share, Copy to mine and Delete as runs too.
 */
import type { Markup } from '@fnloom/core';
import type { PageViewOf } from '@fnloom/sdk';
import { computed, reactive, ref, watch } from 'vue';
import { ORIGINS, type ImageOrigin, type ImagesContract } from '../shared/index.ts';
import { costLine, Library, libraryHub, maskLabel, originLabel, stepLabel, type LayerRow, type LibraryScope, type ModelRow, type Opened, type VersionRow } from './library.ts';

const view = defineProps<PageViewOf<ImagesContract>>();
const { Frame, Input, LoadState, Button, Badge, Banner, Image, ImageMarkup, Select, Textarea } = view.host.components;
const library = new Library(libraryHub(view.host));
const search = view.host.query.bind('q');
const originQuery = view.host.query.bind('origin');
const tagQuery = view.host.query.bind('tag');
const scopeQuery = view.host.query.bind('library');
const scope = computed<LibraryScope>(() => (scopeQuery.value === 'shared' ? 'shared' : 'mine'));
const openId = computed(() => view.path[0]);
const SCOPES: ReadonlyArray<{ value: LibraryScope; label: string }> = [{ value: 'mine', label: 'Mine' }, { value: 'shared', label: 'Shared' }];
const ORIGIN_CHOICES = [{ value: '', label: 'All' }, ...ORIGINS.map((origin) => ({ value: origin, label: originLabel(origin) }))];

/** Pictures' links to draw them with, by resource uri, filled as they arrive. */
const links = reactive(new Map<string, string>());
function srcOf(uri: string | undefined): string {
  if (uri === undefined) { return ''; }
  const known = links.get(uri);
  if (known === undefined) {
    links.set(uri, '');
    void library.src(uri).then((url) => { links.set(uri, url); }).catch(() => undefined);
  }
  return links.get(uri) ?? '';
}

function originOf(value: string | undefined): ImageOrigin | '' {
  return ORIGINS.find((origin) => origin === value) ?? '';
}
function when(at: number): string {
  return new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

// ─── The gallery ───
const items = ref<readonly Opened[]>([]);
const loading = ref(true);
const loaded = ref(false);
const problem = ref('');
async function loadList(): Promise<void> {
  loading.value = true;
  try {
    items.value = await library.list(search.value, { origin: originOf(originQuery.value), tag: tagQuery.value }, scope.value);
    problem.value = '';
    loaded.value = true;
  } catch (error) {
    problem.value = error instanceof Error ? error.message : 'Couldn\'t load your images.';
  } finally {
    loading.value = false;
  }
}
watch(() => [search.value, originQuery.value, tagQuery.value, scopeQuery.value, openId.value] as const, () => { if (openId.value === undefined) { void loadList(); } }, { immediate: true });

// a library picture's folder opens its image; a picture outside the library can be kept
const picture = computed(() => view.host.query.get('picture'));
watch(() => view.host.query.get('folder'), async (folder) => {
  if (folder === undefined || openId.value !== undefined) { return; }
  const found = await library.byFolder(folder).catch(() => undefined);
  if (found !== undefined) { view.host.go({ page: 'library', path: [found.id] }, { replace: true }); }
}, { immediate: true });
const keeping = ref(false);
async function keepPicture(): Promise<void> {
  const uri = picture.value;
  if (uri === undefined || keeping.value) { return; }
  keeping.value = true;
  try {
    const saved = await library.save(uri);
    if (!saved.ok) { view.host.notify.error('Couldn\'t keep the picture', saved.problem); return; }
    view.host.notify.ok('Saved to your images');
    if (saved.id !== undefined) { view.host.go({ page: 'library', path: [saved.id] }); }
  } finally {
    keeping.value = false;
  }
}

function openItem(id: string): void { view.host.go({ page: 'library', path: [id] }); }
function back(): void { view.host.go({ page: 'library', path: [] }); }

// ─── One image ───
const opened = ref<Opened | undefined>(undefined);
const openProblem = ref('');
const marks = ref<Markup | undefined>(undefined);
const readOnly = computed(() => opened.value?.shared !== undefined);
async function loadOne(id: string): Promise<void> {
  openProblem.value = '';
  try {
    const got = await library.open(id);
    if (got === undefined) { openProblem.value = 'This image is gone, or isn\'t yours.'; opened.value = undefined; return; }
    opened.value = got;
    marks.value = { width: got.value.file.width, height: got.value.file.height, shapes: [] };
    versions.value = undefined;
    compared.value = undefined;
    void loadVersions();
    void loadShared();
  } catch (error) {
    openProblem.value = error instanceof Error ? error.message : 'Couldn\'t open the image.';
  }
}
watch(openId, (id) => { if (id !== undefined) { void loadOne(id); } }, { immediate: true });

/** After a write: the image it left (this one again, or a new one) opened. */
async function after(outcome: { ok: true; id?: string; waiting?: string } | { ok: false; problem: string }, done: string): Promise<boolean> {
  if (!outcome.ok) { view.host.notify.error('It didn\'t work', outcome.problem); return false; }
  if (outcome.waiting !== undefined) { view.host.notify.ok('Waiting for your approval', outcome.waiting); return false; }
  view.host.notify.ok(done);
  const current = opened.value;
  if (outcome.id !== undefined && outcome.id !== current?.id) { view.host.go({ page: 'library', path: [outcome.id] }); return true; }
  if (current !== undefined) { await loadOne(current.id); }
  return true;
}

// ─── The edit panel ───
const prompt = ref('');
const model = ref('');
const quality = ref<'low' | 'medium' | 'high'>('medium');
const asNew = ref(false);
const editing = ref(false);
const models = ref<readonly ModelRow[]>([]);
const painted = computed(() => marks.value?.shapes.some((shape) => shape.kind === 'area') === true);
watch(() => [painted.value, quality.value, openId.value] as const, async ([edit]) => {
  if (openId.value === undefined || readOnly.value) { return; }
  models.value = await library.models(edit, quality.value).catch(() => []);
}, { immediate: true });
const modelChoices = computed(() => [
  { value: '', label: 'The admin\'s image model' },
  ...models.value.filter((row) => !row.role).map((row) => ({
    value: row.id, disabled: row.problem !== undefined,
    label: [row.name, costLine(row.cost), painted.value ? maskLabel(row.mask) : ''].filter((part) => part !== '').join(' · '),
  })),
]);
const estimate = computed(() => {
  const row = model.value === '' ? models.value.find((item) => item.role) : models.value.find((item) => item.id === model.value);
  return row?.cost === undefined ? '' : `About ${costLine(row.cost)}${painted.value && row.mask !== undefined ? `; ${maskLabel(row.mask)}` : ''}`;
});
async function runEdit(): Promise<void> {
  const current = opened.value;
  if (current === undefined || editing.value || prompt.value.trim() === '') { return; }
  editing.value = true;
  try {
    const outcome = await library.edit(current.id, { prompt: prompt.value.trim(), markup: marks.value, model: model.value, quality: quality.value, asNew: asNew.value, expect: current.version });
    if (await after(outcome, 'Edited')) { prompt.value = ''; }
  } finally {
    editing.value = false;
  }
}

// ─── Markup layers ───
const layerName = ref('Notes');
const savingLayer = ref(false);
async function saveLayer(): Promise<void> {
  const current = opened.value;
  if (current === undefined || marks.value === undefined || savingLayer.value) { return; }
  savingLayer.value = true;
  try {
    await after(await library.saveLayer(current.id, layerName.value.trim() || 'Notes', marks.value, current.version), 'Marks saved');
  } finally {
    savingLayer.value = false;
  }
}
function showLayer(layer: LayerRow): void {
  marks.value = { width: layer.width, height: layer.height, shapes: [...layer.shapes] };
  layerName.value = layer.name;
}
async function removeLayer(layer: LayerRow): Promise<void> {
  const current = opened.value;
  if (current === undefined) { return; }
  await after(await library.saveLayer(current.id, layer.name, { width: layer.width, height: layer.height, shapes: [] }, current.version), 'Marks removed');
}

// ─── History ───
const versions = ref<readonly VersionRow[] | undefined>(undefined);
const compared = ref<VersionRow | undefined>(undefined);
async function loadVersions(): Promise<void> {
  const current = opened.value;
  if (current === undefined || current.shared !== undefined) { return; }
  versions.value = await library.versions(current.id).catch(() => []);
}
async function restore(row: VersionRow): Promise<void> {
  const current = opened.value;
  if (current !== undefined) { await after(await library.revert(current.id, row.version), `Version ${String(row.version)} is back`); }
}
async function copyFrom(row?: VersionRow): Promise<void> {
  const current = opened.value;
  if (current !== undefined) { await after(await library.copy(current.id, row?.version), 'Copied to a new image'); }
}

// ─── Sharing and deleting ───
const sharing = ref(false);
async function share(): Promise<void> {
  const current = opened.value;
  if (current === undefined || sharing.value) { return; }
  sharing.value = true;
  try {
    const shared = await library.share(current.id);
    if (!shared.ok) { view.host.notify.error('Couldn\'t share', shared.problem); return; }
    view.host.notify.ok(shared.updated ? 'Shared again' : 'Shared', `A copy of ${current.value.title} is in the shared library.`);
    sharedCopy.value = shared.id;
  } finally {
    sharing.value = false;
  }
}
/** The person's shared copy of the open image, when they shared it (on a shared copy: itself, when they are its sharer). */
const sharedCopy = ref<string | undefined>(undefined);
const mayUnshare = computed(() => opened.value?.shared === undefined ? sharedCopy.value !== undefined : opened.value.shared.by === view.host.user.id);
async function loadShared(): Promise<void> {
  const current = opened.value;
  sharedCopy.value = undefined;
  if (current === undefined || current.shared !== undefined) { return; }
  sharedCopy.value = await library.sharedCopyOf(current.id, view.host.user.id).catch(() => undefined);
}
async function unshare(): Promise<void> {
  const current = opened.value;
  if (current === undefined || sharing.value) { return; }
  sharing.value = true;
  try {
    const outcome = await library.unshare(current.id);
    if (!outcome.ok) { view.host.notify.error('Couldn\'t unshare', outcome.problem); return; }
    view.host.notify.ok('Unshared', `${current.value.title} is out of the shared library.`);
    sharedCopy.value = undefined;
    if (current.shared !== undefined) { back(); }
  } finally {
    sharing.value = false;
  }
}
async function remove(): Promise<void> {
  const current = opened.value;
  if (current === undefined) { return; }
  const outcome = await library.remove(current.id);
  if (!outcome.ok) { view.host.notify.error('Couldn\'t delete', outcome.problem); return; }
  view.host.notify.ok('Deleted', `${current.value.title} is gone; undo its run to bring it back.`);
  back();
}
</script>

<template>
  <Frame v-if="openId === undefined" title="Images" description="Your pictures and what people shared. Find one by words or by what it shows; open it to mark it up, edit it and see its history." width="wide">
    <Banner v-if="picture !== undefined" tone="accent" icon="image" data-testid="images-keep">
      This picture isn't in your images yet.
      <Button size="sm" variant="primary" icon="image" :loading="keeping" data-testid="images-keep-button" @click="keepPicture">Save to my images</Button>
    </Banner>
    <div class="bar">
      <Input v-model="search.value" type="search" icon="search" label="Search images" placeholder="Search by words or by what a picture shows" hide-label clearable data-testid="images-search" />
      <div class="choices" role="group" aria-label="Library">
        <Button v-for="choice in SCOPES" :key="choice.value" size="sm" :variant="scope === choice.value ? 'secondary' : 'ghost'" :data-testid="`images-library-${choice.value}`" @click="scopeQuery.value = choice.value === 'mine' ? '' : choice.value">{{ choice.label }}</Button>
      </div>
      <div class="choices" role="group" aria-label="How they came">
        <Button v-for="choice in ORIGIN_CHOICES" :key="choice.value" size="sm" :variant="(originQuery.value ?? '') === choice.value ? 'secondary' : 'ghost'" :data-testid="`images-origin-${choice.value || 'all'}`" @click="originQuery.value = choice.value">{{ choice.label }}</Button>
      </div>
      <Input v-model="tagQuery.value" icon="hash" label="Tag" placeholder="Tag" hide-label clearable size="sm" data-testid="images-tag" />
    </div>
    <LoadState
      :loading="loading && !loaded" :problem="problem" :ready="loaded" :empty="loaded && items.length === 0" empty-icon="image"
      :empty-title="search.value.trim() !== '' ? 'No pictures match' : scope === 'shared' ? 'Nothing shared yet' : 'No pictures yet'"
      :empty-body="search.value.trim() !== '' ? 'Try other words, or clear the search.' : scope === 'shared' ? 'Open one of your pictures and Share it to put a copy here for everyone.' : 'Ask in a chat for a picture, or use Save to my images on any picture.'"
      @retry="loadList()"
    >
      <ul class="gallery" :class="{ dim: loading }" data-testid="images-gallery">
        <li v-for="item in items" :key="item.id">
          <button type="button" class="tile" data-testid="image-tile" :data-id="item.id" @click="openItem(item.id)">
            <Image :src="srcOf(item.value.file.uri)" :uri="item.value.file.uri" :alt="item.value.title" :name="item.value.title" :mime="item.value.file.mime" where="page" size="thumb" :actions="false" />
            <span class="name">{{ item.value.title }}</span>
            <span class="meta">{{ originLabel(item.value.origin) }} · {{ when(item.updatedAt) }}</span>
          </button>
        </li>
      </ul>
    </LoadState>
  </Frame>

  <Frame v-else :title="opened?.value.title ?? 'Image'" :description="opened?.value.about" width="full" keep-title>
    <Banner v-if="openProblem !== ''" tone="danger">{{ openProblem }}</Banner>
    <template v-if="opened">
      <div class="toolbar">
        <Button size="sm" variant="ghost" icon="chevron-left" data-testid="image-back" @click="back">Images</Button>
        <span class="version" data-testid="image-version">version {{ opened.version }} · {{ opened.value.file.width }}×{{ opened.value.file.height }}</span>
        <Badge v-if="readOnly" tone="accent" data-testid="image-shared">Shared copy</Badge>
        <span class="spacer" />
        <Button v-if="readOnly" size="sm" variant="primary" icon="copy" data-testid="image-copy-mine" @click="copyFrom()">Copy to mine</Button>
        <Button v-if="mayUnshare" size="sm" variant="ghost" icon="users" :loading="sharing" data-testid="image-unshare" @click="unshare">Unshare</Button>
        <template v-else>
          <Button size="sm" variant="ghost" icon="users" :loading="sharing" data-testid="image-share" @click="share">Share</Button>
          <Button size="sm" variant="ghost" icon="copy" data-testid="image-copy" @click="copyFrom()">Copy</Button>
          <Button size="sm" variant="ghost" icon="trash" data-testid="image-remove" @click="remove">Delete</Button>
        </template>
      </div>
      <div class="split">
        <section class="stage" aria-label="Picture">
          <div v-if="compared?.uri" class="pair" data-testid="image-compare">
            <figure><Image :src="srcOf(compared.uri)" :uri="compared.uri" :alt="`Version ${String(compared.version)}`" where="page" size="fit" /><figcaption>Version {{ compared.version }}</figcaption></figure>
            <figure><Image :src="srcOf(opened.value.file.uri)" :uri="opened.value.file.uri" :alt="opened.value.title" where="page" size="fit" /><figcaption>Now</figcaption></figure>
            <Button size="sm" variant="ghost" icon="x" @click="compared = undefined">Close</Button>
          </div>
          <ImageMarkup
            v-else v-model:markup="marks" :src="srcOf(opened.value.file.uri)" :mode="readOnly ? 'look' : 'edit'"
            :width="opened.value.file.width" :height="opened.value.file.height" data-testid="image-markup"
          >
            <template #edit>
              <div class="panel" data-testid="image-edit-panel">
                <Textarea v-model="prompt" label="What to change" placeholder="Say what to change, and what must stay the same" :rows="2" data-testid="image-edit-prompt" />
                <div class="row">
                  <Select v-model="model" :options="modelChoices" label="Model" size="sm" data-testid="image-edit-model" />
                  <Select v-model="quality" :options="[{ value: 'low', label: 'Draft' }, { value: 'medium', label: 'Medium' }, { value: 'high', label: 'High' }]" label="Quality" size="sm" />
                  <label class="check"><input v-model="asNew" type="checkbox"> Keep the original</label>
                </div>
                <div class="row">
                  <span class="estimate" data-testid="image-edit-estimate">{{ estimate }}</span>
                  <span class="spacer" />
                  <Button size="sm" variant="primary" icon="sparkles" :loading="editing" :disabled="prompt.trim() === ''" data-testid="image-edit-run" @click="runEdit">Edit</Button>
                </div>
              </div>
            </template>
          </ImageMarkup>
        </section>
        <aside class="side">
          <section v-if="!readOnly" class="block" aria-label="Saved marks">
            <h3>Saved marks</h3>
            <ul v-if="opened.value.markups.length > 0" class="layers" data-testid="image-layers">
              <li v-for="layer in opened.value.markups" :key="layer.id">
                <span class="name">{{ layer.name }}</span>
                <span class="meta">{{ layer.shapes.length }} marks{{ layer.by === 'model' ? ', by a model' : '' }}</span>
                <Button size="sm" variant="ghost" icon="eye" @click="showLayer(layer)">Show</Button>
                <Button size="sm" variant="ghost" icon="trash" @click="removeLayer(layer)">Remove</Button>
              </li>
            </ul>
            <div class="row">
              <Input v-model="layerName" label="Layer name" hide-label size="sm" placeholder="Layer name" />
              <Button size="sm" variant="secondary" :loading="savingLayer" :disabled="(marks?.shapes.length ?? 0) === 0" data-testid="image-save-layer" @click="saveLayer">Save marks</Button>
            </div>
          </section>
          <section v-if="opened.value.step.prompt" class="block" aria-label="Prompt">
            <h3>Prompt</h3>
            <p class="prompt">{{ opened.value.step.prompt }}</p>
          </section>
        </aside>
      </div>
      <section v-if="versions && versions.length > 0" class="history" aria-label="History" data-testid="image-history">
        <h3>History</h3>
        <ol class="strip">
          <li v-for="row in versions" :key="row.version" :class="{ now: row.version === opened.version }" data-testid="image-version-row">
            <Image v-if="row.uri" :src="srcOf(row.uri)" :uri="row.uri" :alt="`Version ${String(row.version)}`" where="page" size="thumb" :actions="false" />
            <span class="name">{{ row.version }}. {{ row.kind ? stepLabel(row.kind) : 'Changed' }}</span>
            <span v-if="row.prompt" class="meta prompt-line">{{ row.prompt }}</span>
            <span class="meta">{{ [row.model, costLine(row.cost), row.by, when(row.at)].filter((part) => part).join(' · ') }}</span>
            <span v-if="row.version !== opened.version" class="actions">
              <Button size="sm" variant="ghost" icon="undo" @click="restore(row)">Restore</Button>
              <Button size="sm" variant="ghost" icon="columns" @click="compared = row">Compare</Button>
              <Button size="sm" variant="ghost" icon="copy" @click="copyFrom(row)">Copy from here</Button>
            </span>
          </li>
        </ol>
      </section>
    </template>
  </Frame>
</template>

<style scoped>
.bar { display: flex; flex-wrap: wrap; gap: var(--space-3); align-items: center; margin-bottom: var(--space-4); }
.bar > :first-child { flex: 1 1 18rem; max-width: 520px; }
.choices { display: flex; flex-wrap: wrap; gap: var(--space-1); }
.gallery { display: grid; grid-template-columns: repeat(auto-fill, minmax(11rem, 1fr)); gap: var(--space-3); margin: 0; padding: 0; list-style: none; }
.gallery.dim { opacity: 0.6; }
.tile {
  display: grid; gap: var(--space-1); width: 100%; padding: var(--space-2); border: 1px solid var(--border); border-radius: var(--radius-lg);
  background: var(--surface); color: inherit; font: inherit; text-align: left; cursor: pointer;
}
.tile:hover, .tile:focus-visible { background: var(--surface-2); }
.name { font-weight: var(--weight-medium); font-size: var(--text-sm); overflow-wrap: anywhere; }
.meta { color: var(--text-faint); font-size: var(--text-xs); }
.toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); margin-bottom: var(--space-3); }
.spacer { flex: 1; }
.version { color: var(--text-faint); font-size: var(--text-sm); }
.split { display: grid; grid-template-columns: minmax(0, 3fr) minmax(16rem, 1fr); gap: var(--space-4); }
.stage { min-width: 0; }
.pair { display: grid; grid-template-columns: 1fr 1fr; gap: var(--space-2); align-items: start; }
.pair figure { margin: 0; display: grid; gap: var(--space-1); }
.pair figcaption { color: var(--text-dim); font-size: var(--text-xs); }
.panel { display: grid; gap: var(--space-2); margin-top: var(--space-2); }
.row { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
.check { display: inline-flex; align-items: center; gap: var(--space-1); font-size: var(--text-sm); color: var(--text-dim); }
.estimate { color: var(--text-dim); font-size: var(--text-sm); }
.side { display: grid; align-content: start; gap: var(--space-3); min-width: 0; }
.block { display: grid; gap: var(--space-2); padding: var(--space-3); border: 1px solid var(--border); border-radius: var(--radius-md); }
.block h3, .history h3 { margin: 0; font-size: var(--text-sm); }
.layers { display: grid; gap: var(--space-1); margin: 0; padding: 0; list-style: none; }
.layers li { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
.prompt { margin: 0; color: var(--text-dim); font-size: var(--text-sm); white-space: pre-wrap; }
.history { display: grid; gap: var(--space-2); margin-top: var(--space-4); }
.strip { display: flex; gap: var(--space-3); margin: 0; padding: 0 0 var(--space-2); list-style: none; overflow-x: auto; }
.strip li { display: grid; align-content: start; gap: var(--space-1); flex: 0 0 12rem; padding: var(--space-2); border: 1px solid var(--border); border-radius: var(--radius-md); }
.strip li.now { border-color: var(--accent); }
.prompt-line { display: -webkit-box; overflow: hidden; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
.actions { display: flex; flex-wrap: wrap; gap: var(--space-1); }
@media (max-width: 760px) {
  .split { grid-template-columns: minmax(0, 1fr); }
  .pair { grid-template-columns: 1fr; }
}
</style>
