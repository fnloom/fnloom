<script setup lang="ts">
/**
 * Data, readable: a fn's args or result, an event's payload, a record, a log line. The Viewer draws it as a tree whose
 * branches open and close, each value by what it is (text, with long text folded until opened; numbers; yes and no;
 * nothing; dates as people read them; links and email addresses that open; ids in a quieter mono), an array of like
 * objects as a small table (or back to a tree), and a search that narrows the rows to its matches. Each row copies its
 * value or its path. Big data draws a page at a time. Source shows the JSON itself, highlighted by the app's
 * highlighter. When the data's type is known, `fields` gives its fields' labels and what they are for.
 *
 * Viewer or Source is the person's choice, remembered per `place` (`ui/remembered.ts`); a parent with its own switcher
 * sets `mode` and hides this one (`toggle`). Phone-sized: values wrap, the row tools always show where there is no hover.
 */
import { computed, ref, shallowRef, watch } from 'vue';
import UiBanner from './UiBanner.vue';
import UiCodeBlock from './UiCodeBlock.vue';
import UiIcon from './UiIcon.vue';
import UiIconButton from './UiIconButton.vue';
import UiInput from './UiInput.vue';
import UiSegmented from './UiSegmented.vue';
import { copyText } from './clipboard.ts';
import { DATA_PAGE, dataAt, dataRows, dataSize, dataText, firstOpen, openTo, parseData, pathText, type DataFields, type DataPath, type DataRow } from './data-view.ts';
import { rememberedView } from './remembered.ts';

/** How the data shows. */
export type DataMode = 'viewer' | 'source';

const props = withDefaults(defineProps<{
  /** The data (any JSON value); `text` instead for JSON text. */
  // eslint-disable-next-line vue/require-default-prop -- any JSON value; left out, it is nothing to show
  value?: unknown;
  /** JSON text (or JSON Lines with `lines`), parsed here; text that isn't JSON says why. */
  text?: string | undefined;
  lines?: boolean;
  /** Labels and docs for its fields, from its type. */
  fields?: DataFields | undefined;
  /** What it is, for screen readers and Source's caption ("Args", "Result"). */
  label?: string;
  /** Where it shows, so Viewer or Source is remembered there (`''` remembers nothing). */
  place?: string;
  /** Viewer or Source, set by a parent with its own switcher. */
  mode?: DataMode | undefined;
  /** Whether its own Viewer / Source switch shows. */
  toggle?: boolean;
  /** Fewer tools and a shorter frame, for a card. */
  compact?: boolean;
  /** Px; 0 for no limit. */
  maxHeight?: number;
  /** Whether search and open/close show (by default: when there is something to look through). */
  searchable?: boolean | undefined;
}>(), { searchable: undefined, text: undefined, lines: false, fields: undefined, label: 'Data', place: '', mode: undefined, toggle: true, compact: false, maxHeight: 480 });
const emit = defineEmits<{ copied: [what: string] }>();

/** Rows drawn before "Show more rows", so a huge payload never draws all at once. */
const ROWS = 400;

const parsed = computed(() => (props.text === undefined ? { ok: true as const, value: props.value } : parseData(props.text, props.lines)));
const data = computed(() => (parsed.value.ok ? parsed.value.value : undefined));
const remembered = rememberedView(props.place === '' ? '' : `data.${props.place}`);
const own = ref<DataMode>(remembered.value === 'source' ? 'source' : 'viewer');
const shown = computed<DataMode>({
  get: () => props.mode ?? own.value,
  set: (next) => { own.value = next; remembered.value = next; },
});
const MODES = [{ value: 'viewer', label: 'Viewer', icon: 'list' }, { value: 'source', label: 'Source', icon: 'code' }] as const;

const open = shallowRef<ReadonlySet<string>>(new Set(['']));
const more = shallowRef<ReadonlyMap<string, number>>(new Map());
const trees = shallowRef<ReadonlySet<string>>(new Set());
const unfolded = shallowRef<ReadonlySet<string>>(new Set());
const search = ref('');
const limit = ref(ROWS);
watch(data, (next) => {
  open.value = firstOpen(next);
  more.value = new Map();
  trees.value = new Set();
  unfolded.value = new Set();
  limit.value = ROWS;
}, { immediate: true });

