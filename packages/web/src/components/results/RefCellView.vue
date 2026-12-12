<script setup lang="ts">
/**
 * A declared ref's cell (`RecordStorage.refs`): each thing it names by its name (the table's `titles`, else its id), a
 * record of a stored type the reader sees as a link to it on the Data page (`/data/<system>/<Type>/<id>`). Outside the
 * app's router (a part mounted alone) the names show without links. A click on a link never opens the row.
 */
import { inject } from 'vue';
import { routerKey } from 'vue-router';
import { links } from '../../app/routes.ts';
import type { RefCell } from './table.ts';

defineProps<{ cells: readonly RefCell[] }>();

const router = inject(routerKey, undefined);
/** Where a record opens, when the app's router is there. */
const hrefOf = (cell: RefCell): string | undefined => (cell.record === undefined || router === undefined ? undefined : router.resolve(links.dataType(cell.record.type, {}, cell.record.id)).href);

function open(cell: RefCell, event: MouseEvent): void {
  if (cell.record === undefined || router === undefined || event.metaKey || event.ctrlKey || event.shiftKey) { return; }
  event.preventDefault();
  void router.push(links.dataType(cell.record.type, {}, cell.record.id));
}
</script>

<template>
  <span class="refs" data-testid="result-ref-cell">
    <template v-for="(cell, i) in cells" :key="cell.id">
      <a v-if="hrefOf(cell)" :href="hrefOf(cell)" class="ref" :title="cell.id" data-testid="result-ref-link" @click.stop="open(cell, $event)">{{ cell.label }}</a>
      <span v-else class="ref plain" :title="cell.id" data-testid="result-ref-name">{{ cell.label }}</span><span v-if="i < cells.length - 1" class="sep">, </span>
    </template>
  </span>
</template>

<style scoped>
.refs { display: block; max-width: 320px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ref { color: var(--accent); text-decoration: none; }
.ref:hover { text-decoration: underline; }
.ref.plain { color: var(--text); }
.sep { color: var(--text-dim); }
</style>
