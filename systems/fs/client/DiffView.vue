<script setup lang="ts">
/**
 * The diff attachment: a file's change, from its text before and after, drawn by `DiffBody` (folds, line numbers,
 * wrapping). Just the lines: the card around it (the chat's attachment card) says which file, how many lines were added
 * and removed, and offers "Open in files", so none of that is said twice.
 */
import type { AttachmentViewOf } from '@fnloom/sdk';
import { computed } from 'vue';
import type { fs } from '../shared/index.ts';
import DiffBody from './DiffBody.vue';
import { diffBlocks, diffLines } from './diff.ts';

const view = defineProps<AttachmentViewOf<typeof fs, 'diff'>>();

/** Unchanged lines kept around each change. */
const CONTEXT = 3;

const lines = computed(() => diffLines(view.data.before, view.data.after));
const blocks = computed(() => diffBlocks(lines.value, CONTEXT));
/** The file's name, for screen readers. */
const name = computed(() => view.data.path.split(/[\\/]/).pop() ?? view.data.path);
</script>

<template>
  <figure class="diff">
    <div v-if="lines.length === 0" class="empty">The file is empty.</div>
    <DiffBody v-else :blocks="blocks" :label="`Changes to ${name}`" />
  </figure>
</template>

<style scoped>
.diff {
  margin: 0;
  min-width: 0;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--surface);
  overflow: hidden;
}
.empty { padding: var(--space-3); color: var(--text-dim); font-size: var(--text-sm); }
</style>
