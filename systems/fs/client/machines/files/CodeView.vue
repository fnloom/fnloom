<script setup lang="ts">
/**
 * Code (or any text) with line numbers, highlighted by the app's Shiki (`CODE_HIGHLIGHTER`, plain until a grammar
 * loads), change bars from the file's diff against the last commit, and choosing what to comment on: click a line
 * number for one line, shift-click another for a range, or select text. What goes under a line (its comment threads,
 * the comment box) comes from the `after` slot. Long files draw their first lines until asked for all. Lines asked
 * for (`goto`: "Open in files" from a chat card) are marked and scrolled into view.
 */
import { CODE_HIGHLIGHTER, type CodeToken } from '@fnloom/sdk';
import { computed, inject, nextTick, ref, shallowRef, useTemplateRef, watch } from 'vue';
import { lineMarks, rangeOf } from './logic.ts';
import type { LineRange } from './state.ts';

const props = defineProps<{
  text: string;
  language?: string | undefined;
  /** The file's working-tree diff, for change bars. */
  diff?: string | undefined;
  /** Lines with something under them (threads), so they are drawn even past the first lines. */
  marked?: ReadonlySet<number>;
  /** Whether lines and text can be chosen to comment on. */
  commentable?: boolean;
  /** Lines to mark and scroll into view. */
  goto?: LineRange | undefined;
}>();
const emit = defineEmits<{ comment: [{ line: number; endLine: number; quote: string; selected: boolean }] }>();
defineSlots<{ after(props: { line: number }): unknown }>();

/** Lines drawn before "Show all lines". */
const FIRST_LINES = 3000;
const highlighter = inject(CODE_HIGHLIGHTER, undefined);
const loaded = shallowRef(0);
watch(() => props.language, (language) => {
  if (highlighter === undefined || language === undefined) { return; }
  void highlighter.prepare(language).then((better) => { if (better) { loaded.value++; } }, () => undefined);
}, { immediate: true });

/** The tokens of each line. */
const lines = computed<CodeToken[][]>(() => {
  // read so the lines are made again once a grammar arrives
  if (loaded.value < 0) { return []; }
  const tokens = highlighter !== undefined && props.language !== undefined ? highlighter.tokens(props.text, props.language) : [{ kind: 'plain' as const, text: props.text }];
  const out: CodeToken[][] = [[]];
  for (const token of tokens) {
    token.text.split('\n').forEach((part, i) => {
      if (i > 0) { out.push([]); }
      if (part !== '') { out.at(-1)?.push({ kind: token.kind, text: part.replace(/\r$/, '') }); }
    });
  }
  if (out.length > 1 && out.at(-1)?.length === 0 && props.text.endsWith('\n')) { out.pop(); }
  return out;
});
const all = ref(false);
const shown = computed(() => (all.value ? lines.value.length : Math.min(lines.value.length, FIRST_LINES)));

const root = useTemplateRef<HTMLElement>('root');
/** The lines asked for: drawn even past the first lines, marked, and the first of them scrolled to the middle. */
watch(() => props.goto, async (goto) => {
  if (goto === undefined) { return; }
  if (goto.end > FIRST_LINES) { all.value = true; }
  await nextTick();
  const first = Math.min(goto.start, lines.value.length);
  root.value?.querySelector(`[data-line="${String(first)}"]`)?.scrollIntoView({ block: 'center' });
}, { immediate: true, flush: 'post' });
const asked = (line: number) => props.goto !== undefined && line >= props.goto.start && line <= props.goto.end;
const bars = computed(() => (props.diff === undefined || props.diff === '' ? undefined : lineMarks(props.diff)));

/** The chosen lines: where the choice started and where it ends now. */
const anchor = ref<number | undefined>(undefined);
const focus = ref<number | undefined>(undefined);
const range = computed(() => (anchor.value === undefined ? undefined : rangeOf(anchor.value, focus.value ?? anchor.value)));
/** Text selected inside the code, with the line it starts on. */
const selection = ref<{ line: number; text: string } | undefined>(undefined);

function pick(line: number, event: MouseEvent): void {
  if (!props.commentable) { return; }
  selection.value = undefined;
  if (event.shiftKey && anchor.value !== undefined) { focus.value = line; return; }
  if (anchor.value === line && focus.value === line) { anchor.value = undefined; focus.value = undefined; return; }
  anchor.value = line;
  focus.value = line;
}
const chosen = (line: number) => range.value !== undefined && line >= range.value.line && line <= range.value.endLine;

/** The line a node is on. */
function lineOf(node: Node | null): number | undefined {
  const element = node instanceof Element ? node : node?.parentElement;
  const row = element?.closest('[data-line]');
  const value = row?.getAttribute('data-line');
  return value === undefined || value === null ? undefined : Number(value);
}

