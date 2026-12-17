<script setup lang="ts">
/**
 * The grep card: what was searched for (and in which files), how many lines matched in how many files, then the
 * matches grouped by file: each path once (relative to the folder they are all under) with its count, folding open
 * and shut, and each matching line with its number and the matched text marked. The lines are coloured by the
 * file's language with the app's highlighter (`CODE_HIGHLIGHTER`), plain where there is none. Long results draw the
 * first lines and files until asked for more; a search that stopped at its limit, and sensitive files left out, say
 * so. Narrow cards (a phone, the Dense sheet) draw tighter.
 */
import { CODE_HIGHLIGHTER, type CodeToken, type FnViewOf } from '@fnloom/sdk';
import { computed, inject, ref, shallowRef, watch } from 'vue';
import type { fs } from '../shared/index.ts';
import { counted, grepSummary, groupMatches, markTokens, openAtFirst, type GrepFile, type GrepLine, type MarkedPiece } from './grep.ts';

const view = defineProps<FnViewOf<typeof fs, 'grep'>>();

/** Lines a file shows before "more". */
const FIRST_LINES = 8;
/** Files shown before "more files". */
const FIRST_FILES = 12;

const groups = computed(() => groupMatches(view.result?.matches ?? [], { pattern: view.args.pattern, limit: view.args.limit, hidden: view.result?.hidden }));
const running = computed(() => view.status === 'running' || view.status === 'queued');
const summary = computed(() => {
  if (running.value) { return 'Searching…'; }
  if (view.error !== undefined) { return 'Search failed'; }
  return view.result === undefined ? '' : grepSummary(groups.value);
});
const live = computed(() => (running.value ? view.progress?.message ?? '' : ''));

/** The files open now, by path; the first few (or all, when few) open when the result arrives. */
const open = ref(new Set<string>());
watch(() => groups.value.files, (files) => { open.value = openAtFirst(files); }, { immediate: true });
function toggle(path: string): void {
  const next = new Set(open.value);
  if (next.has(path)) { next.delete(path); } else { next.add(path); }
  open.value = next;
}
const allOpen = computed(() => groups.value.files.every((file) => open.value.has(file.path)));
function toggleAll(): void {
  open.value = allOpen.value ? new Set() : new Set(groups.value.files.map((file) => file.path));
}

/** Files that show all their lines, and whether every file shows. */
const allLines = ref(new Set<string>());
const allFiles = ref(false);
const shownFiles = computed(() => (allFiles.value ? groups.value.files : groups.value.files.slice(0, FIRST_FILES)));
const moreFiles = computed(() => groups.value.files.length - shownFiles.value.length);
const linesOf = (file: GrepFile): readonly GrepLine[] => (allLines.value.has(file.path) ? file.lines : file.lines.slice(0, FIRST_LINES));
function showAllLines(path: string): void { allLines.value = new Set([...allLines.value, path]); }

// colours: the app's highlighter, plain until a file's grammar has loaded
const highlighter = inject(CODE_HIGHLIGHTER, undefined);
const loaded = shallowRef(0);
watch(() => [...new Set(shownFiles.value.map((file) => file.language))], (languages) => {
  if (highlighter === undefined) { return; }
  for (const language of languages) {
    if (language !== 'text') { void highlighter.prepare(language).then((better) => { if (better) { loaded.value++; } }, () => undefined); }
  }
}, { immediate: true });
function pieces(file: GrepFile, line: GrepLine): MarkedPiece[] {
  // read so the lines are made again once a grammar arrives
  const tokens: readonly CodeToken[] = loaded.value >= 0 && highlighter !== undefined && file.language !== 'text' ? highlighter.tokens(line.text, file.language) : [{ kind: 'plain', text: line.text }];
  return markTokens(tokens, line.hits);
}
</script>

