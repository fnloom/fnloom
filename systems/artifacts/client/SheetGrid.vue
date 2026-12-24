<script setup lang="ts">
/**
 * A sheet as a simple grid: its sheets as tabs (in their colours), column letters across and row numbers down, each
 * cell as it shows with its look (formats and table looks: fonts, colours, alignment, indents, borders), merged cells
 * spanning, hidden rows and columns left out (a double line marks where), row heights, gridlines on or off, notes as a
 * corner mark with the note on hover, links that open, and the sheet's charts under it drawn live by the widgets
 * system. Conditional formatting depends on evaluated values, so the grid asks the hub for each cell's look under the
 * rules (`looks`, artifacts/sheet_looks) and draws fills, colours, icons and data bars from that.
 * Editable (the Artifacts page), a click picks a cell and the bar above shows what was typed in it (a formula, a
 * number, text); a cell with a dropdown shows its items to pick from, and a value its validation refuses is not kept.
 * Enter keeps it through `set` (artifacts/sheet_set as the person), Escape puts it back. The card shows it read-only.
 */
import type { Json } from '@fnloom/core';
import { APP_COMPONENTS } from '@fnloom/sdk';
import { computed, inject, ref, watch } from 'vue';
import {
  a1, breaks, chartRange, colName, heightOf, hiddenOf, linkTarget, listItems, mergeAreas, mergeAt, parseCell, readWorkbook, sheetChartEmbed, sheetChartOptions, sheetLooks, shownText,
  usedArea, validationAt, type CellInput, type CellLook, type Edge, type WidgetEmbed,
} from '../shared/index.ts';
import WidgetEmbedView from './WidgetEmbedView.vue';

/** A cell's look under the sheet's rules, as the hub works it out. */
export interface RuleCellLook {
  readonly cell: string;
  readonly fill?: string | undefined;
  readonly color?: string | undefined;
  readonly bold?: boolean | undefined;
  readonly italic?: boolean | undefined;
  readonly icon?: { readonly glyph: string; readonly color: string } | undefined;
  readonly bar?: { readonly color: string; readonly value: number } | undefined;
}

const props = defineProps<{
  source: string;
  /** The artifact's id, for its charts. */
  id?: string | undefined;
  /** Keeps a cell; absent, the grid is read-only. */
  set?: ((sheet: string, cell: string, input: CellInput | null) => Promise<string | undefined>) | undefined;
  /** Draws a chart live; absent, charts are named only. */
  widget?: ((embed: WidgetEmbed) => Promise<{ result: Json; title: string } | { problem: string }>) | undefined;
  /** Each cell's look under a sheet's rules, from the hub; absent, rules are not drawn. */
  looks?: ((sheet: string) => Promise<RuleCellLook[] | { problem: string }>) | undefined;
  /** At most this many rows (the card shows a few). */
  rows?: number | undefined;
}>();

const parts = inject(APP_COMPONENTS, undefined);
const read = computed(() => readWorkbook(props.source));
const tab = ref(0);
const sheet = computed(() => (read.value.ok ? read.value.book.sheets[Math.min(tab.value, read.value.book.sheets.length - 1)] : undefined));
const hidden = computed(() => (sheet.value === undefined ? { rows: new Set<number>(), cols: new Set<number>() } : hiddenOf(sheet.value)));
const merges = computed(() => (sheet.value === undefined ? [] : mergeAreas(sheet.value)));
const lookAt = computed(() => (sheet.value === undefined ? () => ({}) : sheetLooks(sheet.value)));
const area = computed(() => {
  const used = sheet.value === undefined ? undefined : usedArea(sheet.value);
  const editable = props.set !== undefined;
  const mergedBottom = Math.max(0, ...merges.value.map((merge) => merge.bottom));
  const mergedRight = Math.max(0, ...merges.value.map((merge) => merge.right));
  // room to type beyond the used cells when editing
  const bottom = Math.min(Math.max(used?.bottom ?? 1, mergedBottom) + (editable ? 5 : 0), props.rows ?? 200);
  const right = Math.min(Math.max(used?.right ?? 1, mergedRight) + (editable ? 2 : 0), 26);
  return { top: 1, left: 1, bottom: Math.max(bottom, editable ? 10 : 1), right: Math.max(right, editable ? 5 : 1) };
});
const columns = computed(() => Array.from({ length: area.value.right - area.value.left + 1 }, (_, at) => area.value.left + at).filter((col) => !hidden.value.cols.has(col)));
const rowNumbers = computed(() => Array.from({ length: area.value.bottom - area.value.top + 1 }, (_, at) => area.value.top + at).filter((row) => !hidden.value.rows.has(row)));

