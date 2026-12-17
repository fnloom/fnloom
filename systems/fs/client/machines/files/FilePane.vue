<script setup lang="ts">
/**
 * One open file: the folders it is in (each a link back), its name, size and git state, a download, and its tabs: Preview (drawn by its kind), Source (for a
 * kind whose preview isn't its text), Changes (its diff against the last commit) or Compare (a changed picture's
 * before and after), and History. Comments sit with what they are on: under their lines in code, as pins on a picture,
 * and those on the whole file below it, with a box to add one.
 */
import { computed, ref, watch } from 'vue';
import type { Comment, FileDiff, Strokes } from '../../../shared/files-page.ts';
import type { PhotoData } from './api.ts';
import CodeView from './CodeView.vue';
import CommentComposer from './CommentComposer.vue';
import CommentThread from './CommentThread.vue';
import ComparePane from './ComparePane.vue';
import FileHistory from './FileHistory.vue';
import ImageView from './ImageView.vue';
import PatchView from './PatchView.vue';
import { commentsByLine, crumbsOf, formatSize, MARK_WORDS, placeOf, TAB_LABELS, tabsFor, viewerFor, type FileTab } from './logic.ts';
import { useFiles } from './state.ts';
import CsvView from './viewers/CsvView.vue';
import HexView from './viewers/HexView.vue';
import HtmlView from './viewers/HtmlView.vue';
import JsonView from './viewers/JsonView.vue';

const { api, ui, host, state } = useFiles();
const file = computed(() => state.file.value.value);
const tabs = computed(() => (file.value === undefined ? [] : tabsFor(file.value)));
/** The tab shown: the one asked for, else Source when lines were asked for and the preview isn't the text, else Preview. */
const tab = computed<FileTab>(() => (state.pane.value !== '' && tabs.value.includes(state.pane.value) ? state.pane.value
  : state.lines.value !== undefined && tabs.value.includes('source') ? 'source' : 'preview'));
/** The folders the file is in, for its trail. */
const crumbs = computed(() => crumbsOf(file.value?.path.slice(0, Math.max(0, file.value.path.lastIndexOf('/'))) ?? ''));
const viewer = computed(() => (file.value === undefined ? undefined : viewerFor(file.value.kind)));