const scalar = computed(() => data.value === null || typeof data.value !== 'object');
const size = computed(() => dataSize(data.value, 1_000));
/** Search and the open/close tools show for data with something to look through. */
const tools = computed(() => props.searchable ?? (!props.compact && size.value > 12));
const rows = computed<readonly DataRow[]>(() => dataRows(data.value, { open: open.value, shown: more.value, trees: trees.value, search: search.value, fields: props.fields }));
const visible = computed(() => rows.value.slice(0, limit.value));
const matches = computed(() => (search.value.trim() === '' ? 0 : rows.value.filter((row) => row.kind === 'value' && row.match).length));
/** Source's text, made only when Source shows; very long JSON stays plain text, as highlighting it would stall the page. */
const source = computed(() => (shown.value === 'source' ? (props.text !== undefined && !parsed.value.ok ? props.text : dataText(data.value)) : ''));
const language = computed(() => (source.value.length > 300_000 ? 'text' : 'json'));

function toggleOpen(id: string): void {
  const next = new Set(open.value);
  if (next.has(id)) { next.delete(id); } else { next.add(id); }
  open.value = next;
}
function showMore(path: DataPath): void {
  const id = pathText(path);
  more.value = new Map([...more.value, [id, (more.value.get(id) ?? DATA_PAGE) + DATA_PAGE]]);
}
function asTree(id: string, tree: boolean): void {
  const next = new Set(trees.value);
  if (tree) { next.add(id); } else { next.delete(id); }
  trees.value = next;
}
function unfold(id: string): void {
  unfolded.value = new Set([...unfolded.value, id]);
}
async function copy(path: DataPath, what: 'path' | 'value'): Promise<void> {
  const value = dataAt(data.value, path);
  const text = what === 'path' ? pathText(path) || '$' : typeof value === 'string' ? value : dataText(value);
  if (await copyText(text)) { emit('copied', what === 'path' ? 'Path copied' : 'Value copied'); }
}
/** The name a row goes by: the type's label (its key on hover), else its key. */
const nameOf = (row: Extract<DataRow, { kind: 'value' }>): string => row.label || row.key;
</script>

