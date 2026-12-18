<script setup lang="ts">
/**
 * A sheet as a simple grid: its sheets as tabs, column letters across and row numbers down, each cell as it shows
 * (with its bold, italic, colours and alignment), and the sheet's charts under it drawn live by the widgets system.
 * Editable (the Artifacts page), a click picks a cell and the bar above shows what was typed in it (a formula, a
 * number, text); Enter keeps it through `set` (artifacts/sheet_set as the person), Escape puts it back. The card shows
 * it read-only. Everything shown comes from the source: what each cell shows is written there by the system.
 */
import type { Json } from '@fnloom/core';
import { APP_COMPONENTS } from '@fnloom/sdk';
import { computed, inject, ref, watch } from 'vue';
import { a1, chartRange, colName, parseRange, readWorkbook, sheetChartEmbed, sheetChartOptions, shownText, usedArea, type CellFormat, type CellInput, type WidgetEmbed } from '../shared/index.ts';
import WidgetEmbedView from './WidgetEmbedView.vue';

const props = defineProps<{
  source: string;
  /** The artifact's id, for its charts. */
  id?: string | undefined;
  /** Keeps a cell; absent, the grid is read-only. */
  set?: ((sheet: string, cell: string, input: CellInput | null) => Promise<string | undefined>) | undefined;
  /** Draws a chart live; absent, charts are named only. */
  widget?: ((embed: WidgetEmbed) => Promise<{ result: Json; title: string } | { problem: string }>) | undefined;
  /** At most this many rows (the card shows a few). */
  rows?: number | undefined;
}>();

const parts = inject(APP_COMPONENTS, undefined);
const read = computed(() => readWorkbook(props.source));
const tab = ref(0);
const sheet = computed(() => (read.value.ok ? read.value.book.sheets[Math.min(tab.value, read.value.book.sheets.length - 1)] : undefined));
const area = computed(() => {
  const used = sheet.value === undefined ? undefined : usedArea(sheet.value);
  const editable = props.set !== undefined;
  // room to type beyond the used cells when editing
  const bottom = Math.min((used?.bottom ?? 1) + (editable ? 5 : 0), props.rows ?? 200);
  const right = Math.min((used?.right ?? 1) + (editable ? 2 : 0), 26);
  return { top: 1, left: 1, bottom: Math.max(bottom, editable ? 10 : 1), right: Math.max(right, editable ? 5 : 1) };
});
const columns = computed(() => Array.from({ length: area.value.right - area.value.left + 1 }, (_, at) => area.value.left + at));
const rowNumbers = computed(() => Array.from({ length: area.value.bottom - area.value.top + 1 }, (_, at) => area.value.top + at));

/** The format that applies to a cell: each range holding it, in order. */
function formatAt(row: number, col: number): CellFormat {
  let format: CellFormat = {};
  for (const [range, look] of Object.entries(sheet.value?.styles ?? {})) {
    const found = parseRange(range)?.area;
    if (found !== undefined && row >= found.top && row <= found.bottom && col >= found.left && col <= found.right) { format = { ...format, ...look }; }
  }
  return format;
}

/** A cell's look as style. */
function cellStyle(row: number, col: number): Record<string, string> {
  const format = formatAt(row, col);
  const input = sheet.value?.cells[a1({ row, col })];
  const numeric = typeof input === 'number' || (typeof input === 'string' && input.startsWith('='));
  return {
    ...(format.bold === true ? { fontWeight: '600' } : {}),
    ...(format.italic === true ? { fontStyle: 'italic' } : {}),
    ...(format.underline === true ? { textDecoration: 'underline' } : {}),
    ...(format.color === undefined ? {} : { color: format.color }),
    ...(format.fill === undefined ? {} : { background: format.fill, color: format.color ?? '#111' }),
    textAlign: format.align ?? (numeric ? 'right' : 'left'),
    ...(format.wrap === true ? { whiteSpace: 'normal' } : {}),
  };
}

/** What a cell shows. */
function textAt(row: number, col: number): string {
  return sheet.value === undefined ? '' : shownText(sheet.value, a1({ row, col }));
}