// ─── Conditional formatting, from the hub ───

const ruled = ref(new Map<string, RuleCellLook>());
let asked = 0;
watch(() => [props.source, sheet.value?.name, props.looks] as const, async () => {
  const current = sheet.value;
  const ask = props.looks;
  asked += 1;
  const mine = asked;
  if (current === undefined || ask === undefined || (current.rules ?? []).length === 0) { ruled.value = new Map(); return; }
  const got = await ask(current.name).catch((error: unknown) => ({ problem: error instanceof Error ? error.message : String(error) }));
  if (mine !== asked) { return; }
  ruled.value = Array.isArray(got) ? new Map(got.map((look) => [look.cell, look])) : new Map();
}, { immediate: true });

/** What a cell shows. */
function textAt(row: number, col: number): string {
  return sheet.value === undefined ? '' : shownText(sheet.value, a1({ row, col }));
}

/** Whether a cell shows an error. */
function erring(row: number, col: number): boolean {
  return /^#[A-Z/0!?]+[!?]?$/.test(textAt(row, col)) && textAt(row, col).length <= 9;
}

/** A border side as CSS. */
function edgeCss(edge: Edge): string {
  const width = { thin: 1, medium: 2, thick: 3, double: 3, dotted: 1, dashed: 1 }[edge.style];
  const line = edge.style === 'double' ? 'double' : edge.style === 'dotted' ? 'dotted' : edge.style === 'dashed' ? 'dashed' : 'solid';
  return `${String(width)}px ${line} ${edge.color}`;
}

/** The CSS font of one of our fonts. */
const FONTS: Readonly<Record<'sans' | 'serif' | 'mono', string>> = { sans: 'inherit', serif: 'Georgia, "Times New Roman", serif', mono: 'var(--font-mono, ui-monospace, monospace)' };

/** A cell's look as style. */
function cellStyle(row: number, col: number): Record<string, string> {
  const look: CellLook = lookAt.value(row, col);
  const key = a1({ row, col });
  const rule = ruled.value.get(key);
  const input = sheet.value?.cells[key];
  const numeric = typeof input === 'number' || (typeof input === 'string' && input.startsWith('='));
  const fill = rule?.fill ?? look.fill;
  const color = rule?.color ?? look.color;
  const decorations = [...(look.underline === true ? ['underline'] : []), ...(look.strike === true ? ['line-through'] : [])];
  const style: Record<string, string> = {
    ...(look.bold === true || rule?.bold === true ? { fontWeight: '600' } : {}),
    ...(look.italic === true || rule?.italic === true ? { fontStyle: 'italic' } : {}),
    ...(decorations.length === 0 ? {} : { textDecoration: decorations.join(' ') }),
    ...(look.size === undefined ? {} : { fontSize: `${String(look.size)}pt` }),
    ...(look.font === undefined ? {} : { fontFamily: FONTS[look.font] }),
    ...(color === undefined ? {} : { color }),
    ...(fill === undefined ? {} : { backgroundColor: fill, color: color ?? '#111' }),
    textAlign: look.align ?? (numeric ? 'right' : 'left'),
    ...(look.valign === undefined ? {} : { verticalAlign: look.valign }),
    ...(look.wrap === true ? { whiteSpace: 'normal' } : {}),
    ...(look.indent === undefined || look.indent === 0 ? {} : { paddingLeft: `${String(6 + look.indent * 9)}px` }),
  };
  for (const side of ['top', 'right', 'bottom', 'left'] as const) {
    const edge = look[side];
    if (edge !== undefined) { style[`border${side[0]?.toUpperCase() ?? ''}${side.slice(1)}`] = edgeCss(edge); }
  }
  if (rule?.bar !== undefined) {
    const reach = `${String(Math.round(rule.bar.value * 100))}%`;
    style['backgroundImage'] = `linear-gradient(to right, ${rule.bar.color}99 0, ${rule.bar.color}99 ${reach}, transparent ${reach})`;
  }
  return style;
}

/** A row's height, when the sheet sets one. */
function rowStyle(row: number): Record<string, string> {
  const height = sheet.value === undefined ? undefined : heightOf(sheet.value, row);
  return height === undefined ? {} : { height: `${String(height)}px` };
}

/** A column's width in pixels. */
function widthOf(col: number): string {
  return `${String(sheet.value?.widths?.[colName(col)] ?? 90)}px`;
}