<template>
  <div class="ui-data" :class="{ compact }" data-testid="data-view" :data-mode="shown">
    <UiBanner v-if="!parsed.ok" tone="warn">This isn't JSON: {{ parsed.problem }}</UiBanner>
    <div v-if="toggle || tools" class="bar">
      <UiSegmented v-if="toggle" v-model="shown" :options="MODES" :label="`How ${label} shows`" icon-only class="modes" data-testid="data-mode" />
      <template v-if="tools && shown === 'viewer' && parsed.ok">
        <UiInput v-model="search" type="search" icon="search" :label="`Search ${label}`" hide-label placeholder="Search" size="sm" clearable class="search" />
        <span v-if="search.trim() !== ''" class="count" aria-live="polite">{{ matches === 0 ? 'No matches' : `${matches.toLocaleString()} ${matches === 1 ? 'match' : 'matches'}` }}</span>
        <template v-else>
          <UiIconButton icon="chevrons-up-down" size="sm" label="Open three levels" @click="open = openTo(data, 3)" />
          <UiIconButton icon="chevrons-down-up" size="sm" label="Close all" @click="open = new Set([''])" />
        </template>
      </template>
    </div>
    <UiCodeBlock v-if="shown === 'source'" :code="source" :language="language" :filename="label" :max-height="maxHeight" wrap data-testid="data-source" />
    <template v-else-if="parsed.ok">
      <!-- a lone value needs no tree -->
      <p v-if="scalar && rows[0]?.kind === 'value'" class="lone" :class="`look-${rows[0].look}`">
        <a v-if="rows[0].href" :href="rows[0].href" target="_blank" rel="noopener noreferrer">{{ rows[0].preview }}</a>
        <span v-else-if="rows[0].look === 'long'" class="long">{{ rows[0].text }}</span>
        <span v-else :title="rows[0].text">{{ rows[0].preview }}</span>
      </p>
      <ul v-else class="rows" role="tree" :aria-label="label" :style="maxHeight > 0 ? { maxHeight: `${maxHeight}px` } : undefined">
        <template v-for="row in visible" :key="row.id">
          <li v-if="row.kind === 'more'" class="row more-row" :style="{ paddingLeft: `${row.depth * 14 + 6}px` }">
            <button type="button" class="link" @click="showMore(row.path)">Show {{ Math.min(DATA_PAGE, row.hidden).toLocaleString() }} more of {{ row.hidden.toLocaleString() }}</button>
          </li>
          <li
            v-else class="row" :class="[`look-${row.look}`, { match: row.match }]" :style="{ paddingLeft: `${row.depth * 14 + 6}px` }" role="treeitem"
            :aria-expanded="row.branch ? row.open : undefined" :data-path="row.id"
          >
            <div class="line">
              <button v-if="row.branch" type="button" class="twist" :aria-label="row.open ? `Close ${nameOf(row) || label}` : `Open ${nameOf(row) || label}`" @click="toggleOpen(row.id)">
                <UiIcon :name="row.open ? 'chevron-down' : 'chevron-right'" :size="12" />
              </button>
              <span v-else class="twist" aria-hidden="true" />
              <span v-if="row.key !== ''" class="key" :class="{ labelled: row.label !== '' }" :title="row.label !== '' ? `${row.key}${row.docs ? ` · ${row.docs}` : ''}` : row.docs || undefined">{{ nameOf(row) }}</span>
              <span v-if="row.key !== ''" class="colon">:</span>
              <a v-if="row.href" class="value" :href="row.href" target="_blank" rel="noopener noreferrer">{{ row.preview }}</a>
              <span v-else-if="row.look === 'long' && unfolded.has(row.id)" class="value long">{{ row.text }}</span>
              <span v-else class="value" :title="row.text ?? (row.preview.length > 60 ? row.preview : undefined)">{{ row.preview }}</span>
              <span class="row-tools">
                <UiIconButton v-if="row.table" icon="tree" size="sm" label="Show as a tree" @click="asTree(row.id, true)" />
                <UiIconButton v-else-if="row.open && trees.has(row.id)" icon="table" size="sm" label="Show as a table" @click="asTree(row.id, false)" />
                <UiIconButton v-if="row.key !== ''" icon="link" size="sm" :label="`Copy the path of ${nameOf(row)}`" @click="copy(row.path, 'path')" />
                <UiIconButton icon="copy" size="sm" :label="`Copy ${nameOf(row) || label}`" @click="copy(row.path, 'value')" />
              </span>
            </div>
            <button v-if="row.look === 'long' && !unfolded.has(row.id)" type="button" class="link fold" @click="unfold(row.id)">Show all {{ (row.text?.length ?? 0).toLocaleString() }} characters</button>
            <p v-if="row.docs !== '' && row.label !== '' && !compact" class="docs">{{ row.docs }}</p>
            <div v-if="row.table" class="table-wrap" data-testid="data-table">
              <table>
                <thead><tr><th class="index" scope="col">#</th><th v-for="column in row.table.columns" :key="column.key" scope="col" :title="column.docs || column.key">{{ column.label }}</th></tr></thead>
                <tbody>
                  <tr v-for="line in row.table.rows" :key="line.index">
                    <td class="index">{{ line.index }}</td>
                    <td v-for="(cell, c) in line.cells" :key="c" :class="`look-${cell.look}`" :title="cell.full">
                      <a v-if="cell.href" :href="cell.href" target="_blank" rel="noopener noreferrer">{{ cell.text }}</a>
                      <template v-else>{{ cell.text }}</template>
                    </td>
                  </tr>
                </tbody>
              </table>
              <button v-if="row.table.hidden > 0" type="button" class="link" @click="showMore(row.path)">Show {{ Math.min(DATA_PAGE, row.table.hidden).toLocaleString() }} more of {{ row.table.hidden.toLocaleString() }}</button>
            </div>
          </li>
        </template>
        <li v-if="rows.length > limit" class="row more-row">
          <button type="button" class="link" data-testid="data-more-rows" @click="limit += ROWS">Show more rows ({{ (rows.length - limit).toLocaleString() }} left)</button>
        </li>
      </ul>
    </template>
    <!-- text that isn't JSON still shows, as it is -->
    <UiCodeBlock v-else :code="text ?? ''" language="text" :filename="label" :max-height="maxHeight" wrap />
  </div>
</template>

