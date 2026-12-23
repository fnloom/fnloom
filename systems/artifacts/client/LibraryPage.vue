<script setup lang="ts">
/**
 * The Artifacts page (`/s/artifacts/library`): the person's documents, diagrams, sheets, decks and pages, or the
 * shared library (`?library=shared`), searched by the hub (`?q=`) and filtered by kind (`?kind=`), newest change first.
 * Files dropped on the list, or picked with Upload, become artifacts (templates, on their tab) (`importing.ts`), each with a card that says what
 * its import kept and left out.
 * Each row stacks its title, its about (two lines at most) and a line with its kind, errors and when it changed.
 * `/s/artifacts/library/<id>` opens one in tabs (`?tab=`): View (the default), its live preview (a document as its exports
 * look, a deck as slides, a page in its sandboxed frame), Pages (a document's pages as they come out), and Source, its editor, which View draws as it is typed; a sheet as a grid whose cells are set one at a time
 * (`artifacts/sheet_set`). Save keeps the source as a new version through `artifacts/rewrite` (the person's own run,
 * so its check comes back and it can be undone); the exact look (Render), the versions with their changes and
 * Restore, downloads, Share (a copy into the shared library) and, for a shared copy, Copy to mine. Widgets and sheet
 * charts draw live here.
 *
 * The Templates tab (`?library=templates`) is a gallery of the person's templates and the shared ones, by category
 * (`?category=`); `/s/artifacts/library/use/<id>` makes an artifact from one (a form of its slots, or the agent). "Save as
 * template" on an open artifact is the slot editor (`?template=edit`); a template's View shows its sample values. "Use a
 * look" puts a template's look on the open one (`?look=pick`, `UseLook`).
 */
import type { ResourceUri } from '@fnloom/core';
import type { PageViewOf } from '@fnloom/sdk';
import { computed, provide, ref, shallowRef, watch } from 'vue';
import { ARTIFACT_KINDS, type ArtifactKind, type ArtifactsContract, type CellInput, type CheckResult, type WidgetEmbed } from '../shared/index.ts';
import ArtifactPreview from './ArtifactPreview.vue';
import { DOCUMENT_READER } from './document-frame.ts';
import DocumentPages from './DocumentPages.vue';
import ImportCards from './ImportCards.vue';
import { Importer, IMPORT_EXTENSIONS, importHub, TIDY, type TemplateKeeps } from './importing.ts';
import TemplateEditor from './TemplateEditor.vue';
import TemplateGallery from './TemplateGallery.vue';
import { sampleSource } from './templates.ts';
import TemplateUpload from './TemplateUpload.vue';
import UseLook from './UseLook.vue';
import UseTemplate from './UseTemplate.vue';
import { checkLine, downloadsOf, kindLabel, Library, libraryHub, type DownloadChoice, type LibraryScope, type Opened, type VersionRow } from './library.ts';

const view = defineProps<PageViewOf<ArtifactsContract>>();
const { Frame, Input, LoadState, Button, Icon, Badge, Banner, Image } = view.host.components;
const library = new Library(libraryHub(view.host));
provide(DOCUMENT_READER, library.documents());
const search = view.host.query.bind('q');
const kindFilter = view.host.query.bind('kind');
const scopeQuery = view.host.query.bind('library');
const scope = computed<LibraryScope>(() => (scopeQuery.value === 'shared' ? 'shared' : 'mine'));
/** The template being used (`library/use/<id>`), and the artifact opened. */
const useId = computed(() => (view.path[0] === 'use' ? view.path[1] : undefined));
const openId = computed(() => (useId.value === undefined ? view.path[0] : undefined));
const templatesTab = computed(() => scopeQuery.value === 'templates');
const category = view.host.query.bind('category');