/** How a cell sits in a merge: drawn (with its span) or covered by the merge's first cell. */
function spanAt(row: number, col: number): { covered: boolean; colspan?: number; rowspan?: number } {
  const merge = mergeAt(merges.value, row, col);
  if (merge === undefined) { return { covered: false }; }
  // a merge whose first cell is hidden draws its other cells as plain cells
  if (hidden.value.rows.has(merge.area.top) || hidden.value.cols.has(merge.area.left)) { return { covered: false }; }
  if (!merge.first) { return { covered: true }; }
  const colspan = columns.value.filter((each) => each >= merge.area.left && each <= merge.area.right).length;
  const rowspan = rowNumbers.value.filter((each) => each >= merge.area.top && each <= merge.area.bottom).length;
  return { covered: false, ...(colspan > 1 ? { colspan } : {}), ...(rowspan > 1 ? { rowspan } : {}) };
}

/** Whether a hidden column sits just before this one (a double line marks it). */
function afterHiddenCol(col: number): boolean {
  return col > 1 && hidden.value.cols.has(col - 1);
}

/** Whether a hidden row sits just before this one. */
function afterHiddenRow(row: number): boolean {
  return row > 1 && hidden.value.rows.has(row - 1);
}

/** A cell's note. */
function noteAt(row: number, col: number): string | undefined {
  return sheet.value?.notes?.[a1({ row, col })];
}

/** A cell's link: a web or mail address to open, or a place in the workbook to go to. */
function linkAt(row: number, col: number): ReturnType<typeof linkTarget> {
  const link = sheet.value?.links?.[a1({ row, col })];
  return link === undefined ? undefined : linkTarget(link);
}

/** Go to a place in the workbook: its sheet's tab, and its cell picked. */
function follow(row: number, col: number): void {
  const target = linkAt(row, col);
  if (target?.kind !== 'internal' || !read.value.ok) { return; }
  const at = target.sheet === undefined ? tab.value : read.value.book.sheets.findIndex((each) => each.name.toLowerCase() === target.sheet?.toLowerCase());
  if (at < 0) { return; }
  tab.value = at;
  const first = target.cell.split(':')[0] ?? target.cell;
  if (props.set !== undefined) { picked.value = first; draft.value = typed(first); problem.value = ''; }
}

const picked = ref('');
const draft = ref('');
const saving = ref(false);
const problem = ref('');
watch(() => [props.source, tab.value], () => { if (picked.value !== '') { draft.value = typed(picked.value); } });

/** What was typed in a cell, as the bar shows it. */
function typed(cell: string): string {
  const input = sheet.value?.cells[cell];
  if (input === undefined) { return ''; }
  return typeof input === 'boolean' ? (input ? 'TRUE' : 'FALSE') : String(input);
}

/** The picked cell's validation, and its list's items. */
const rule = computed(() => {
  const cell = picked.value === '' ? undefined : parseCell(picked.value);
  if (cell === undefined || sheet.value === undefined || !read.value.ok) { return undefined; }
  const validation = validationAt(sheet.value, cell.row, cell.col);
  return validation === undefined ? undefined : { validation, items: listItems(read.value.book, sheet.value.name, validation) };
});

function pick(row: number, col: number): void {
  if (props.set === undefined) { return; }
  picked.value = a1({ row, col });
  draft.value = typed(picked.value);
  problem.value = '';
}

/** The bar's text as a cell's input: a number as a number, TRUE/FALSE as true/false, empty clears. */
function inputOf(text: string): CellInput | null {
  const trimmed = text.trim();
  if (trimmed === '') { return null; }
  if (/^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/.test(trimmed)) { return Number(trimmed); }
  if (/^(TRUE|FALSE)$/i.test(trimmed)) { return trimmed.toUpperCase() === 'TRUE'; }
  return text;
}

async function keep(): Promise<void> {
  if (props.set === undefined || picked.value === '' || sheet.value === undefined || saving.value) { return; }
  if (draft.value === typed(picked.value)) { return; }
  const input = inputOf(draft.value);
  // a formula is worked out by the hub; anything else must keep the cell's validation
  if (rule.value !== undefined && !(typeof input === 'string' && input.startsWith('='))) {
    const why = breaks(rule.value.validation, input, rule.value.items);
    if (why !== undefined) { problem.value = why; return; }
  }
  saving.value = true;
  try {
    problem.value = (await props.set(sheet.value.name, picked.value, input)) ?? '';
  } finally {
    saving.value = false;
  }
}

function cancel(): void { draft.value = typed(picked.value); problem.value = ''; }

