<script setup lang="ts" generic="T">
/**
 * A list a config holds as rows to add, remove and reorder (folders, hosts, MCP servers): each row drawn by the `item`
 * slot (`{ item, index, update }`; `update(next)` replaces the row), a new one made by `make` and added at the end,
 * and `empty` (or `emptyText`) when there are none. `v-model:items` is the list.
 */
import { useConfigParts } from './config-parts.ts';

const props = withDefaults(defineProps<{
  make: () => T; addLabel?: string; emptyText?: string; itemName?: ((item: T, index: number) => string) | undefined; max?: number | undefined; reorder?: boolean; testid?: string;
}>(), { addLabel: 'Add', emptyText: 'None yet.', itemName: undefined, max: undefined, reorder: true, testid: 'config-list' });
const items = defineModel<readonly T[]>('items', { required: true });
defineSlots<{ item(scope: { item: T; index: number; update: (next: T) => void }): unknown; empty?(): unknown; head?(scope: { item: T; index: number }): unknown }>();
const { Button, IconButton } = useConfigParts();

const nameOf = (item: T, index: number): string => props.itemName?.(item, index) ?? `row ${String(index + 1)}`;
function update(index: number, next: T): void {
  items.value = items.value.map((item, at) => (at === index ? next : item));
}
function remove(index: number): void {
  items.value = items.value.filter((_, at) => at !== index);
}
function move(index: number, by: -1 | 1): void {
  const to = index + by;
  if (to < 0 || to >= items.value.length) { return; }
  const next = [...items.value];
  const [moved] = next.splice(index, 1);
  if (moved !== undefined) { next.splice(to, 0, moved); }
  items.value = next;
}
function add(): void {
  items.value = [...items.value, props.make()];
}
</script>

<template>
  <div class="config-list" :data-testid="testid">
    <ol v-if="items.length > 0" class="rows">
      <li v-for="(item, index) in items" :key="index" class="row" data-testid="config-list-row">
        <div class="bar">
          <span class="head"><slot name="head" :item="item" :index="index">{{ nameOf(item, index) }}</slot></span>
          <span class="tools">
            <template v-if="reorder && items.length > 1">
              <component :is="IconButton" icon="arrow-up" size="sm" :label="`Move ${nameOf(item, index)} up`" :disabled="index === 0" @click="move(index, -1)" />
              <component :is="IconButton" icon="chevron-down" size="sm" :label="`Move ${nameOf(item, index)} down`" :disabled="index === items.length - 1" @click="move(index, 1)" />
            </template>
            <component :is="IconButton" icon="trash" size="sm" :label="`Remove ${nameOf(item, index)}`" data-testid="config-list-remove" @click="remove(index)" />
          </span>
        </div>
        <div class="body"><slot name="item" :item="item" :index="index" :update="(next: T) => update(index, next)" /></div>
      </li>
    </ol>
    <div v-else class="empty"><slot name="empty"><p class="none">{{ emptyText }}</p></slot></div>
    <component :is="Button" v-if="max === undefined || items.length < max" class="add" variant="secondary" size="sm" icon="plus" data-testid="config-list-add" @click="add">{{ addLabel }}</component>
  </div>
</template>

<style scoped>
/* a row never grows past the page: a long name in its head is cut with an ellipsis instead (minmax(0, 1fr) columns) */
.config-list { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-3); min-width: 0; }
.rows { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-3); min-width: 0; margin: 0; padding: 0; list-style: none; }
.row { display: grid; grid-template-columns: minmax(0, 1fr); min-width: 0; border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface-2); }
.bar { display: flex; min-width: 0; align-items: center; justify-content: space-between; gap: var(--space-2); padding: var(--space-2) var(--space-2) var(--space-2) var(--space-3); border-bottom: 1px solid var(--border); }
.head { flex: 1 1 auto; min-width: 0; overflow: hidden; font-weight: var(--weight-medium); text-overflow: ellipsis; white-space: nowrap; }
.tools { display: flex; flex: none; gap: 2px; }
.body { display: grid; gap: var(--space-3); min-width: 0; padding: var(--space-3); }
.none { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.add { justify-self: start; }
</style>