<style scoped>
.ui-data { display: grid; gap: var(--space-2); min-width: 0; }
.bar { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); min-width: 0; }
.search { flex: 1 1 160px; max-width: 320px; }
.count { color: var(--text-faint); font-size: var(--text-xs); }
.rows {
  min-width: 0; margin: 0; padding: var(--space-1) 0; list-style: none; border: 1px solid var(--border); border-radius: var(--radius);
  background: var(--code-bg); font: var(--text-xs)/1.7 var(--mono); overflow: auto; overscroll-behavior: contain;
}
.compact .rows { font-size: var(--text-xs); }
.row { min-width: 0; padding-right: var(--space-2); }
.row:hover { background: var(--surface-2); }
.row.match > .line { background: color-mix(in oklab, var(--accent) 16%, transparent); border-radius: 4px; }
.line { display: flex; align-items: flex-start; gap: 4px; min-width: 0; }
.twist { display: grid; place-items: center; flex: none; width: 16px; height: 1.7em; padding: 0; border: 0; background: none; color: var(--text-faint); cursor: pointer; }
.twist:focus-visible, .link:focus-visible { outline: none; box-shadow: var(--ring); border-radius: 4px; }
.key { flex: none; max-width: 45%; overflow: hidden; color: var(--accent); text-overflow: ellipsis; white-space: nowrap; }
.key.labelled { font-family: var(--font, inherit); }
.colon { flex: none; color: var(--text-faint); }
.value { flex: 1 1 0; min-width: 6ch; overflow: hidden; color: var(--text); text-overflow: ellipsis; white-space: nowrap; }
.value.long { white-space: pre-wrap; overflow-wrap: anywhere; }
a.value, .lone a, td a { color: var(--accent); text-decoration: underline; text-underline-offset: 2px; }
.look-text .value, .look-long .value, td.look-text, td.look-long { color: light-dark(oklch(0.48 0.13 150), oklch(0.8 0.12 150)); }
.look-number .value, .look-boolean .value, td.look-number, td.look-boolean { color: light-dark(oklch(0.55 0.15 50), oklch(0.8 0.12 60)); }
.look-date .value, td.look-date { color: light-dark(oklch(0.5 0.12 280), oklch(0.8 0.1 280)); }
.look-id .value, td.look-id { color: var(--text-dim); }
.look-null .value, .look-branch > .line > .value, td.look-null, td.look-branch { color: var(--text-faint); }
.docs { margin: 0 0 2px 20px; color: var(--text-faint); font-family: var(--font, inherit); font-size: var(--text-xs); line-height: 1.4; }
.row-tools { display: flex; flex: none; gap: 2px; margin-left: auto; opacity: 0; }
.row:hover > .line > .row-tools, .row:focus-within > .line > .row-tools { opacity: 1; }
@media (hover: none) { .row-tools { opacity: 1; } }
.link { padding: 0; border: 0; background: none; color: var(--accent); font: inherit; font-size: var(--text-xs); cursor: pointer; }
.fold { display: block; margin: 0 0 2px 20px; }
.more-row { padding-top: 2px; padding-bottom: 2px; }
.table-wrap { display: grid; gap: var(--space-1); margin: 2px 0 var(--space-2) 20px; min-width: 0; overflow-x: auto; }
table { border-collapse: collapse; font-size: var(--text-xs); }
th, td { max-width: 24ch; padding: 2px var(--space-2); border: 1px solid var(--border); overflow: hidden; text-align: left; text-overflow: ellipsis; white-space: nowrap; }
th { color: var(--text-dim); font-family: var(--font, inherit); font-weight: var(--weight-medium); background: var(--surface); }
td.index, th.index { color: var(--text-faint); text-align: right; }
.lone { margin: 0; padding: var(--space-2) var(--space-3); border: 1px solid var(--border); border-radius: var(--radius); background: var(--code-bg); font: var(--text-xs)/1.6 var(--mono); overflow-wrap: anywhere; }
.lone .long { white-space: pre-wrap; }
/* on a phone a value wraps rather than be cut short */
@media (max-width: 759.98px) {
  .value { overflow: visible; white-space: normal; overflow-wrap: anywhere; }
  .key { max-width: 40%; }
}
/*
 * in a narrow place (a phone, a side panel's column) a value never shrinks to a word a line: when the key, a value
 * of at least 16 characters and the row's tools don't fit on one line, the value wraps under its key at full width
 */
.rows { container-type: inline-size; }
@container (max-width: 480px) {
  .line { flex-wrap: wrap; }
  .key { max-width: calc(100% - 40px); }
  .value { flex: 1 1 16ch; min-width: 16ch; overflow: visible; white-space: normal; overflow-wrap: anywhere; }
}
</style>
