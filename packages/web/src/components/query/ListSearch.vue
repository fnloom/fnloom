<script setup lang="ts">
/**
 * The search bar every searchable list has, the one layout standard: the search box (pills, suggestions, the filter
 * menu) taking the row, the sort button beside it always saying the sort, then whatever the page adds (a layout
 * switch), and the count at the right. No card around it. When the bar is narrow (a phone, a side panel) the box takes
 * its own row and the sort, the page's additions and the count (at the row's end) share the row under it. A session filter's pill shows
 * the chat's title, not its id. Mounted outside the app (no stores) it still searches, without the data's values and
 * names. The query is `v-model` (the page keeps it in the URL with `useListQuery`). When the hub's answer is `partial`
 * (it stopped at its scan bound), the count reads as a lower bound and a line under the bar says to narrow the filters.
 * A `ranked` list (its text is the hub's one search) is best first while text is searched, unless a sort is chosen.
 *
 * `compact` keeps it to one row however narrow (the chat list's toolbar): the page's `before` slot (New chat), the
 * `placeholder` as a small caption (the page's count, "15 chats"), a search icon and a filter icon, the sort as an icon
 * with the list's own `extra` choices in its menu, then the default slot. The box itself stays closed until asked for:
 * the search icon (or `focus()`, Ctrl+K in the chat) opens it over the row up to the sort, focused, so nothing below
 * moves; the filter icon opens it with its filter menu. Its × empties it and closes it; Escape, or leaving it, closes it
 * while it holds no search. A search in the query (typed, or from the URL) keeps it open. While a search is typed a line
 * under the bar says how many match.
 */
import { LIST_FIELDS, type ListName, type Sort } from '@fnloom/core';
import { computed, nextTick, ref, watch } from 'vue';
import { fieldsOf, formatFigure, valuesOf } from '../../state/query.ts';
import { useStoresIfAny } from '../../state/stores.ts';
import UiIcon from '../../ui/UiIcon.vue';
import UiSearch from '../../ui/UiSearch.vue';
import UiSort from '../../ui/UiSort.vue';
import type { SearchQuery, ValueNamer, ValueOption } from '../../ui/search.ts';
import type { MenuItem } from '../../ui/types.ts';

/** What best first is called in the sort button. */
const BEST_MATCH = 'Best match';

const props = withDefaults(defineProps<{
  list: ListName;
  /** What the list holds, for the box's name ("runs"). */
  label: string;
  placeholder?: string | undefined;
  /** How many rows are shown, and whether more are to come; no count when left out. */
  count?: number | undefined;
  more?: boolean;
  /** Leave the sort button out (a list sorted only one way). */
  noSort?: boolean;
  /** The hub stopped reading at its scan bound: more rows may match than it found. */
  partial?: boolean;
  /** Its text search ranks best first, the default sort while text is searched (a chosen sort still applies). */
  ranked?: boolean;
  /** One row, the sort as an icon (see above). */
  compact?: boolean;
  /** The list's own choices in the sort's menu (`UiSort`'s `extra`). */
  extra?: readonly MenuItem<string>[] | undefined;
}>(), { placeholder: undefined, count: undefined, more: false, noSort: false, partial: false, ranked: false, compact: false, extra: undefined });
const emit = defineEmits<{ extra: [value: string] }>();
const model = defineModel<SearchQuery>({ required: true });
defineSlots<{ default?: () => unknown; before?: () => unknown }>();
const box = ref<{ focus: () => void; clear: () => void; openFilters: () => void; busy: () => boolean } | null>(null);

const chat = useStoresIfAny()?.chat;
const fields = computed(() => fieldsOf(props.list));
const defaultSort = computed<readonly Sort[]>(() => LIST_FIELDS[props.list].defaultSort);
const name: ValueNamer = (field, value) => (field === 'session' && typeof value === 'string' ? chat?.titleOf(value) : undefined);
const values = computed(() => {
  if (chat === undefined) { return undefined; }
  const read = valuesOf(chat.listValues, props.list);
  return async (field: string, prefix: string): Promise<readonly ValueOption[]> =>
    (await read(field, prefix)).map((option) => ({ ...option, label: option.label ?? name(field, option.value) }));
});
const sort = computed({
  get: () => model.value.sort,
  set: (next: readonly Sort[] | undefined) => {
    const { sort: _old, ...rest } = model.value;
    model.value = next === undefined ? rest : { ...rest, sort: [...next] };
  },
});
/** The words for best first while the list is ranked by its text, else none. */
const rank = computed(() => (props.ranked && (model.value.text ?? '').trim() !== '' ? BEST_MATCH : undefined));
/** Whether a search is typed or filtered now (the compact bar then says how many match). */
const searching = computed(() => (model.value.text ?? '').trim() !== '' || (model.value.filters ?? []).length > 0);
const countText = computed(() => (props.count === undefined ? '' : `${props.count.toLocaleString()}${props.more || props.partial ? '+' : ''}`));

