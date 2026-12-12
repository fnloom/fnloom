<script setup lang="ts">
/**
 * The pages' filter bar, laid out as the app's list search bar: the words box taking the row, the board and the
 * Filters button (with how many are set) beside it, then what the page adds (the list's sort, the board's columns and
 * lanes, the graph's links) and the count at the end. On a phone it is one row: the words box (saying how many
 * tasks) and Filters, with the board and the page's own choices at the top of the Filters sheet (the slot's `sheet`
 * says where it is drawn). Set filters show as pills under it, each with ×. Everything is in the URL (`filters.ts`):
 * the bar writes the page's query, and the page reads it back.
 */
import { computed, ref, useSlots, watch } from 'vue';
import { ASSIGNEE_KINDS, PRIORITIES, subStatusGroups, subStatusKey, TASK_STATES, type Priority, type TaskState } from '../../shared/index.ts';
import { useTasks } from '../context.ts';
import { assigneeOf, assigneeText, DUE_LABELS, DUE_PRESETS, filterCount, filtersOf, pillsOf, queryOf, type TaskFilters } from '../logic/filters.ts';
import { ASSIGNEE_KIND_LABELS } from '../logic/format.ts';
import { useWidth } from '../size.ts';

const props = defineProps<{ count?: string | undefined; noBoard?: boolean; viewCount?: number }>();
defineSlots<{ default?: (scope: { sheet: boolean }) => unknown }>();
const slots = useSlots();
const root = ref<HTMLElement | null>(null);
const { narrow } = useWidth(root);
const { host, setup } = useTasks();
const { Input, Select, Button, Dialog, Icon } = host.components;

const filters = computed(() => filtersOf(host.query.values));
const set = (patch: Record<string, string | undefined>) => { host.query.set({ ...patch, page: undefined }); };
const change = (next: Partial<TaskFilters>) => { set(queryOf({ ...filters.value, ...next })); };

// the words are written to the URL once the person pauses typing
const words = ref(filters.value.text ?? '');
watch(() => filters.value.text, (text) => { if ((text ?? '') !== words.value.trim()) { words.value = text ?? ''; } });
let typing: ReturnType<typeof setTimeout> | undefined;
watch(words, (text) => { clearTimeout(typing); typing = setTimeout(() => { if (text.trim() !== (filters.value.text ?? '')) { set({ q: text.trim() === '' ? undefined : text.trim() }); } }, 350); });

const boards = computed(() => [{ value: '', label: 'Every board' }, ...setup.boards.value.map((b) => ({ value: b.id, label: b.value.name }))]);
const pills = computed(() => pillsOf(filters.value, { board: setup.boardName, type: setup.typeName, category: setup.categoryName, state: setup.stateLabel, priority: (p) => setup.look('priority', p).label }));
/** The sub-statuses the config lists, once per text (the same text under two states is one choice). */
const subStatuses = computed(() => subStatusGroups(setup.styles.value).filter((g) => g.key !== ''));
const hasSub = (label: string) => filters.value.subStatuses.some((t) => subStatusKey(t) === subStatusKey(label));
const toggleSub = (label: string) => { change({ subStatuses: hasSub(label) ? filters.value.subStatuses.filter((t) => subStatusKey(t) !== subStatusKey(label)) : [...filters.value.subStatuses, label] }); };
const opened = ref(false);
const howMany = computed(() => filterCount(filters.value));
/** On a phone the button also counts the page's own choices that are set (lanes, links shown). */
const badge = computed(() => howMany.value + (narrow.value ? props.viewCount ?? 0 : 0));
const searchHint = computed(() => (narrow.value && props.count ? `Search ${props.count}` : 'Search tasks'));

const toggle = <T extends string>(list: readonly T[], value: T): T[] => (list.includes(value) ? list.filter((v) => v !== value) : [...list, value]);
const assignees = computed(() => [
  { value: '', label: 'Anyone' }, { value: 'me', label: 'Me' }, { value: 'none', label: 'Nobody' },
  ...ASSIGNEE_KINDS.map((k) => ({ value: k, label: `Any ${ASSIGNEE_KIND_LABELS[k].toLowerCase()}` })),
  ...setup.players.value.map((p) => ({ value: `player:${p.id}`, label: p.value.name })),
]);
const dues = [{ value: '', label: 'Any time' }, ...DUE_PRESETS.map((d) => ({ value: d, label: DUE_LABELS[d] }))];
const flags = (yes: string, no: string) => [{ value: '', label: 'Either' }, { value: 'yes', label: yes }, { value: 'no', label: no }];
const flagValue = (flag: boolean | undefined) => (flag === undefined ? '' : flag ? 'yes' : 'no');
const flagOf = (value: string) => (value === 'yes' ? true : value === 'no' ? false : undefined);
/** A date input's day, or undefined when it was emptied. */
const dayOf = (event: Event): string | undefined => (event.target instanceof HTMLInputElement && event.target.value !== '' ? event.target.value : undefined);
const color = (key: string) => setup.category(key)?.color ?? 'var(--text-faint)';
</script>