/** The bytes' URL, for a kind drawn from them (a picture, a recording, a pdf). */
const url = ref<string | undefined>(undefined);
const urlProblem = ref('');
/** What a new comment is on: lines or selected text, or the whole file (declared before the watch, which clears it). */
const draft = ref<{ line?: number; endLine?: number; quote?: string; selected?: boolean } | undefined>(undefined);
/** The working-tree diff, for change bars and the Changes tab. */
const diff = ref<FileDiff | undefined>(undefined);
watch(file, async (now, before) => {
  if (now?.path !== before?.path) { url.value = undefined; diff.value = undefined; draft.value = undefined; }
  if (now === undefined) { return; }
  if (now.kind === 'svg' && now.text !== undefined) { url.value = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(now.text)}`; }
  else if (['image', 'audio', 'video', 'pdf'].includes(now.kind)) {
    urlProblem.value = '';
    url.value = await api.download(now.uri).then((got) => got.url, (error: unknown) => { urlProblem.value = error instanceof Error ? error.message : String(error); return undefined; });
  }
  if (now.git !== undefined && now.repo && now.text !== undefined) { diff.value = await api.diff(now.path).catch(() => undefined); }
}, { immediate: true });

const comments = computed(() => state.comments.value.value ?? []);
const grouped = computed(() => commentsByLine(comments.value));
const marked = computed(() => new Set(grouped.value.byLine.keys()));
/** Comments on pictures, numbered as their pins are. */
const areaNumbers = computed(() => new Map(comments.value.filter((c) => c.strokes !== undefined).map((c, i) => [c.id, i + 1])));

const busy = ref(false);
const draftTitle = computed(() => (draft.value?.line === undefined ? 'Comment on this file' : `Comment on ${placeOf({ line: draft.value.line, endLine: draft.value.endLine, selected: draft.value.selected }).toLowerCase()}`));

async function post(input: { body: string; photos: PhotoData[]; strokes?: Strokes; area?: { x: number; y: number; w: number; h: number }; markup?: string | undefined }): Promise<void> {
  const open = file.value;
  if (open === undefined) { return; }
  busy.value = true;
  try {
    const made = await api.addComment({
      path: open.path, body: input.body, line: draft.value?.line, endLine: draft.value?.endLine, quote: draft.value?.quote, selected: draft.value?.selected,
      strokes: input.strokes, area: input.area, markup: input.markup,
    });
    for (const photo of input.photos) { await api.addPhoto(made.id, photo); }
    draft.value = undefined;
    if (input.strokes !== undefined) { markups.value++; }
    await state.loadComments();
    host.notify.ok('Comment added');
  } catch (error) {
    host.notify.error('Couldn\'t add the comment', error instanceof Error ? error.message : String(error));
  } finally {
    busy.value = false;
  }
}
/** Markups saved, so the picture stops drawing once one is. */
const markups = ref(0);
function changed(comment: Comment): void { state.updateComment(comment); }
function removed(id: string): void { state.removeComment(id); }
function showThread(id: string): void {
  document.querySelector(`[data-comment="${id}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
}

async function download(): Promise<void> {
  const open = file.value;
  if (open === undefined) { return; }
  try {
    const got = await api.download(open.uri);
    const link = document.createElement('a');
    link.href = got.url;
    link.download = open.name;
    link.click();
  } catch (error) {
    host.notify.error('Couldn\'t download it', error instanceof Error ? error.message : String(error));
  }
}
</script>

<template>
  <section class="file" aria-label="File">
    <component :is="ui.LoadState" :loading="state.file.loading.value && !file" :problem="state.file.problem.value" :ready="file !== undefined" :empty="false" @retry="state.loadFile()">
      <template v-if="file">
        <nav class="crumbs" aria-label="Where">
          <button type="button" class="crumb" @click="state.goFolder('')">Roots</button>
          <template v-for="crumb in crumbs" :key="crumb.path">
            <span class="sep" aria-hidden="true">/</span>
            <button type="button" class="crumb" @click="state.goFolder(crumb.path)">{{ crumb.name }}</button>
          </template>
        </nav>
        <header class="head">
          <h2 class="name">{{ file.name }}</h2>
          <span v-if="file.git" class="mark" :class="file.git">{{ MARK_WORDS[file.git].word }}</span>
          <span class="meta">{{ formatSize(file.size) }}</span>
          <span class="grow" />
          <component :is="ui.Button" variant="ghost" size="sm" icon="download" @click="download">Download</component>
        </header>
        <div v-if="tabs.length > 1" class="tabs" role="tablist" aria-label="Views of this file">
          <button v-for="t in tabs" :key="t" type="button" role="tab" class="tab" :aria-selected="tab === t" @click="state.setPane(t)">{{ TAB_LABELS[t] }}</button>
        </div>
        <p v-if="file.truncated" class="note">This file is long; only its start is shown.</p>

        <div class="view">
          <template v-if="tab === 'preview'">
            <CodeView v-if="viewer === 'code'" :text="file.text ?? ''" :language="file.language" :diff="diff?.diff" :marked="marked" :goto="state.lines.value" commentable @comment="draft = $event">
              <template #after="{ line }">
                <div v-if="grouped.byLine.has(line) || draft?.endLine === line" class="thread-row">
                  <CommentThread v-for="c in grouped.byLine.get(line) ?? []" :key="c.id" :comment="c" :uri="file.uri" @changed="changed" @removed="removed" />
                  <CommentComposer v-if="draft?.endLine === line" :title="draftTitle" :quote="draft.quote" :busy="busy" @submit="post" @cancel="draft = undefined" />
                </div>
              </template>
            </CodeView>
            <article v-else-if="viewer === 'markdown'" class="doc"><component :is="ui.Markdown" :source="file.text ?? ''" /></article>
            <ImageView
              v-else-if="viewer === 'image' && url" :src="url" :uri="file.uri" :saved="markups" :alt="file.name" :comments="comments" commentable :busy="busy"
              @markup="(m) => { draft = undefined; void post(m); }" @pin="showThread"
            />
            <audio v-else-if="file.kind === 'audio' && url" class="media" controls preload="metadata" :src="url" />
            <video v-else-if="file.kind === 'video' && url" class="media" controls preload="metadata" playsinline :src="url" />
            <iframe v-else-if="viewer === 'pdf' && url" class="pdf" :src="url" :title="file.name" />
            <CsvView v-else-if="viewer === 'csv'" :text="file.text ?? ''" />
            <JsonView v-else-if="viewer === 'json'" :text="file.text ?? ''" />
            <HtmlView v-else-if="viewer === 'html'" :text="file.text ?? ''" :title="file.name" />
            <HexView v-else-if="viewer === 'hex'" :head="file.head ?? ''" :size="file.size" />
            <p v-else-if="urlProblem" class="bad">{{ urlProblem }}</p>
            <component :is="ui.Skeleton" v-else shape="block" :size="200" />
          </template>
          <CodeView v-else-if="tab === 'source'" :text="file.text ?? ''" :language="file.language" :diff="diff?.diff" :marked="marked" :goto="state.lines.value" commentable @comment="draft = $event">
            <template #after="{ line }">
              <div v-if="grouped.byLine.has(line) || draft?.endLine === line" class="thread-row">
                <CommentThread v-for="c in grouped.byLine.get(line) ?? []" :key="c.id" :comment="c" :uri="file.uri" @changed="changed" @removed="removed" />
                <CommentComposer v-if="draft?.endLine === line" :title="draftTitle" :quote="draft.quote" :busy="busy" @submit="post" @cancel="draft = undefined" />
              </div>
            </template>
          </CodeView>
          <template v-else-if="tab === 'changes'">
            <PatchView v-if="diff" :diff="diff.diff" :binary="diff.binary" :truncated="diff.truncated" :label="`Changes to ${file.path}`" />
            <component :is="ui.Skeleton" v-else shape="lines" :lines="6" />
          </template>
          <ComparePane v-else-if="tab === 'compare'" :path="file.path" :current="url" />
          <FileHistory v-else-if="tab === 'history'" :path="file.path" :picture="file.kind === 'image' || file.kind === 'svg'" />
        </div>

        <section class="comments" aria-label="Comments on this file">
          <header class="comments-head">
            <h3>Comments <span class="dim">{{ comments.filter((c) => c.status === 'open').length }} open</span></h3>
            <component :is="ui.Button" v-if="draft === undefined" variant="secondary" size="sm" icon="plus" @click="draft = {}">Comment on this file</component>
          </header>
          <CommentComposer v-if="draft !== undefined && draft.line === undefined" :title="draftTitle" :busy="busy" @submit="post" @cancel="draft = undefined" />
          <CommentThread v-for="c in grouped.whole" :key="c.id" :comment="c" :uri="file.uri" :number="areaNumbers.get(c.id)" @changed="changed" @removed="removed" />
          <p v-if="comments.length === 0 && draft === undefined" class="dim">No comments yet. Choose a line number, select text{{ viewer === 'image' ? ', mark an area of the picture' : '' }} or comment on the whole file.</p>
          <p v-if="state.comments.problem.value" class="bad">{{ state.comments.problem.value }}</p>
        </section>
      </template>
    </component>
  </section>
</template>

<style scoped>
.file { display: grid; gap: var(--space-3); min-width: 0; }
.crumbs { display: flex; flex-wrap: wrap; align-items: center; gap: 2px; min-width: 0; margin-bottom: calc(-1 * var(--space-2)); font-size: var(--text-sm); }
.crumb { padding: 2px 6px; border: 0; border-radius: var(--radius-sm, 6px); background: transparent; color: var(--accent); font: inherit; cursor: pointer; overflow-wrap: anywhere; }
.crumb:hover { background: var(--surface-2); }
.sep { color: var(--text-dim); }
.head { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); min-width: 0; }
.name { margin: 0; min-width: 0; font-size: var(--text-lg, 1.1rem); overflow-wrap: anywhere; }
.meta { color: var(--text-dim); font-size: var(--text-xs); }
.grow { flex: 1; }
.mark { padding: 0 8px; border-radius: var(--radius-full); background: var(--surface-2); font-size: var(--text-xs); }
.mark.new, .mark.added { color: var(--ok); }
.mark.modified, .mark.renamed { color: var(--warn); }
.mark.deleted, .mark.conflict { color: var(--danger); }
.tabs { display: flex; gap: 2px; overflow-x: auto; border-bottom: 1px solid var(--border); }
.tab { padding: 6px 12px; border: 0; border-bottom: 2px solid transparent; background: transparent; color: var(--text-dim); font: inherit; font-size: var(--text-sm); white-space: nowrap; cursor: pointer; }
.tab[aria-selected='true'] { border-bottom-color: var(--accent); color: var(--text); font-weight: 600; }
.view { min-width: 0; }
.thread-row { display: grid; gap: var(--space-2); padding: var(--space-2) var(--space-3); background: var(--surface-2); font-family: var(--font, inherit); white-space: normal; }
.doc { min-width: 0; padding: var(--space-3) var(--space-4); border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface); }
.media { display: block; width: 100%; max-height: 70vh; border-radius: var(--radius); background: #000; }
audio.media { background: transparent; }
.pdf { display: block; width: 100%; height: 75vh; border: 1px solid var(--border); border-radius: var(--radius); }
.comments { display: grid; gap: var(--space-2); min-width: 0; }
.comments-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2); }
.comments-head h3 { margin: 0; font-size: var(--text-sm); }
.dim { color: var(--text-dim); font-size: var(--text-sm); font-weight: 400; }
.note { margin: 0; color: var(--text-dim); font-size: var(--text-xs); }
.bad { margin: 0; color: var(--danger); font-size: var(--text-sm); }
</style>