// ─── The list ───
const items = shallowRef<readonly Opened[]>([]);
const loading = ref(true);
const loaded = ref(false);
const problem = ref('');
const KINDS: ReadonlyArray<{ value: ArtifactKind | ''; label: string }> = [
  { value: '', label: 'All' }, { value: 'document', label: 'Documents' }, { value: 'diagram', label: 'Diagrams' }, { value: 'sheet', label: 'Sheets' },
  { value: 'deck', label: 'Decks' }, { value: 'page', label: 'Pages' },
];
const SCOPES: ReadonlyArray<{ value: LibraryScope | 'templates'; label: string }> = [{ value: 'mine', label: 'Mine' }, { value: 'shared', label: 'Shared' }, { value: 'templates', label: 'Templates' }];
const tabOpen = computed(() => (templatesTab.value ? 'templates' : scope.value));
/** What an empty list says, by what is shown. */
const EMPTY: Readonly<Record<LibraryScope | 'templates', { title: string; body: string }>> = {
  mine: { title: 'No artifacts yet', body: 'Ask in a chat for a document, diagram, spreadsheet, slide deck or small web page to keep, or upload a file: Word, PowerPoint, Excel, PDF, Markdown and more.' },
  shared: { title: 'Nothing shared yet', body: 'Open one of your artifacts and Share it to put a copy here for everyone.' },
  templates: { title: 'No templates yet', body: 'Open an artifact you make again and again and pick Save as template, upload your Word, PowerPoint or Excel template, or ask for one in a chat.' },
};
const ICONS: Readonly<Record<ArtifactKind, string>> = { document: 'file', diagram: 'graph', sheet: 'grid', deck: 'image', page: 'globe' };

/** The kind filter as a kind, or every kind. */
function kindOf(value: string | undefined): ArtifactKind | '' {
  return ARTIFACT_KINDS.find((kind) => kind === value) ?? '';
}

async function loadList(): Promise<void> {
  loading.value = true;
  try {
    const kind = kindOf(kindFilter.value);
    items.value = templatesTab.value ? await library.templates(search.value, kind) : await library.list(search.value, kind, scope.value);
    problem.value = '';
    loaded.value = true;
  } catch (error) {
    problem.value = error instanceof Error ? error.message : 'Couldn\'t load your artifacts.';
  } finally {
    loading.value = false;
  }
}
watch(() => [search.value, kindFilter.value, scopeQuery.value, openId.value, useId.value] as const, () => { if (openId.value === undefined && useId.value === undefined) { void loadList(); } }, { immediate: true });

// ─── Importing files ───
const importer = new Importer(importHub(view.host), () => { if (openId.value === undefined && useId.value === undefined) { void loadList(); } });
/** The files on their way that the tab shows: templates on theirs, the rest on the lists. */
const imports = computed(() => importer.jobs.value.filter((job) => (job.keeps !== undefined) === templatesTab.value));
/** Files that wait for what a template keeps of them (none yet when it is asked first). */
const uploading = shallowRef<readonly File[] | undefined>(undefined);
function takeTemplates(files: readonly File[], keeps: TemplateKeeps): void {
  uploading.value = undefined;
  void importer.add(files, keeps);
}
const picker = ref<HTMLInputElement | null>(null);
/** Files are being dragged over the list. */
const dragging = ref(false);
/** Whether a drag carries files (text dragged about the page isn't for us). */
const carriesFiles = (event: DragEvent) => event.dataTransfer?.types.includes('Files') === true;

function take(files: FileList | null | undefined): void {
  // the new artifacts are the person's own
  if (files === null || files === undefined || files.length === 0) { return; }
  if (scope.value === 'shared') { scopeQuery.value = ''; }
  void importer.add(files);
}
function picked(event: Event): void {
  if (!(event.target instanceof HTMLInputElement)) { return; }
  take(event.target.files);
  event.target.value = '';
}
function over(event: DragEvent): void {
  if (!carriesFiles(event)) { return; }
  event.preventDefault();
  dragging.value = true;
}
function left(event: DragEvent): void {
  // moving onto something inside the zone isn't leaving it
  if (event.currentTarget instanceof Element && event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) { return; }
  dragging.value = false;
}
function dropped(event: DragEvent): void {
  dragging.value = false;
  if (!carriesFiles(event)) { return; }
  event.preventDefault();
  if (templatesTab.value) { uploading.value = [...event.dataTransfer?.files ?? []]; return; }
  take(event.dataTransfer?.files);
}