<template>
  <div ref="root" class="filter-bar" :class="{ narrow }" data-testid="tasks-filter-bar">
    <div class="row">
      <component :is="Input" v-model="words" class="words" type="search" label="Search tasks" hide-label :placeholder="searchHint" icon="search" clearable size="sm" data-testid="tasks-search" />
      <div class="tools">
        <component :is="Select" v-if="!noBoard && !narrow" :model-value="filters.board ?? ''" :options="boards" label="Board" hide-label size="sm" data-testid="tasks-board" @update:model-value="(v: string) => change({ board: v === '' ? undefined : v })" />
        <component :is="Button" variant="secondary" size="sm" icon="filter" :aria-label="badge > 0 ? `Filters, ${badge} set` : 'Filters'" data-testid="tasks-filters" @click="opened = true">Filters<span v-if="badge > 0" class="n">{{ badge }}</span></component>
        <slot v-if="!narrow" :sheet="false" />
        <span v-if="count && !narrow" class="count" data-testid="tasks-count">{{ count }}</span>
      </div>
    </div>
    <ul v-if="pills.length > 0" class="pills" aria-label="Filters set">
      <li v-for="pill in pills" :key="pill.key">
        <button type="button" class="pill" :data-testid="`pill-${pill.key}`" :aria-label="`Remove ${pill.label}`" @click="set(pill.clear)">{{ pill.label }} <component :is="Icon" name="x" :size="12" /></button>
      </li>
      <li><button type="button" class="pill clear" @click="set(Object.fromEntries(pills.flatMap((p) => Object.keys(p.clear)).map((k) => [k, undefined])))">Clear all</button></li>
    </ul>
    <component :is="Dialog" v-model:open="opened" title="Filters" data-testid="tasks-filters-dialog">
      <div class="panel">
        <div v-if="narrow && (!noBoard || slots['default'])" class="view-tools" data-testid="tasks-view-tools">
          <component :is="Select" v-if="!noBoard" :model-value="filters.board ?? ''" :options="boards" label="Board" data-testid="tasks-board" @update:model-value="(v: string) => change({ board: v === '' ? undefined : v })" />
          <slot :sheet="true" />
        </div>
        <p v-if="narrow && count" class="sheet-count" data-testid="tasks-count">{{ count }}</p>
        <fieldset>
          <legend>State</legend>
          <div class="chips">
            <button v-for="state in TASK_STATES" :key="state" type="button" class="chip" :aria-pressed="filters.states.includes(state)" @click="change({ states: toggle<TaskState>(filters.states, state) })">{{ setup.stateLabel(state) }}</button>
          </div>
        </fieldset>
        <fieldset v-if="subStatuses.length > 0" data-testid="filter-sub-statuses">
          <legend>Sub-status</legend>
          <div class="chips">
            <button v-for="g in subStatuses" :key="g.key" type="button" class="chip" :aria-pressed="hasSub(g.label)" @click="toggleSub(g.label)"><span class="dot" :style="{ background: setup.look('subStatus', g.label).color }" />{{ g.label }}</button>
          </div>
        </fieldset>
        <component :is="Select" :model-value="assigneeText(filters.assignee) ?? ''" :options="assignees" label="Assigned to" @update:model-value="(v: string) => change({ assignee: assigneeOf(v) })" />
        <fieldset v-if="setup.types.value.length > 0">
          <legend>Type</legend>
          <div class="chips">
            <button v-for="t in setup.types.value" :key="t.id" type="button" class="chip" :aria-pressed="filters.types.includes(t.value.key)" @click="change({ types: toggle(filters.types, t.value.key) })">{{ t.value.label }}</button>
          </div>
        </fieldset>
        <fieldset v-if="setup.categories.value.length > 0">
          <legend>Category</legend>
          <div class="chips">
            <button v-for="c in setup.categories.value" :key="c.id" type="button" class="chip" :aria-pressed="filters.categories.includes(c.value.key)" @click="change({ categories: toggle(filters.categories, c.value.key) })"><span class="dot" :style="{ background: color(c.value.key) }" />{{ c.value.label }}</button>
          </div>
        </fieldset>
        <fieldset>
          <legend>Priority</legend>
          <div class="chips">
            <button v-for="p in PRIORITIES" :key="p" type="button" class="chip" :aria-pressed="filters.priorities.includes(p)" @click="change({ priorities: toggle<Priority>(filters.priorities, p) })">{{ setup.look('priority', p).label }}</button>
          </div>
        </fieldset>
        <component :is="Select" :model-value="filters.due ?? ''" :options="dues" label="Due" @update:model-value="(v: string) => change({ due: DUE_PRESETS.find((d) => d === v) })" />
        <div v-if="filters.due === 'range'" class="range">
          <label>From <input type="date" :value="filters.from ?? ''" @change="(e) => change({ from: dayOf(e) })"></label>
          <label>To <input type="date" :value="filters.to ?? ''" @change="(e) => change({ to: dayOf(e) })"></label>
        </div>
        <div class="flags">
          <component :is="Select" :model-value="flagValue(filters.ready)" :options="flags('Ready', 'Not ready')" label="Ready now" @update:model-value="(v: string) => change({ ready: flagOf(v) })" />
          <component :is="Select" :model-value="flagValue(filters.blocked)" :options="flags('Blocked', 'Not blocked')" label="Blocked" @update:model-value="(v: string) => change({ blocked: flagOf(v) })" />
          <component :is="Select" :model-value="flagValue(filters.critical)" :options="flags('On it', 'Off it')" label="Critical path" @update:model-value="(v: string) => change({ critical: flagOf(v) })" />
        </div>
      </div>
      <template #footer>
        <component :is="Button" variant="primary" @click="opened = false">Done</component>
      </template>
    </component>
  </div>