/** Pick an item of a dropdown and keep it. */
async function choose(value: string): Promise<void> {
  draft.value = value;
  await keep();
}

/** Whether a cell shows its dropdown's mark: it has a list validation and a value, or it is the picked cell. */
function listed(row: number, col: number): boolean {
  if (sheet.value === undefined || validationAt(sheet.value, row, col)?.list === undefined) { return false; }
  const key = a1({ row, col });
  return picked.value === key || sheet.value.cells[key] !== undefined;
}

/** What a tab says on hover: protection, when the sheet has it. */
function tabTitle(index: number): string | undefined {
  const each = read.value.ok ? read.value.book.sheets[index] : undefined;
  if (each?.protect === undefined) { return undefined; }
  return `Protected in the XLSX${each.protect.editable === undefined ? '' : `: only ${each.protect.editable.join(', ')} can be changed`}`;
}

const charts = computed(() => (sheet.value?.charts ?? []).map((chart) => ({
  key: `${chart.title}:${chart.range}:${chart.type}:${JSON.stringify(sheetChartOptions(chart) ?? {})}`,
  embed: props.id === undefined || sheet.value === undefined ? undefined : sheetChartEmbed(props.id, chartRange(sheet.value.name, chart.range), chart.type, chart.title, sheetChartOptions(chart)),
  title: chart.title,
})));
</script>

