<script setup lang="ts">
/**
 * The Context page's group tree: every group the person can see, sub-groups
 * under their parents (folded and unfolded here), each with how many items live in it, how many proposals wait for
 * the person there, and their level (view, add, manage). Choosing a group filters the list to it (`select`, '' for
 * every group); a group the person manages offers its settings (`manage`), and "New" adds one under the chosen
 * group when they manage it. A group turned off (or under one) says "Off"; a removed system's group says "Gone". An admin (`topLevel`) also gets "New top-level group" under the tree (`add` with no parent).
 */
import type { ContextGroupId, ContextGroupView } from '@fnloom/core';
import { computed, ref } from 'vue';
import { UiBadge, UiButton, UiIcon } from '../../ui/index.ts';
import { groupRows, LEVEL_WORDS } from '../logic/groups.ts';

const props = withDefaults(defineProps<{
  groups: readonly ContextGroupView[];
  /** The chosen group; '' for every group. */
  selected: string;
  loading?: boolean;
  problem?: string;
  /** Whether the person may add a top-level group (admins). */
  topLevel?: boolean;
  /** Show Plans beside Every group (`plans` when chosen; `selected` is `#plans` while it shows). */
  plans?: boolean;
}>(), { loading: false, problem: '', topLevel: false, plans: false });
const emit = defineEmits<{ select: [group: string]; manage: [group: ContextGroupId]; add: [parent: ContextGroupId | undefined]; plans: [] }>();

const folded = ref<ReadonlySet<ContextGroupId>>(new Set());
const rows = computed(() => groupRows(props.groups, folded.value));
const chosen = computed(() => props.groups.find((group) => group.id === props.selected));

function fold(id: ContextGroupId): void {
  const next = new Set(folded.value);
  if (next.has(id)) { next.delete(id); } else { next.add(id); }
  folded.value = next;
}
</script>

<template>
  <nav class="tree" aria-label="Context groups" data-testid="group-tree">
    <div class="head">
      <span class="title">Groups</span>
      <UiButton
        v-if="chosen?.level === 'manage'" size="sm" variant="ghost" icon="plus" data-testid="group-add"
        :title="`New group under ${chosen.name}`" @click="emit('add', chosen.id)"
      >
        New
      </UiButton>
    </div>
    <button type="button" class="row all" :class="{ on: selected === '' }" data-testid="group-all" @click="emit('select', '')">
      <UiIcon name="layers" :size="14" /><span class="name">Every group</span>
    </button>
    <button v-if="plans" type="button" class="row all" :class="{ on: selected === '#plans' }" data-testid="group-plans" @click="emit('plans')">
      <UiIcon name="tree" :size="14" /><span class="name">Plans</span>
    </button>
    <p v-if="problem !== ''" class="problem" role="alert">{{ problem }}</p>
    <p v-else-if="loading && groups.length === 0" class="dim">Loading…</p>
    <ul class="rows">
      <li v-for="row in rows" :key="row.group.id" :style="{ paddingLeft: `${row.depth * 14}px` }">
        <div class="row" :class="{ on: selected === row.group.id }" data-testid="group-row" :data-group="row.group.id" :data-level="row.group.level">
          <button
            v-if="row.children > 0" type="button" class="fold" :aria-expanded="!row.folded" :aria-label="`${row.folded ? 'Unfold' : 'Fold'} ${row.group.name}`"
            data-testid="group-fold" @click="fold(row.group.id)"
          >
            <UiIcon :name="row.folded ? 'chevron-right' : 'chevron-down'" :size="12" />
          </button>
          <span v-else class="fold-space" />
          <button type="button" class="pick" :title="row.group.about ?? LEVEL_WORDS[row.group.level].about" data-testid="group-pick" @click="emit('select', row.group.id)">
            <span class="name">{{ row.group.name }}</span>
            <span v-if="row.group.proposals > 0" class="waiting" :title="`${row.group.proposals} proposals wait for you`" data-testid="group-proposals">{{ row.group.proposals }}</span>
            <span class="count">{{ row.group.items }}</span>
          </button>
          <UiBadge v-if="row.group.off === true || row.group.offAbove !== undefined" tone="warn" class="level" :title="row.group.off === true ? 'Turned off: nothing in it reaches chats or searches' : `Off with ${row.group.offAbove ?? ''}`" data-testid="group-off">Off</UiBadge>
          <UiBadge v-if="row.group.orphaned === true" tone="neutral" class="level" title="Its system is no longer installed" data-testid="group-orphaned-badge">Gone</UiBadge>
          <UiBadge v-if="row.group.level !== 'view'" :tone="row.group.level === 'manage' ? 'accent' : 'neutral'" class="level">{{ LEVEL_WORDS[row.group.level].label }}</UiBadge>
          <button
            v-if="row.group.level === 'manage'" type="button" class="gear" :aria-label="`Settings of ${row.group.name}`" data-testid="group-manage"
            @click="emit('manage', row.group.id)"
          >
            <UiIcon name="settings" :size="13" />
          </button>
        </div>
      </li>
    </ul>
    <UiButton
      v-if="topLevel" class="add-top" size="sm" variant="ghost" icon="plus" data-testid="group-add-top"
      title="A new group at the top of the tree, beside Shared and Documents" @click="emit('add', undefined)"
    >
      New top-level group
    </UiButton>
  </nav>
</template>

<style scoped>
.tree { display: grid; grid-template-columns: minmax(0, 1fr); align-content: start; gap: var(--space-1); min-width: 0; overflow: hidden; padding: var(--space-2); border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); }
.head { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); padding: 0 var(--space-1); }
.title { color: var(--text-dim); font-size: var(--text-xs); font-weight: var(--weight-medium); text-transform: uppercase; letter-spacing: 0.04em; }
.rows { display: grid; grid-template-columns: minmax(0, 1fr); gap: 1px; margin: 0; padding: 0; list-style: none; }
.rows > li { min-width: 0; }
.row { display: flex; align-items: center; gap: 4px; min-width: 0; border-radius: var(--radius); }
.row.on, .row:hover { background: var(--surface-2); }
.row.on .name { color: var(--accent); font-weight: var(--weight-medium); }
.all { width: 100%; padding: 4px var(--space-2); border: 0; background: none; color: var(--text); font-size: var(--text-sm); text-align: left; cursor: pointer; }
.fold, .gear { display: grid; place-items: center; width: 20px; height: 22px; padding: 0; border: 0; border-radius: 4px; background: none; color: var(--text-faint); cursor: pointer; }
.fold-space { width: 20px; flex: none; }
.gear:hover, .fold:hover { color: var(--text); }
.pick { display: flex; flex: 1; align-items: center; gap: var(--space-2); min-width: 0; padding: 4px 2px; border: 0; background: none; color: var(--text); font-size: var(--text-sm); text-align: left; cursor: pointer; }
.name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.count { color: var(--text-faint); font-size: var(--text-xs); }
.waiting { min-width: 18px; padding: 0 5px; border-radius: var(--radius-full); background: var(--accent); color: var(--on-accent, white); font-size: var(--text-xs); text-align: center; }
.level { flex: none; }
.add-top { justify-self: start; margin-top: var(--space-1); color: var(--text-dim); }
.problem { margin: 0; color: var(--danger); font-size: var(--text-sm); }
.dim { margin: 0; color: var(--text-faint); font-size: var(--text-sm); }
</style>