function when(at: number): string {
  return new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

// ─── One artifact ───
const opened = shallowRef<Opened | undefined>(undefined);
/** The open artifact's tab: View (the default), a document's Pages, or Source. */
type Tab = 'view' | 'pages' | 'source';
interface TabChoice { readonly value: Tab; readonly label: string; readonly icon: string }
const tabQuery = view.host.query.bind('tab');
const VIEW_TAB: TabChoice = { value: 'view', label: 'View', icon: 'eye' };
const PAGES_TAB: TabChoice = { value: 'pages', label: 'Pages', icon: 'file' };
const SOURCE_TAB: TabChoice = { value: 'source', label: 'Source', icon: 'code' };
const tabs = computed<readonly TabChoice[]>(() => (opened.value?.value.kind === 'document' ? [VIEW_TAB, PAGES_TAB, SOURCE_TAB] : [VIEW_TAB, SOURCE_TAB]));
const tab = computed<Tab>(() => tabs.value.find((one) => one.value === tabQuery.value)?.value ?? 'view');
const draft = ref('');
const version = ref(0);
const check = ref<CheckResult | undefined>(undefined);
const saving = ref(false);
const saveProblem = ref('');
const openProblem = ref('');
const shown = ref('');
let typing: ReturnType<typeof setTimeout> | undefined;
const changed = computed(() => opened.value !== undefined && draft.value !== opened.value.value.source);
/** A shared copy is read here; it changes only by its sharer sharing again. */
const readOnly = computed(() => opened.value?.shared !== undefined);

async function loadOne(id: string): Promise<void> {
  openProblem.value = '';
  try {
    const got = await library.open(id);
    if (got === undefined) { openProblem.value = 'This artifact is gone, or isn\'t yours.'; opened.value = undefined; return; }
    opened.value = got;
    draft.value = got.value.source;
    shown.value = got.value.source;
    version.value = got.version;
    check.value = undefined;
    versions.value = undefined;
    picture.value = undefined;
  } catch (error) {
    openProblem.value = error instanceof Error ? error.message : 'Couldn\'t open the artifact.';
  }
}
watch(() => openId.value ?? useId.value, (id) => { if (id !== undefined) { void loadOne(id); } }, { immediate: true });
// the preview follows the editor a moment after typing stops
// back on View, it shows what was typed at once
watch(tab, (now) => { if (now === 'view') { shown.value = draft.value; } });
watch(draft, (text) => {
  if (typing !== undefined) { clearTimeout(typing); }
  typing = setTimeout(() => { shown.value = text; }, 300);
});
// the preview draws library images (`images:<id>`) as their current pictures
const drawn = ref('');
let asked = '';
watch([shown, () => opened.value?.value.template], async () => {
  // a template is shown as it looks with its sample values
  const value = opened.value?.value;
  const text = value === undefined ? shown.value : sampleSource(value, shown.value);
  asked = text;
  drawn.value = text;
  const resolved = await library.withImages(text).catch(() => text);
  if (asked === text) { drawn.value = resolved; }
}, { immediate: true });

async function save(): Promise<void> {
  const current = opened.value;
  if (current === undefined || saving.value) { return; }
  saving.value = true;
  saveProblem.value = '';
  try {
    const saved = await library.save(current.id, draft.value, version.value);
    if (!saved.ok) { saveProblem.value = saved.problem; return; }
    version.value = saved.version;
    check.value = saved.check;
    opened.value = { ...current, version: saved.version, value: { ...current.value, source: draft.value } };
    view.host.notify.ok('Saved', `${current.value.title}, version ${String(saved.version)}`);
  } catch (error) {
    saveProblem.value = error instanceof Error ? error.message : 'Couldn\'t save.';
  } finally {
    saving.value = false;
  }
}

/** What a kind's source is written in. */
const SOURCE_NAMES: Readonly<Record<ArtifactKind, string>> = { document: 'Markdown', diagram: 'Mermaid', sheet: 'JSON', deck: 'Markdown slides', page: 'HTML' };

function back(): void { view.host.go({ page: 'library', path: [] }); }
/** Have an imported document tidied, in a chat of its own. */
async function tidy(artifact: { readonly id: string; readonly title: string }): Promise<void> {
  try {
    await view.host.openChat({ title: `Tidy ${artifact.title}`, run: { fn: TIDY, args: { id: artifact.id } } });
  } catch (error) {
    view.host.notify.error('Couldn\'t open a chat', error instanceof Error ? error.message : undefined);
  }
}
function openItem(id: string): void { view.host.go({ page: 'library', path: [id] }); }

const widget = (embed: WidgetEmbed) => library.widget(embed);
/** The open sheet's cells' looks under its rules, from the hub. */
const looks = (sheet: string) => (openId.value === undefined ? Promise.resolve({ problem: 'Nothing is open.' }) : library.looks(openId.value, sheet));

/** Set one cell of the open sheet; the problem when it didn't keep. */
async function setCell(sheet: string, cell: string, input: CellInput | null): Promise<string | undefined> {
  const current = opened.value;
  if (current === undefined) { return 'Nothing is open.'; }
  const saved = await library.setCell(current.id, sheet, cell, input, version.value);
  if (!saved.ok) { return saved.problem; }
  check.value = saved.check;
  await loadOne(current.id);
  check.value = saved.check;
  return undefined;
}

// ─── Sharing ───
const sharing = ref(false);
async function share(): Promise<void> {
  const current = opened.value;
  if (current === undefined || sharing.value) { return; }
  sharing.value = true;
  try {
    const shared = await library.share(current.id);
    if (!shared.ok) { view.host.notify.error('Couldn\'t share', shared.problem); return; }
    view.host.notify.ok(shared.updated ? 'Shared again' : 'Shared', `A copy of ${current.value.title} is in the shared library.`);
  } finally {
    sharing.value = false;
  }
}
async function copyToMine(): Promise<void> {
  const current = opened.value;
  if (current === undefined || sharing.value) { return; }
  sharing.value = true;
  try {
    const copied = await library.copy(current.id);
    if (!copied.ok) { view.host.notify.error('Couldn\'t copy', copied.problem); return; }
    view.host.notify.ok('Copied', `${current.value.title} is now in your artifacts.`);
    view.host.go({ page: 'library', path: [copied.id] });
  } finally {
    sharing.value = false;
  }
}

// ── Templates ──
const templateQuery = view.host.query.bind('template');
const editing = computed(() => templateQuery.value === 'edit' && !readOnly.value);
function useTemplate(id: string): void { view.host.go({ page: 'library', path: ['use', id] }); }
function toTemplates(): void { view.host.go({ page: 'library', path: [], query: { library: 'templates' } }); }
const lookQuery = view.host.query.bind('look');
/** Whether the open one can take a look: a page's is its own CSS, a diagram's its lines. */
const takesLook = computed(() => !readOnly.value && (opened.value?.value.kind === 'document' || opened.value?.value.kind === 'deck' || opened.value?.value.kind === 'sheet'));
/** A look was put on, or taken off again: read the artifact as it is now. */
async function lookChanged(checked: CheckResult | undefined): Promise<void> {
  const current = opened.value;
  if (current === undefined) { return; }
  await loadOne(current.id);
  check.value = checked;
}
/** A template's picture, drawn by the hub with its sample values. */
const drawTemplate = async (id: string): Promise<ResourceUri> => (await library.render(id, 1)).uri;
/** The slot editor saved: read the artifact again (the hub tidies what it keeps) and show its check. */
async function templateSaved(checked: CheckResult): Promise<void> {
  templateQuery.value = '';
  const current = opened.value;
  if (current === undefined) { return; }
  await loadOne(current.id);
  check.value = checked;
}

// ─── Downloads ───
const downloading = ref('');
async function download(choice: DownloadChoice): Promise<void> {
  const current = opened.value;
  if (current === undefined || downloading.value !== '') { return; }
  downloading.value = choice.id;
  try {
    const file = await library.download(current.id, choice);
    const link = document.createElement('a');
    link.href = file.url;
    link.download = file.name;
    link.click();
  } catch (error) {
    view.host.notify.error('Couldn\'t make the file', error instanceof Error ? error.message : undefined);
  } finally {
    downloading.value = '';
  }
}

// ─── The exact look ───
const picture = ref<ResourceUri | undefined>(undefined);
const pictureBusy = ref(false);
const pageShown = ref(1);
const pages = ref(1);
async function render(): Promise<void> {
  const current = opened.value;
  if (current === undefined) { return; }
  pictureBusy.value = true;
  try {
    const drawn = await library.render(current.id, pageShown.value);
    picture.value = drawn.uri;
    pages.value = drawn.pages;
  } catch (error) {
    view.host.notify.error('Couldn\'t draw the page', error instanceof Error ? error.message : undefined);
  } finally {
    pictureBusy.value = false;
  }
}
/** One page of the open document, for its Pages. */
const drawPage = (page: number) => (openId.value === undefined ? Promise.reject(new Error('Nothing is open.')) : library.render(openId.value, page));
function turn(by: number): void {
  pageShown.value = Math.min(Math.max(1, pageShown.value + by), pages.value);
  void render();
}

// ─── Versions ───
const versions = ref<readonly VersionRow[] | undefined>(undefined);
const diffText = ref('');
const diffOf = ref(0);
async function showVersions(): Promise<void> {
  const current = opened.value;
  if (current === undefined) { return; }
  if (versions.value !== undefined) { versions.value = undefined; return; }
  try {
    versions.value = await library.versions(current.id);
  } catch (error) {
    view.host.notify.error('Couldn\'t read the versions', error instanceof Error ? error.message : undefined);
  }
}
async function showDiff(from: number): Promise<void> {
  const current = opened.value;
  if (current === undefined) { return; }
  diffOf.value = from;
  diffText.value = await library.diff(current.id, from).catch(() => 'The change could not be read.');
}
async function restore(from: number): Promise<void> {
  const current = opened.value;
  if (current === undefined) { return; }
  const outcome = await library.revert(current.id, from);
  if (!outcome.ok) { view.host.notify.error('Couldn\'t restore', outcome.problem); return; }
  await loadOne(current.id);
  view.host.notify.ok('Restored', `Version ${String(from)} is back as the newest version.`);
}
</script>

<template>
  <Frame v-if="useId !== undefined" :title="opened === undefined ? 'New from a template' : `New from ${opened.value.title}`" :description="opened?.value.about" width="wide" keep-title>
    <Banner v-if="openProblem !== ''" tone="danger">{{ openProblem }}</Banner>
    <Banner v-else-if="opened !== undefined && opened.value.template === undefined" tone="warn">This artifact is no longer a template.</Banner>
    <UseTemplate v-else-if="opened" :key="opened.id" :template="opened" :library="library" :host="view.host" :draw="drawTemplate" @made="openItem" @open="openItem(opened.id)" @cancel="toTemplates" />
  </Frame>

  <Frame v-else-if="openId === undefined" keep-title title="Artifacts" description="Your documents, diagrams, sheets, decks and pages, and what people shared. Open one to edit it beside a live preview, see its versions, download or share it." width="wide">
    <div class="zone" :class="{ dragging }" data-testid="artifacts-drop" @dragenter="over" @dragover="over" @dragleave="left" @drop="dropped">
      <p v-if="dragging" class="hint" aria-hidden="true"><Icon name="upload" :size="16" /> Drop to import</p>
      <div class="bar">
        <Input v-model="search.value" type="search" icon="search" label="Search artifacts" placeholder="Search artifacts" hide-label clearable data-testid="artifacts-search" />
        <div class="kinds" role="group" aria-label="Library">
          <Button v-for="choice in SCOPES" :key="choice.value" size="sm" :variant="tabOpen === choice.value ? 'secondary' : 'ghost'" :data-testid="`artifacts-library-${choice.value}`" @click="scopeQuery.value = choice.value === 'mine' ? '' : choice.value">{{ choice.label }}</Button>
        </div>
        <div class="kinds" role="group" aria-label="Kind">
          <Button v-for="choice in KINDS" :key="choice.value" size="sm" :variant="(kindFilter.value ?? '') === choice.value ? 'secondary' : 'ghost'" :data-testid="`artifacts-kind-${choice.value || 'all'}`" @click="kindFilter.value = choice.value">{{ choice.label }}</Button>
        </div>
        <Button v-if="templatesTab" size="sm" variant="primary" icon="upload" class="upload" title="Make a template from a Word, PowerPoint, Excel or other file. You can also drop it on this page." :aria-expanded="uploading !== undefined" data-testid="templates-upload" @click="uploading = uploading === undefined ? [] : undefined">Upload</Button>
        <template v-else>
          <Button size="sm" variant="primary" icon="upload" class="upload" title="Word, PowerPoint, Excel, OpenDocument, RTF, EPUB, PDF, Markdown, HTML, CSV or Mermaid files. You can also drop them on this page." data-testid="artifacts-upload" @click="picker?.click()">Upload</Button>
          <input ref="picker" type="file" multiple hidden :accept="IMPORT_EXTENSIONS.join(',')" aria-label="Files to import" data-testid="artifacts-files" @change="picked">
        </template>
      </div>
      <TemplateUpload v-if="templatesTab && uploading !== undefined" :files="uploading" :components="view.host.components" @take="takeTemplates" @cancel="uploading = undefined" />
      <ImportCards v-if="imports.length > 0" :jobs="imports" :components="{ Badge, Button, Icon }" @open="openItem" @remove="importer.remove($event)" @look="view.host.goRun($event)" @tidy="tidy" />
      <LoadState
        :loading="loading && !loaded" :problem="problem" :ready="loaded" :empty="loaded && items.length === 0" empty-icon="file"
        :empty-title="search.value.trim() !== '' ? `No ${templatesTab ? 'templates' : 'artifacts'} match` : EMPTY[tabOpen].title"
        :empty-body="search.value.trim() !== '' ? 'Try other words, or clear the search.' : EMPTY[tabOpen].body"
        @retry="loadList()"
      >
        <TemplateGallery v-if="templatesTab" :items="items" :category="category.value" :draw="drawTemplate" @use="useTemplate" @category="category.value = $event" />
        <ul v-else class="list" :class="{ dim: loading }" data-testid="artifacts-list">
          <li v-for="item in items" :key="item.id">
            <button type="button" class="row" data-testid="artifact-row" :data-id="item.id" @click="openItem(item.id)">
              <Icon :name="ICONS[item.value.kind]" :size="16" class="lead" />
              <span class="main">
                <span class="name">{{ item.value.title }}</span>
                <span v-if="item.value.about !== ''" class="about" :title="item.value.about">{{ item.value.about }}</span>
                <span class="meta">
                  <Badge tone="neutral">{{ kindLabel(item.value.kind) }}</Badge>
                  <Badge v-if="item.value.template !== undefined" tone="neutral">Template</Badge>
                  <Badge v-if="item.shared !== undefined" tone="accent">Shared</Badge>
                  <span v-if="item.value.errors > 0" class="errors">{{ item.value.errors }} {{ item.value.errors === 1 ? 'error' : 'errors' }}</span>
                  <span class="when">{{ when(item.updatedAt) }}</span>
                </span>
              </span>
            </button>
          </li>
        </ul>
      </LoadState>
    </div>
  </Frame>

  <Frame v-else :title="opened?.value.title ?? 'Artifact'" :description="opened?.value.about" width="full" keep-title>
    <Banner v-if="openProblem !== ''" tone="danger">{{ openProblem }}</Banner>
    <template v-if="opened">
      <div class="toolbar">
        <Button size="sm" variant="ghost" icon="chevron-left" data-testid="artifact-back" @click="back">Artifacts</Button>
        <Badge tone="neutral">{{ kindLabel(opened.value.kind) }}</Badge>
        <span class="version" data-testid="artifact-version">version {{ version }}</span>
        <Badge v-if="readOnly" tone="accent" data-testid="artifact-shared">Shared copy</Badge>
        <Badge v-if="opened.value.template !== undefined" tone="neutral" data-testid="artifact-template">Template</Badge>
        <Button v-if="opened.value.madeFrom !== undefined" size="sm" variant="ghost" icon="layers" data-testid="artifact-made-from" @click="openItem(opened.value.madeFrom.template)">Its template</Button>
        <span class="spacer" />
        <Button v-if="opened.value.template !== undefined" size="sm" variant="secondary" icon="plus" data-testid="artifact-use" @click="useTemplate(opened.id)">Use template</Button>
        <Button v-if="!readOnly && opened.value.kind !== 'sheet'" size="sm" variant="primary" icon="check" :loading="saving" :disabled="!changed" data-testid="artifact-save" @click="save">Save</Button>
        <Button v-if="readOnly" size="sm" variant="primary" icon="copy" :loading="sharing" data-testid="artifact-copy" @click="copyToMine">Copy to mine</Button>
        <Button v-else size="sm" variant="ghost" icon="users" :loading="sharing" data-testid="artifact-share" @click="share">Share</Button>
        <Button v-if="!readOnly" size="sm" variant="ghost" icon="clock" data-testid="artifact-versions" @click="showVersions">Versions</Button>
        <Button v-if="!readOnly" size="sm" variant="ghost" icon="layers" :disabled="changed" data-testid="artifact-save-template" @click="templateQuery.value = editing ? '' : 'edit'">{{ opened.value.template === undefined ? 'Save as template' : 'Template settings' }}</Button>
        <Button v-if="takesLook" size="sm" variant="ghost" icon="palette" :disabled="changed" :aria-expanded="lookQuery.value === 'pick'" data-testid="artifact-use-look" @click="lookQuery.value = lookQuery.value === 'pick' ? '' : 'pick'">Use a look</Button>
        <Button v-if="opened.value.kind !== 'document'" size="sm" variant="ghost" icon="eye" :loading="pictureBusy" data-testid="artifact-render" @click="render">Exact look</Button>
        <Button
          v-for="choice in downloadsOf(opened.value.kind, opened.value.template !== undefined)" :key="choice.id" size="sm" variant="ghost" icon="download"
          :loading="downloading === choice.id" :data-testid="`artifact-download-${choice.id}`" @click="download(choice)"
        >
          {{ choice.label }}
        </Button>
      </div>
      <p v-if="saveProblem !== ''" class="failed" role="alert">{{ saveProblem }}</p>
      <TemplateEditor v-if="editing" :key="`${opened.id}:${String(version)}`" :opened="opened" :version="version" :library="library" :host="view.host" @saved="templateSaved" @cancel="templateQuery.value = ''" />
      <UseLook v-if="takesLook && lookQuery.value === 'pick'" :key="opened.id" :opened="opened" :version="version" :library="library" :host="view.host" :draw="drawTemplate" @changed="lookChanged" @close="lookQuery.value = ''" />
      <div v-if="check" class="check" :class="{ bad: check.errors > 0 }" data-testid="artifact-page-check">
        {{ checkLine(check) }}
        <ul v-if="check.problems.length > 0">
          <li v-for="(item, index) in check.problems" :key="index"><span v-if="item.line !== undefined">Line {{ item.line }}: </span>{{ item.message }}</li>
        </ul>
      </div>
      <div v-if="versions" class="versions" data-testid="artifact-version-list">
        <ul>
          <li v-for="row in versions" :key="row.version">
            <span class="num">{{ row.version }}</span>
            <span class="when">{{ when(row.at) }}</span>
            <span class="change">{{ row.change }}</span>
            <Button v-if="row.version !== version" size="sm" variant="ghost" @click="showDiff(row.version)">Changes since</Button>
            <Button v-if="row.version !== version" size="sm" variant="ghost" icon="undo" @click="restore(row.version)">Restore</Button>
          </li>
        </ul>
        <pre v-if="diffText !== ''" class="diff" :aria-label="`Changes since version ${String(diffOf)}`">{{ diffText }}</pre>
      </div>
      <section v-if="opened.value.kind === 'sheet'" class="grid-view" aria-label="Sheet">
        <ArtifactPreview :id="opened.id" kind="sheet" :source="opened.value.source" :widget="widget" :looks="looks" :set-cell="readOnly ? undefined : setCell" />
      </section>
      <template v-else>
        <div class="tabs" role="tablist" aria-label="Show">
          <Button
            v-for="choice in tabs" :key="choice.value" size="sm" :icon="choice.icon" :variant="tab === choice.value ? 'secondary' : 'ghost'" role="tab"
            :aria-selected="tab === choice.value ? 'true' : 'false'" :data-testid="`artifact-tab-${choice.value}`" @click="tabQuery.value = choice.value === 'view' ? '' : choice.value"
          >
            {{ choice.label }}
          </Button>
        </div>
        <div class="panes">
          <label v-show="tab === 'source'" class="editor">
            <span class="label">Source ({{ SOURCE_NAMES[opened.value.kind] }})</span>
            <textarea v-model="draft" spellcheck="false" :readonly="readOnly" data-testid="artifact-source" @keydown.ctrl.s.prevent="save" @keydown.meta.s.prevent="save" />
          </label>
          <section v-if="tab === 'view'" class="live" aria-label="View" data-testid="artifact-view">
            <span v-if="opened.value.template?.slots !== undefined" class="label sample">Shown with sample values</span>
            <div class="sheet">
              <ArtifactPreview :id="opened.id" :kind="opened.value.kind" :source="drawn" :widget="widget" />
            </div>
          </section>
          <section v-else-if="tab === 'pages'" class="live" aria-label="Pages" data-testid="artifact-pages">
            <span v-if="opened.value.template?.slots !== undefined" class="label sample">Shown with sample values</span>
            <DocumentPages :key="opened.id" class="paper" :title="opened.value.title" :version="version" :changed="changed" :draw="drawPage" />
          </section>
        </div>
      </template>
      <section v-if="picture !== undefined" class="exact" aria-label="Exact look" data-testid="artifact-exact">
        <div class="pager">
          <Button size="sm" variant="ghost" icon="chevron-left" :disabled="pageShown <= 1" @click="turn(-1)">Earlier</Button>
          <span>{{ opened.value.kind === 'deck' ? 'Slide' : 'Page' }} {{ pageShown }} of {{ pages }}</span>
          <Button size="sm" variant="ghost" icon="chevron-right" :disabled="pageShown >= pages" @click="turn(1)">Later</Button>
        </div>
        <!-- the rendered page is a picture like any other: opened large with its actions (Add to chat, Mark up, …) -->
        <Image
          v-if="picture !== undefined" :src="picture" :uri="picture" where="artifact" size="full" mime="image/png"
          :name="`${opened.value.title} ${opened.value.kind === 'deck' ? 'slide' : 'page'} ${pageShown}.png`" :alt="`${opened.value.title}, ${opened.value.kind === 'deck' ? 'slide' : 'page'} ${pageShown}`"
        />
      </section>
    </template>
  </Frame>
</template>

<style scoped>
.bar { display: flex; flex-wrap: wrap; gap: var(--space-3); align-items: center; margin-bottom: var(--space-4); }
.bar > :first-child { flex: 1 1 18rem; max-width: 520px; }
.kinds { display: flex; gap: var(--space-1); }
.zone { position: relative; min-height: 50vh; border-radius: var(--radius-lg); }
.zone.dragging { outline: 2px dashed var(--accent); outline-offset: 6px; }
.hint {
  position: absolute; top: 0; left: 50%; z-index: 2; display: flex; align-items: center; gap: var(--space-2); margin: 0; padding: var(--space-2) var(--space-4);
  border-radius: var(--radius-lg); background: var(--accent); color: var(--on-accent, #fff); font-size: var(--text-sm); transform: translate(-50%, -90%); pointer-events: none;
}
.upload { margin-left: auto; }
.list { display: grid; margin: 0; padding: 0; border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); list-style: none; overflow: hidden; }
.list.dim { opacity: 0.6; }
.list > li + li { border-top: 1px solid var(--border); }
.row {
  display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: start; gap: var(--space-3); width: 100%;
  padding: var(--space-3) var(--space-4); border: 0; background: none; color: inherit; font: inherit; text-align: left; cursor: pointer;
}
.row:hover, .row:focus-visible { background: var(--surface-2); }
.lead { margin-top: 2px; color: var(--text-faint); }
.main { display: grid; gap: var(--space-1); min-width: 0; }
.name { font-weight: var(--weight-medium); overflow-wrap: anywhere; }
/* the about under the title, two lines at most */
.about { display: -webkit-box; overflow: hidden; color: var(--text-dim); font-size: var(--text-sm); line-height: 1.45; -webkit-box-orient: vertical; -webkit-line-clamp: 2; line-clamp: 2; overflow-wrap: anywhere; }
.meta { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); color: var(--text-faint); font-size: var(--text-xs); }
.errors { color: var(--danger); }
.toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); margin-bottom: var(--space-3); }
.spacer { flex: 1; }
.version { color: var(--text-faint); font-size: var(--text-sm); }
.failed { margin: 0 0 var(--space-2); color: var(--danger); }
.check { margin-bottom: var(--space-3); color: var(--text-dim); font-size: var(--text-sm); }
.check.bad { color: var(--danger); }
.check ul { margin: var(--space-1) 0 0; padding-left: var(--space-4); }
.versions { margin-bottom: var(--space-3); padding: var(--space-3); border: 1px solid var(--border); border-radius: var(--radius-md); }
.versions ul { display: grid; gap: var(--space-1); margin: 0; padding: 0; list-style: none; }
.versions li { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); font-size: var(--text-sm); }
.versions .num { min-width: 2.5ch; font-weight: var(--weight-medium); }
.versions .change { color: var(--text-faint); }
.diff { max-height: 18rem; overflow: auto; margin: var(--space-2) 0 0; padding: var(--space-2); background: var(--surface-2); border-radius: var(--radius-sm); font: var(--text-xs) / 1.5 var(--font-mono, monospace); white-space: pre; }
.tabs { display: flex; gap: var(--space-1); margin-bottom: var(--space-2); }
.panes { display: grid; min-height: 60vh; }
.editor { display: grid; grid-template-rows: auto minmax(0, 1fr); gap: var(--space-1); min-width: 0; }
.live { display: grid; min-width: 0; }
.sample { padding-bottom: var(--space-1); }
.label { color: var(--text-faint); font-size: var(--text-xs); }
textarea {
  width: 100%; min-height: 60vh; resize: vertical; padding: var(--space-3); border: 1px solid var(--border); border-radius: var(--radius-md);
  background: var(--surface); color: var(--text); font: var(--text-sm) / 1.55 var(--font-mono, ui-monospace, monospace); tab-size: 2;
}
textarea:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.sheet { min-height: 60vh; max-height: 80vh; overflow: auto; padding: var(--space-4); border: 1px solid var(--border); border-radius: var(--radius-md); background: var(--surface); }
.paper { padding: var(--space-4); border: 1px solid var(--border); border-radius: var(--radius-md); background: var(--surface-2); }
.grid-view { min-width: 0; }
.exact { display: grid; gap: var(--space-2); margin-top: var(--space-4); }
.pager { display: flex; align-items: center; gap: var(--space-2); font-size: var(--text-sm); }
@media (max-width: 760px) {
  textarea, .sheet { min-height: 50vh; }
  .row { padding: var(--space-3); }
  .sheet { padding: var(--space-3); }
  .paper { padding: var(--space-2); }
}
</style>