<template>
  <article class="grep" :aria-busy="running" data-testid="grep-card">
    <header class="head">
      <svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="4.5" /><path d="M10.5 10.5 14 14" /></svg>
      <code class="pattern" :title="view.args.pattern">{{ view.args.pattern }}</code>
      <span v-if="summary" class="chip" :class="{ busy: running, bad: view.error !== undefined }" role="status" data-testid="grep-summary">{{ summary }}</span>
    </header>
    <p v-if="view.args.glob || groups.base" class="where">
      <span v-if="view.args.glob" class="glob" :title="`Files named like ${view.args.glob}`">{{ view.args.glob }}</span>
      <span v-if="groups.base" class="base" :title="groups.base">in {{ groups.base }}</span>
    </p>
    <p v-if="live" class="live" aria-live="polite">{{ live }}</p>
    <p v-if="view.error" class="problem">{{ view.error.message }}</p>

    <div v-if="groups.files.length > 0" class="files">
      <section v-for="file in shownFiles" :key="file.path" class="file" :class="{ open: open.has(file.path) }" data-testid="grep-file">
        <button type="button" class="file-head" :aria-expanded="open.has(file.path) ? 'true' : 'false'" :title="file.path" @click="toggle(file.path)">
          <svg class="chevron" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4l4 4-4 4" /></svg>
          <span class="path"><span v-if="file.folder" class="folder">{{ file.folder }}/</span><span class="name">{{ file.name }}</span></span>
          <span class="count" :aria-label="counted(file.lines.length, 'match', 'matches')">{{ file.lines.length }}</span>
        </button>
        <div v-if="open.has(file.path)" class="lines" role="table" :aria-label="`Matches in ${file.name}`">
          <div v-for="line in linesOf(file)" :key="line.line" class="row" role="row" data-testid="grep-line">
            <span class="num" role="cell" :aria-label="`Line ${line.line}`">{{ line.line }}</span>
            <code class="text" role="cell"><span v-for="(piece, i) in pieces(file, line)" :key="i" :class="[`tok-${piece.kind}`, { hit: piece.hit }]">{{ piece.text }}</span></code>
          </div>
          <button v-if="file.lines.length > linesOf(file).length" type="button" class="more" @click="showAllLines(file.path)">
            Show {{ counted(file.lines.length - linesOf(file).length, 'more line', 'more lines') }}
          </button>
        </div>
      </section>
    </div>

    <footer v-if="moreFiles > 0 || groups.files.length > 1 || groups.stoppedAt !== undefined || groups.hidden > 0" class="foot">
      <button v-if="moreFiles > 0" type="button" class="action" @click="allFiles = true">Show {{ counted(moreFiles, 'more file', 'more files') }}</button>
      <button v-if="groups.files.length > 1" type="button" class="action" @click="toggleAll">{{ allOpen ? 'Fold all' : 'Open all' }}</button>
      <span v-if="groups.stoppedAt !== undefined" class="note" data-testid="grep-stopped">Stopped at {{ groups.stoppedAt }} matches; there may be more</span>
      <span v-if="groups.hidden > 0" class="note" data-testid="grep-hidden">{{ counted(groups.hidden, 'line', 'lines') }} in sensitive files left out</span>
    </footer>
  </article>
</template>