/** Compact: whether the box is open over the row (else the search icon stands for it). */
const open = ref(!props.compact || searching.value);
// a search arriving from elsewhere (the URL, a link) opens the box, so it is never hidden while it filters the list
watch(searching, (now) => { if (now) { open.value = true; } });
/** The row's part the open box covers (New chat to the filter icon), and the search icon focus returns to. */
const lead = ref<HTMLElement | null>(null);
const opener = ref<HTMLButtonElement | null>(null);

/** Open the box over the row and focus it; `filters` opens its filter menu too. */
async function openBox(filters = false): Promise<void> {
  open.value = true;
  await nextTick();
  box.value?.focus();
  if (filters) { box.value?.openFilters(); }
}
/** Close the box (compact only), focus back on the search icon when it had it. */
async function closeBox(refocus: boolean): Promise<void> {
  if (!props.compact) { return; }
  open.value = false;
  if (!refocus) { return; }
  await nextTick();
  opener.value?.focus();
}
/** The × : empty the box and close it. */
function clearAndClose(): void {
  box.value?.clear();
  void closeBox(true);
}
/** Whether the box holds nothing and no menu of its is open, so closing it loses nothing. */
const idle = (): boolean => !searching.value && !(box.value?.busy() ?? false);
/** Escape closes an idle box (after the box's own Escape, which closes its suggestions, had its turn). */
function onKey(event: KeyboardEvent): void {
  if (!props.compact || !open.value || event.key !== 'Escape' || event.defaultPrevented || !idle()) { return; }
  event.preventDefault();
  void closeBox(true);
}
/** Focus leaving the box (not into its own menus, which keep it busy) closes it while idle. */
function onFocusOut(event: FocusEvent): void {
  if (!props.compact || !open.value) { return; }
  if (event.relatedTarget instanceof Node && lead.value?.contains(event.relatedTarget) === true) { return; }
  setTimeout(() => {
    if (!open.value || (document.activeElement !== null && lead.value?.contains(document.activeElement) === true)) { return; }
    if (idle()) { void closeBox(false); }
  }, 0);
}
defineExpose({ focus: () => { if (props.compact) { void openBox(); } else { box.value?.focus(); } } });
</script>

<template>
  <div v-if="compact" class="list-search compact" :class="{ open }" data-testid="list-search">
    <div class="bar">
      <div ref="lead" class="lead" @focusout="onFocusOut" @keydown="onKey">
        <div v-if="$slots['before']" class="before"><slot name="before" /></div>
        <span class="caption" aria-hidden="true" data-testid="list-caption">{{ placeholder }}</span>
        <button
          ref="opener" type="button" class="tool" :aria-label="`Search ${label}`" :title="`Search ${label}`" :aria-expanded="open ? 'true' : 'false'"
          data-testid="search-open" @click="openBox()"
        >
          <UiIcon name="search" :size="16" />
        </button>
        <button type="button" class="tool" :aria-label="`Filter ${label}`" :title="`Filter ${label}`" data-testid="filter-open" @click="openBox(true)">
          <UiIcon name="filter" :size="16" />
        </button>
        <div v-if="open" class="overlay" data-testid="search-overlay">
          <UiSearch
            ref="box" v-model="model" :fields="fields" :label="`Search ${label}`" :format="formatFigure" :values="values" :name="name" :clearable="false"
            v-bind="placeholder === undefined ? {} : { placeholder }"
          />
          <button type="button" class="tool close" aria-label="Clear and close the search" title="Clear and close the search" data-testid="search-close" @click="clearAndClose">
            <UiIcon name="x" :size="16" />
          </button>
        </div>
      </div>
      <div class="side">
        <UiSort v-if="!noSort" v-model="sort" :fields="fields" :default-sort="defaultSort" :rank="rank" compact v-bind="extra === undefined ? {} : { extra }" @extra="emit('extra', $event)" />
        <div v-if="$slots['default']" class="extra"><slot /></div>
      </div>
    </div>
    <p v-if="searching && countText" class="matches" role="status" data-testid="list-count">Matching {{ label }}: {{ countText }}</p>
    <p v-if="partial" class="partial" role="status" data-testid="list-partial">
      <UiIcon name="info" :size="14" />More rows than scanned; narrow the filters.
    </p>
  </div>
  <div v-else class="list-search" data-testid="list-search">
    <div v-if="$slots['before']" class="before"><slot name="before" /></div>
    <UiSearch ref="box" v-model="model" :fields="fields" :label="`Search ${label}`" :format="formatFigure" :values="values" :name="name" v-bind="placeholder === undefined ? {} : { placeholder }" />
    <div class="side">
      <UiSort v-if="!noSort" v-model="sort" :fields="fields" :default-sort="defaultSort" :rank="rank" v-bind="extra === undefined ? {} : { extra }" @extra="emit('extra', $event)" />
      <div v-if="$slots['default']" class="extra"><slot /></div>
      <span v-if="countText" class="count" :aria-label="`${countText} ${label}`" data-testid="list-count">{{ countText }}</span>
    </div>
    <p v-if="partial" class="partial" role="status" data-testid="list-partial">
      <UiIcon name="info" :size="14" />More rows than scanned; narrow the filters.
    </p>
  </div>