</template>

<style scoped>
.filter-bar { display: grid; gap: var(--space-2); min-width: 0; }
.filter-bar.narrow .row { flex-wrap: nowrap; }
.filter-bar.narrow .words { flex: 1 1 auto; }
.filter-bar.narrow .tools { flex: 0 0 auto; }
.view-tools { display: grid; gap: var(--space-2); padding-bottom: var(--space-3); border-bottom: 1px solid var(--border); }
.sheet-count { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.row { display: flex; flex-wrap: wrap; gap: var(--space-2); align-items: center; min-width: 0; }
.words { flex: 1 1 16rem; min-width: 0; }
.tools { display: flex; flex-wrap: wrap; gap: var(--space-2); align-items: center; flex: 0 1 auto; min-width: 0; }
.tools :deep(select) { max-width: 12rem; }
.count { margin-inline-start: auto; color: var(--text-dim); font-size: var(--text-sm); white-space: nowrap; }
.n { margin-inline-start: var(--space-1); padding: 0 6px; border-radius: var(--radius-full); background: var(--accent-soft); color: var(--accent); font-size: var(--text-xs); }
.pills { display: flex; flex-wrap: wrap; gap: var(--space-1); margin: 0; padding: 0; list-style: none; }
.pill { display: inline-flex; align-items: center; gap: 4px; max-width: 100%; padding: 2px 8px; border: 1px solid var(--border); border-radius: var(--radius-full); background: var(--surface-2); color: var(--text); font: inherit; font-size: var(--text-sm); cursor: pointer; overflow-wrap: anywhere; text-align: start; }
.pill:hover { border-color: var(--border-strong); }
.pill.clear { background: none; border-color: transparent; color: var(--text-dim); }
.panel { display: grid; gap: var(--space-3); }
fieldset { border: 0; margin: 0; padding: 0; min-width: 0; }
legend { padding: 0; margin-bottom: var(--space-1); font-size: var(--text-sm); color: var(--text-dim); }
.chips { display: flex; flex-wrap: wrap; gap: var(--space-1); }
.chip { display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px; border: 1px solid var(--border); border-radius: var(--radius-full); background: var(--surface); color: var(--text); font: inherit; font-size: var(--text-sm); cursor: pointer; }
.chip[aria-pressed='true'] { border-color: var(--accent); background: var(--accent-soft); color: var(--accent); }
.dot { width: 8px; height: 8px; border-radius: 50%; }
.range { display: flex; flex-wrap: wrap; gap: var(--space-2); }
.range label { display: grid; gap: 2px; font-size: var(--text-sm); color: var(--text-dim); }
.range input { padding: 6px 8px; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--surface); color: var(--text); font: inherit; }
.flags { display: grid; grid-template-columns: repeat(auto-fit, minmax(9rem, 1fr)); gap: var(--space-2); }
</style>