function selected(): void {
  if (!props.commentable) { return; }
  const sel = window.getSelection();
  const text = sel?.toString() ?? '';
  if (sel === null || text.trim() === '') { selection.value = undefined; return; }
  const start = lineOf(sel.anchorNode);
  const end = lineOf(sel.focusNode);
  if (start === undefined || end === undefined) { selection.value = undefined; return; }
  anchor.value = undefined;
  focus.value = undefined;
  selection.value = { line: Math.min(start, end), text };
  endOfSelection.value = Math.max(start, end);
}
const endOfSelection = ref(0);

function commentOnRange(): void {
  const r = range.value;
  if (r === undefined) { return; }
  const quote = lines.value.slice(r.line - 1, r.endLine).map((tokens) => tokens.map((t) => t.text).join('')).join('\n');
  emit('comment', { ...r, quote, selected: false });
  anchor.value = undefined;
  focus.value = undefined;
}
function commentOnSelection(): void {
  const sel = selection.value;
  if (sel === undefined) { return; }
  emit('comment', { line: sel.line, endLine: endOfSelection.value, quote: sel.text, selected: true });
  selection.value = undefined;
  window.getSelection()?.removeAllRanges();
}
/** Where the "Comment" button sits: under the chosen range, or the selection. */
const askAt = computed(() => range.value?.endLine ?? (selection.value === undefined ? undefined : endOfSelection.value));
const shownLines = computed(() => {
  const count = shown.value;
  const extra = [...(props.marked ?? [])].filter((n) => n > count && n <= lines.value.length);
  return [...Array.from({ length: count }, (_, i) => i + 1), ...extra.sort((a, b) => a - b)];
});
</script>

<template>
  <div ref="root" class="code" role="table" aria-label="Code" @mouseup="selected">
    <template v-for="n in shownLines" :key="n">
      <div class="line" :class="{ chosen: chosen(n), goto: asked(n) }" role="row" :data-line="n">
        <span class="bar" :class="bars?.marks.get(n) ?? (bars?.removedAbove.has(n) ? 'removed' : '')" aria-hidden="true" />
        <button v-if="commentable" type="button" class="num" role="cell" :aria-label="`Line ${n}`" :aria-pressed="chosen(n)" @click="pick(n, $event)">{{ n }}</button>
        <span v-else class="num" role="cell">{{ n }}</span>
        <span class="text" role="cell"><span v-for="(token, i) in lines[n - 1]" :key="i" :class="`tok-${token.kind}`">{{ token.text }}</span>{{ (lines[n - 1]?.length ?? 0) === 0 ? ' ' : '' }}</span>
      </div>
      <div v-if="askAt === n" class="ask">
        <button v-if="range" type="button" class="ask-button" @click="commentOnRange">Comment on {{ range.line === range.endLine ? `line ${range.line}` : `lines ${range.line}–${range.endLine}` }}</button>
        <button v-else type="button" class="ask-button" @mousedown.prevent @click="commentOnSelection">Comment on the selected text</button>
      </div>
      <slot name="after" :line="n" />
    </template>
  </div>
  <button v-if="shown < lines.length && !all" type="button" class="all" @click="all = true">Show all {{ lines.length }} lines</button>
</template>

<style scoped>
.code {
  display: grid; grid-template-columns: 3px auto minmax(0, 1fr); min-width: 0; overflow-x: auto;
  border: 1px solid var(--border); border-radius: var(--radius); background: var(--code-bg, var(--surface)); font: var(--text-xs)/1.65 var(--mono);
}
.line { display: contents; }
.bar.added { background: var(--ok); }
.bar.modified { background: var(--warn); }
.bar.removed { background: linear-gradient(to bottom, var(--danger) 0 3px, transparent 3px); }
.num {
  min-width: 3.2em; padding: 0 var(--space-2) 0 var(--space-3); border: 0; background: transparent; color: var(--text-dim); opacity: 0.75;
  font: inherit; text-align: right; user-select: none; cursor: default;
}
button.num { cursor: pointer; }
button.num:hover { color: var(--accent); opacity: 1; }
.text { padding: 0 var(--space-3) 0 var(--space-2); white-space: pre-wrap; overflow-wrap: anywhere; tab-size: 4; }
.chosen > .num, .chosen > .text { background: var(--accent-soft); }
.chosen > .num { color: var(--accent); opacity: 1; }
.goto > .num, .goto > .text { background: var(--warn-soft, var(--accent-soft)); }
.goto > .num { color: var(--text); opacity: 1; }
.ask { grid-column: 1 / -1; padding: 4px var(--space-3); background: var(--accent-soft); }
.ask-button { padding: 3px 10px; border: 1px solid var(--accent); border-radius: var(--radius-full); background: var(--surface); color: var(--accent); font: 500 var(--text-xs) var(--font, inherit); cursor: pointer; }
.all { display: block; width: 100%; margin-top: var(--space-2); padding: 6px; border: 1px dashed var(--border); border-radius: var(--radius); background: transparent; color: var(--accent); font: inherit; font-size: var(--text-sm); cursor: pointer; }
:slotted(.thread-row) { grid-column: 1 / -1; }
</style>