</template>

<style scoped>
.list-search { display: flex; align-items: flex-start; flex-wrap: wrap; gap: var(--space-2); min-width: 0; container-type: inline-size; }
.side { display: flex; align-items: center; gap: var(--space-2); flex: 0 1 auto; min-width: 0; min-height: var(--control); margin-left: auto; }
.side :deep(.ui-menu-trigger) { min-width: 0; }
/* the page's additions stand as tall as the sort and in its type size, so the row's controls match */
.extra { display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-2); min-width: 0; }
.extra > :deep(*) { height: var(--control); font-size: var(--text-sm); }
/* narrow: the box takes the row; under it one row holds the sort, the page's additions and the count, side by side */
@container (max-width: 559px) {
  .list-search > :first-child { flex-basis: 100%; }
  .side { flex: 1 1 100%; margin-left: 0; }
  .count { min-width: 0; text-align: left; }
}
/* compact: one row, New chat, the caption taking what the icons leave, the icons; the open box covers it up to the sort */
.list-search.compact { display: grid; gap: var(--space-1); }
.bar { display: flex; align-items: center; gap: var(--space-1); min-width: 0; }
.lead { position: relative; display: flex; align-items: center; gap: var(--space-1); flex: 1 1 auto; min-width: 0; }
.before { display: flex; flex: none; }
.compact .before :deep(.ui-button) { height: var(--control); padding: 0 var(--space-3); }
/* a narrow column (the desktop chat list): a cut-off "1…" says nothing, so the caption steps aside */
@container (max-width: 340px) { .compact .caption { display: none; } }
.caption { flex: 1 1 auto; min-width: 0; padding: 0 var(--space-1); overflow: hidden; color: var(--text-faint); font-size: var(--text-xs); text-overflow: ellipsis; white-space: nowrap; }
.tool {
  display: grid; place-items: center; flex: none; width: var(--control); height: var(--control); padding: 0; border: 1px solid var(--border); border-radius: var(--radius);
  background: var(--surface); color: var(--text-dim);
}
.tool:hover { border-color: var(--text-faint); color: var(--text); }
.tool:focus-visible { outline: none; box-shadow: var(--ring); }
/* open, what the box covers keeps its room (nothing moves) but can't be seen, tapped or tabbed to */
.open .lead > :not(.overlay) { visibility: hidden; }
.overlay { position: absolute; inset: 0 0 auto; z-index: 1; display: flex; align-items: flex-start; gap: var(--space-1); animation: search-open var(--fast) var(--ease); }
.overlay > :deep(.ui-search) { flex: 1 1 0; min-width: 0; }
.overlay .close { border-color: transparent; background: transparent; }
@keyframes search-open { from { opacity: 0; clip-path: inset(0 0 0 60%); } to { opacity: 1; clip-path: inset(0); } }
.compact > .bar > .side { flex: none; gap: var(--space-1); margin-left: 0; }
.compact .side :deep(.ui-sort.compact), .compact .side :deep(.ui-icon-button) { width: var(--control); height: var(--control); padding: 0; }
.compact .overlay :deep(.text), .compact .overlay :deep(.text.typing) { min-width: 3rem; text-overflow: ellipsis; }
.matches { flex-basis: 100%; margin: 0; color: var(--text-dim); font-size: var(--text-xs); }
.partial { display: flex; flex-basis: 100%; align-items: center; gap: var(--space-1); margin: 0; color: var(--text-dim); font-size: var(--text-xs); }
.count { min-width: 2ch; color: var(--text-faint); font-size: var(--text-sm); font-variant-numeric: tabular-nums; text-align: right; }
</style>