/** Whether a cell shows an error. */
function erring(row: number, col: number): boolean {
  return /^#[A-Z/0!?]+[!?]?$/.test(textAt(row, col)) && textAt(row, col).length <= 9;
}

/** A column's width in pixels. */
function widthOf(col: number): string {
  return `${String(sheet.value?.widths?.[colName(col)] ?? 90)}px`;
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
  saving.value = true;
  try {
    problem.value = (await props.set(sheet.value.name, picked.value, inputOf(draft.value))) ?? '';
  } finally {
    saving.value = false;
  }
}

function cancel(): void { draft.value = typed(picked.value); }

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
      <div v-if="read.book.sheets.length > 1" class="tabs" role="tablist" aria-label="Sheets">
        <button
          v-for="(each, index) in read.book.sheets" :key="each.name" type="button" role="tab" class="tab" :class="{ on: index === tab }" :aria-selected="index === tab"
          :data-testid="`sheet-tab-${each.name}`" @click="tab = index"
        >
          {{ each.name }}
        </button>
      </div>
      <div v-if="set" class="bar">
        <span class="cell-name" data-testid="sheet-cell-name">{{ picked || 'Pick a cell' }}</span>
        <input
          v-model="draft" class="formula" :disabled="picked === '' || saving" :aria-label="`What ${picked || 'the cell'} holds`" spellcheck="false"
          data-testid="sheet-cell-input" @keydown.enter.prevent="keep" @keydown.escape.prevent="cancel"
        />
        <component :is="parts.Button" v-if="parts" size="sm" variant="primary" :loading="saving" :disabled="picked === ''" data-testid="sheet-cell-save" @click="keep">Set</component>
        <button v-else type="button" :disabled="picked === ''" data-testid="sheet-cell-save" @click="keep">Set</button>
      </div>
      <p v-if="problem !== ''" class="problem" role="alert">{{ problem }}</p>
      <div class="scroll">
        <table class="grid">
          <thead>
            <tr>
              <th class="corner" />
              <th v-for="col in columns" :key="col" :style="{ minWidth: widthOf(col), width: widthOf(col) }">{{ colName(col) }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in rowNumbers" :key="row">
              <th class="row-head">{{ row }}</th>
              <td
                v-for="col in columns" :key="col" :style="cellStyle(row, col)" :class="{ picked: picked === a1({ row, col }), bad: erring(row, col), editable: set !== undefined }"
                :data-cell="a1({ row, col })" @click="pick(row, col)"
              >
                {{ textAt(row, col) }}
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <div v-for="chart in charts" :key="chart.key" class="chart">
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
.bar { display: flex; align-items: center; gap: var(--space-2); }
.cell-name { min-width: 5ch; color: var(--text-faint); font: var(--text-xs) / 1.4 var(--font-mono, monospace); }
.formula { flex: 1; min-width: 0; padding: 4px var(--space-2); border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--surface); color: var(--text); font: var(--text-sm) / 1.4 var(--font-mono, monospace); }
.scroll { max-width: 100%; overflow: auto; border: 1px solid var(--border); border-radius: var(--radius-sm); }
.grid { border-collapse: collapse; font-size: var(--text-sm); table-layout: fixed; }
.grid th { position: sticky; top: 0; z-index: 1; padding: 2px 6px; background: var(--surface-2); color: var(--text-faint); font-weight: var(--weight-normal, 400); font-size: var(--text-xs); }
.grid .row-head { position: sticky; left: 0; z-index: 1; min-width: 3ch; text-align: right; }
.grid .corner { left: 0; z-index: 2; }
.grid td { height: 24px; padding: 2px 6px; overflow: hidden; border: 1px solid var(--border); white-space: nowrap; text-overflow: ellipsis; }
.grid td.editable { cursor: cell; }
.grid td.picked { outline: 2px solid var(--accent); outline-offset: -2px; }
.grid td.bad { color: var(--danger); }
.chart { min-width: 0; }
.named, .problem { margin: 0; font-size: var(--text-sm); }
.problem { color: var(--danger); }
</style>
