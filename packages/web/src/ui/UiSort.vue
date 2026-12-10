<script setup lang="ts">
/**
 * The sort button beside a search box, always saying how the list is sorted ("Started, newest first"). Its menu lists
 * every sortable field; picking the current one turns its direction round, another starts in its natural direction.
 * With no sort of its own the list's default applies and is shown. A list searched by rank (`rank`, while text is
 * searched) is best first by default: the button says so ("Best match"), and the menu offers it back first.
 *
 * `compact` draws the button as an icon only (the sort in its tooltip and name), for a toolbar with no room for words;
 * `extra` adds the list's own choices under the sort (the chat list's "Show archived chats"), emitted as `extra`.
 */
import type { Sort } from '@fnloom/core';
import { computed } from 'vue';
import UiIcon from './UiIcon.vue';
import UiMenu from './UiMenu.vue';
import { sortText, withSort, type SearchFields } from './search.ts';
import type { MenuItem } from './types.ts';

const props = defineProps<{
  fields: SearchFields;
  /** The sort the list gets with none chosen. */
  defaultSort: readonly Sort[];
  /** The words for best first, when the list is ranked by its search now (its default then, in place of `defaultSort`). */
  rank?: string | undefined;
  /** Draw the button as an icon only. */
  compact?: boolean;
  /** The list's own choices, under the sort fields after a line; choosing one emits `extra`. */
  extra?: readonly MenuItem<string>[];
}>();
const emit = defineEmits<{ extra: [value: string] }>();
/** The menu value of best first (no field is named this). */
const RANK = ' rank';
/** What the list's own choices' menu values start with (no field starts so). */
const EXTRA = ' extra:';
const model = defineModel<readonly Sort[] | undefined>({ required: true });

const chosen = computed(() => (model.value !== undefined && model.value.length > 0 ? model.value : undefined));
const applied = computed(() => chosen.value ?? (props.rank === undefined ? props.defaultSort : []));
const current = computed(() => applied.value[0]);
const items = computed<MenuItem<string>[]>(() => [
  ...(props.rank === undefined ? [] : [{ value: RANK, label: props.rank, ...(chosen.value === undefined ? { icon: 'check' as const } : {}) }]),
  ...Object.entries(props.fields).filter(([, decl]) => decl.sortable).map(([key, decl]) => ({
    value: key,
    label: decl.label,
    ...(current.value?.field === key ? { icon: current.value.dir === 'asc' ? 'chevron-up' as const : 'chevron-down' as const, hint: 'reverse' } : {}),
  })),
  ...(props.extra === undefined || props.extra.length === 0 ? [] : [{ kind: 'separator' as const }, ...props.extra.map((item) => (item.kind === 'separator' ? item : { ...item, value: EXTRA + item.value }))]),
]);
const words = computed(() => (current.value === undefined ? props.rank ?? 'Sort' : sortText(props.fields, current.value)));

function pick(field: string): void {
  if (field.startsWith(EXTRA)) { emit('extra', field.slice(EXTRA.length)); return; }
  if (field === RANK) { model.value = undefined; return; }
  const next = withSort(props.fields, applied.value, field);
  // ranked, every field is a choice of its own; else the default is no choice at all
  const same = props.rank === undefined && JSON.stringify(next) === JSON.stringify(props.defaultSort);
  model.value = same ? undefined : next;
}
</script>

<template>
  <UiMenu :items="items" :label="extra === undefined ? 'Sort by' : 'Sort and show'" @select="pick">
    <template #trigger="{ toggle, attrs }">
      <button type="button" class="ui-sort" :class="{ compact }" v-bind="attrs" :aria-label="`Sorted by ${words}. Change the sort`" :title="`Sorted by ${words}`" data-testid="sort" @click="toggle">
        <UiIcon name="sort" :size="16" class="icon" />
        <span v-if="!compact" class="words">{{ words }}</span>
      </button>
    </template>
  </UiMenu>
</template>

<style scoped>
.ui-sort {
  display: inline-flex; align-items: center; gap: var(--space-2); max-width: 100%; height: var(--control); padding: 0 var(--space-3);
  border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface); color: var(--text-dim); font: inherit; font-size: var(--text-sm); white-space: nowrap;
}
.ui-sort:hover { border-color: var(--text-faint); color: var(--text); }
.ui-sort:focus-visible { outline: none; box-shadow: var(--ring); }
.ui-sort.compact { justify-content: center; width: var(--control); padding: 0; }
.icon { flex: none; }
.words { overflow: hidden; text-overflow: ellipsis; }
</style>