<style scoped>
.grep {
  container-type: inline-size;
  display: grid; gap: var(--space-2); min-width: 0; padding: var(--space-3);
  border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface);
}
.head { display: flex; align-items: center; gap: var(--space-2); min-width: 0; }
.icon { flex: none; width: 14px; height: 14px; fill: none; stroke: var(--accent); stroke-width: 1.7; stroke-linecap: round; }
.pattern { flex: 1 1 auto; min-width: 0; font: var(--text-sm)/1.4 var(--mono); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.chip {
  flex: none; padding: 2px var(--space-2); border-radius: var(--radius-full); background: var(--surface-2); color: var(--text-dim);
  font-size: var(--text-xs); line-height: 18px; white-space: nowrap;
}
.chip.busy { color: var(--accent); background: var(--accent-soft); }
.chip.bad { color: var(--danger); background: var(--danger-soft); }
.where { display: flex; align-items: center; gap: var(--space-2); min-width: 0; margin: 0; color: var(--text-dim); font: var(--text-xs)/1.4 var(--mono); }
.glob { flex: none; max-width: 50%; padding: 0 6px; border-radius: var(--radius-sm); background: var(--surface-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* a long folder keeps its end, the part that tells folders apart */
.base { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; direction: rtl; text-align: left; }
.live { margin: 0; color: var(--text-dim); font: var(--text-xs)/1.4 var(--mono); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.problem { margin: 0; color: var(--danger); font-size: var(--text-sm); }

.files { display: grid; gap: var(--space-1); min-width: 0; }
.file { min-width: 0; border: 1px solid var(--border); border-radius: var(--radius-sm); overflow: hidden; }
.file-head {
  display: flex; align-items: center; gap: var(--space-2); width: 100%; min-height: 32px; padding: 2px var(--space-2);
  border: 0; background: var(--surface-2); color: var(--text); text-align: left; cursor: pointer;
}
.file-head:hover { background: color-mix(in oklab, var(--surface-2) 80%, var(--text) 4%); }
.file-head:focus-visible { outline: none; box-shadow: inset var(--ring); }
.chevron { flex: none; width: 12px; height: 12px; fill: none; stroke: var(--text-dim); stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; transition: transform var(--fast) var(--ease); }
.file.open .chevron { transform: rotate(90deg); }
.path { flex: 1; min-width: 0; font: var(--text-xs)/1.4 var(--mono); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.folder { color: var(--text-dim); }
.name { font-weight: var(--weight-medium); }
.count {
  flex: none; min-width: 20px; padding: 0 6px; border-radius: var(--radius-full); background: var(--surface); color: var(--text-dim);
  font-size: var(--text-xs); line-height: 18px; text-align: center; font-variant-numeric: tabular-nums;
}
.lines { display: grid; grid-template-columns: auto minmax(0, 1fr); min-width: 0; padding: 2px 0; background: var(--code-bg, var(--surface)); font: var(--text-xs)/1.6 var(--mono); }
.row { display: contents; }
.num { padding: 0 var(--space-2) 0 var(--space-3); color: var(--text-faint); text-align: right; font-variant-numeric: tabular-nums; user-select: none; }
.text { min-width: 0; padding: 0 var(--space-3) 0 var(--space-1); font: inherit; white-space: pre-wrap; overflow-wrap: anywhere; tab-size: 2; }
.hit { border-radius: 2px; background: var(--warn-soft); box-shadow: 0 0 0 1px color-mix(in oklab, var(--warn) 45%, transparent); color: var(--text); font-weight: var(--weight-strong); }
.tok-comment { color: var(--text-faint); font-style: italic; }
.tok-string { color: light-dark(oklch(0.5 0.13 150), oklch(0.78 0.12 150)); }
.tok-number, .tok-literal { color: light-dark(oklch(0.55 0.15 50), oklch(0.8 0.12 60)); }
.tok-keyword { color: var(--accent); }
.more {
  grid-column: 1 / -1; justify-self: start; margin: 2px var(--space-3) 4px; padding: 0; border: 0; background: transparent;
  color: var(--accent); font: var(--text-xs) var(--font); cursor: pointer;
}
.more:hover { text-decoration: underline; }
.more:focus-visible, .action:focus-visible { outline: none; box-shadow: var(--ring); border-radius: var(--radius-sm); }

.foot { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-1) var(--space-3); }
.action { padding: 2px 0; border: 0; background: transparent; color: var(--accent); font-size: var(--text-xs); cursor: pointer; }
.action:hover { text-decoration: underline; }
.note { color: var(--text-dim); font-size: var(--text-xs); }

/* narrow (a phone, the Dense sheet): tighter, so more matches fit */
@container (max-width: 420px) {
  .file-head { min-height: 30px; }
  .num { padding: 0 6px 0 var(--space-2); }
  .text { padding-right: var(--space-2); }
}
</style>
