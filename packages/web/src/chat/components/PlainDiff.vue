<script setup lang="ts">
/**
 * A change drawn by the chat itself, when no system renderer can draw it: the changed lines of a file with three
 * unchanged lines around each, and the unchanged runs between them counted.
 */
import { computed } from 'vue';
import { plainBlocks, plainDiff, type ChangeData } from '../logic/plain-diff.ts';

const props = defineProps<{ change: ChangeData }>();

const blocks = computed(() => plainBlocks(plainDiff(props.change.before, props.change.after)));
const sign = { same: ' ', added: '+', removed: '−' } as const;
</script>

<template>
  <div class="plain-diff" data-testid="plain-diff" role="group" :aria-label="change.path === undefined ? 'Changes' : `Changes to ${change.path}`">
    <p v-if="blocks.length === 0" class="empty">No lines changed.</p>
    <template v-for="(block, i) in blocks" :key="i">
      <div v-if="block.kind === 'gap'" class="gap">{{ block.count }} unchanged {{ block.count === 1 ? 'line' : 'lines' }}</div>
      <template v-else>
        <div v-for="(line, j) in block.lines" :key="j" class="line" :class="line.kind"><span class="sign">{{ sign[line.kind] }}</span><span class="text">{{ line.text }}</span></div>
      </template>
    </template>
  </div>
</template>

<style scoped>
.plain-diff { max-height: 420px; overflow: auto; overscroll-behavior: contain; border-radius: var(--radius-sm); background: var(--code-bg); font: var(--text-xs)/1.6 var(--mono); }
.line { display: flex; min-width: 0; }
.sign { flex: none; width: 1.5em; text-align: center; user-select: none; color: var(--text-faint); }
.text { flex: 1; min-width: 0; padding-right: var(--space-2); white-space: pre-wrap; overflow-wrap: anywhere; tab-size: 4; }
.added { background: var(--ok-soft); }
.added .sign { color: var(--ok); }
.removed { background: var(--danger-soft); }
.removed .sign { color: var(--danger); }
.gap { padding: 2px var(--space-3); background: var(--surface-2); color: var(--text-dim); }
.empty { margin: 0; padding: var(--space-2); color: var(--text-dim); }
</style>