<template>
  <div class="sheet-grid" data-testid="sheet-grid">
    <p v-if="!read.ok" class="problem" data-testid="sheet-grid-problem">{{ read.problem }}</p>
    <template v-else>
      <div v-if="read.book.sheets.length > 1 || sheet?.tab || sheet?.protect" class="tabs" role="tablist" aria-label="Sheets">
        <button
          v-for="(each, index) in read.book.sheets" :key="each.name" type="button" role="tab" class="tab" :class="{ on: index === tab, locked: each.protect !== undefined }" :aria-selected="index === tab"
          :style="each.tab ? { borderTopColor: each.tab, borderTopWidth: '3px' } : undefined" :title="tabTitle(index)" :data-testid="`sheet-tab-${each.name}`" @click="tab = index"
        >
          {{ each.name }}
        </button>
      </div>
      <div v-if="set" class="bar">
        <span class="cell-name" data-testid="sheet-cell-name">{{ picked || 'Pick a cell' }}</span>
        <select
          v-if="rule?.validation.list !== undefined" class="formula" :value="draft" :disabled="picked === '' || saving" :aria-label="`Pick what ${picked} holds`"
          data-testid="sheet-cell-select" @change="choose(($event.target as HTMLSelectElement).value)"
        >
          <option value="">(empty)</option>
          <option v-if="draft !== '' && !rule.items.includes(draft)" :value="draft">{{ draft }}</option>
          <option v-for="item in rule.items" :key="item" :value="item">{{ item }}</option>
        </select>
        <input
          v-else v-model="draft" class="formula" :disabled="picked === '' || saving" :aria-label="`What ${picked || 'the cell'} holds`" spellcheck="false"
          :placeholder="rule?.validation.message ?? ''" data-testid="sheet-cell-input" @keydown.enter.prevent="keep" @keydown.escape.prevent="cancel"
        />
        <component :is="parts.Button" v-if="parts" size="sm" variant="primary" :loading="saving" :disabled="picked === ''" data-testid="sheet-cell-save" @click="keep">Set</component>
        <button v-else type="button" :disabled="picked === ''" data-testid="sheet-cell-save" @click="keep">Set</button>
      </div>
      <p v-if="problem !== ''" class="problem" role="alert" data-testid="sheet-cell-problem">{{ problem }}</p>
      <div class="scroll">
        <table class="grid" :class="{ 'no-grid': sheet?.gridlines === false }">
          <thead>
            <tr>
              <th class="corner" />
              <th v-for="col in columns" :key="col" :class="{ gap: afterHiddenCol(col) }" :style="{ minWidth: widthOf(col), width: widthOf(col) }">{{ colName(col) }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in rowNumbers" :key="row" :style="rowStyle(row)">
              <th class="row-head" :class="{ gap: afterHiddenRow(row) }">{{ row }}</th>
              <template v-for="col in columns" :key="col">
                <td
                  v-if="!spanAt(row, col).covered" :colspan="spanAt(row, col).colspan" :rowspan="spanAt(row, col).rowspan" :style="cellStyle(row, col)"
                  :class="{ picked: picked === a1({ row, col }), bad: erring(row, col), editable: set !== undefined, noted: noteAt(row, col) !== undefined, listed: listed(row, col) }"
                  :title="noteAt(row, col)" :data-cell="a1({ row, col })" @click="pick(row, col)"
                >
                  <span v-if="ruled.get(a1({ row, col }))?.icon" class="icon" :style="{ color: ruled.get(a1({ row, col }))?.icon?.color }" aria-hidden="true">{{ ruled.get(a1({ row, col }))?.icon?.glyph }}</span>
                  <a
                    v-if="linkAt(row, col)?.kind === 'external'" class="link" :href="(linkAt(row, col) as { url: string }).url" target="_blank" rel="noopener noreferrer"
                    :data-testid="`sheet-link-${a1({ row, col })}`" @click.stop
                  >{{ textAt(row, col) }}</a>
                  <a v-else-if="linkAt(row, col)?.kind === 'internal'" class="link" href="#" :data-testid="`sheet-link-${a1({ row, col })}`" @click.prevent.stop="follow(row, col)">{{ textAt(row, col) }}</a>
                  <template v-else>{{ textAt(row, col) }}</template>
                  <span v-if="noteAt(row, col) !== undefined" class="sr-note">Note: {{ noteAt(row, col) }}</span>
                </td>
              </template>
            </tr>
          </tbody>
        </table>
      </div>
      <div v-for="chart in charts" :key="chart.key" class="chart">
        <p v-if="chart.embed && chart.title !== ''" class="chart-title">{{ chart.title }}</p>
        <WidgetEmbedView v-if="chart.embed" :embed="chart.embed" :draw="widget" />
        <p v-else class="named">Chart: {{ chart.title }}</p>
      </div>
    </template>
  </div>
</template>

<style scoped>
.sheet-grid { display: grid; gap: var(--space-2); min-width: 0; }
.tabs { display: flex; flex-wrap: wrap; gap: 2px; }
.tab { padding: 2px var(--space-2); border: 1px solid var(--border); border-radius: var(--radius-sm) var(--radius-sm) 0 0; background: var(--surface-2); color: var(--text-dim); font: inherit; font-size: var(--text-xs); cursor: pointer; }
.tab.on { background: var(--surface); color: var(--text); font-weight: var(--weight-medium); }
.tab.locked::after { content: ' (locked)'; color: var(--text-faint); }
.bar { display: flex; align-items: center; gap: var(--space-2); }
.cell-name { min-width: 5ch; color: var(--text-faint); font: var(--text-xs) / 1.4 var(--font-mono, monospace); }
.formula { flex: 1; min-width: 0; padding: 4px var(--space-2); border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--surface); color: var(--text); font: var(--text-sm) / 1.4 var(--font-mono, monospace); }
.scroll { max-width: 100%; overflow: auto; border: 1px solid var(--border); border-radius: var(--radius-sm); }
.grid { border-collapse: collapse; font-size: var(--text-sm); table-layout: fixed; }
.grid th { position: sticky; top: 0; z-index: 1; padding: 2px 6px; background: var(--surface-2); color: var(--text-faint); font-weight: var(--weight-normal, 400); font-size: var(--text-xs); }
.grid th.gap { border-left: 3px double var(--text-faint); }
.grid .row-head { position: sticky; left: 0; z-index: 1; min-width: 3ch; text-align: right; }
.grid .row-head.gap { border-left: 0; border-top: 3px double var(--text-faint); }
.grid .corner { left: 0; z-index: 2; }
.grid td { position: relative; height: 24px; padding: 2px 6px; overflow: hidden; border: 1px solid var(--border); white-space: nowrap; text-overflow: ellipsis; }
.grid.no-grid td { border-color: transparent; }
.grid td.editable { cursor: cell; }
.grid td.picked { outline: 2px solid var(--accent); outline-offset: -2px; }
.grid td.bad { color: var(--danger); }
.grid td.noted::after { content: ''; position: absolute; top: 0; right: 0; border-top: 7px solid #d97706; border-left: 7px solid transparent; }
.grid td.listed { padding-right: 16px; }
.grid td.listed::before { content: '\25BE'; position: absolute; right: 4px; color: var(--text-faint); font-size: 10px; }
.icon { margin-right: 4px; font-size: 0.85em; }
.link { color: var(--accent, #1d4ed8); text-decoration: underline; }
.sr-note { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.chart { min-width: 0; margin-top: var(--space-3); }
.chart-title { margin: 0; color: var(--text); font-weight: var(--weight-medium); font-size: var(--text-sm); }
.named, .problem { margin: 0; font-size: var(--text-sm); }
.problem { color: var(--danger); }
</style>
