<script setup lang="ts">
/**
 * One node of a turn's fn tree and, nested under it, the fns it called; LLM calls are its leaves. Live statuses win over
 * the tree's snapshot. The whole row opens the run (its fn's name in plain words; the fn itself is one tap further, in
 * the run's details).
 */
import type { LlmInteractionId, RunId, RunStatus, TreeNode } from '@fnloom/core';
import { computed, ref } from 'vue';
import { UiIcon } from '../../ui/index.ts';
import { formatDuration } from '../logic/format.ts';
import { fnLabel } from '../logic/labels.ts';
import RunDot from './RunDot.vue';
import TreeLlmRow from './TreeLlmRow.vue';
import RunCostTag from './RunCostTag.vue';
import ApprovalWait from '../../components/approvals/ApprovalWait.vue';

const props = withDefaults(defineProps<{
  node: TreeNode; live: (run: RunId) => RunStatus | undefined; depth?: number; of?: number | undefined;
  /** When a waiting run's approval card was raised (a live timer counts from it), when the page knows. */
  waitingSince?: (run: RunId) => number | undefined;
}>(), { depth: 0, of: undefined, waitingSince: () => undefined });
const emit = defineEmits<{ run: [id: RunId]; llm: [id: LlmInteractionId] }>();

const open = ref(true);
const status = computed(() => props.live(props.node.run.id) ?? props.node.run.status);
const took = computed(() => (props.node.run.startedAt !== undefined && props.node.run.endedAt !== undefined ? formatDuration(props.node.run.endedAt - props.node.run.startedAt) : ''));
/** What it waited for a person, apart from what it took (Phase 1 item 7b); a call waiting now counts live. */
const since = computed(() => (status.value === 'awaiting-approval' ? props.waitingSince(props.node.run.id) : undefined));
const waited = computed(() => (status.value === 'awaiting-approval' ? (since.value === undefined ? 'waiting for approval' : '') : (props.node.run.waited ?? 0) > 0 ? `waited ${formatDuration(props.node.run.waited ?? 0)}` : ''));
const hasChildren = computed(() => props.node.children.length > 0 || props.node.llmCalls.length > 0);
</script>

<template>
  <li class="branch" data-testid="tree-node" :data-run="node.run.id">
    <div class="node">
      <button v-if="hasChildren" type="button" class="fold" :aria-expanded="open ? 'true' : 'false'" :aria-label="open ? 'Fold' : 'Unfold'" @click="open = !open">
        <UiIcon :name="open ? 'chevron-down' : 'chevron-right'" :size="14" />
      </button>
      <span v-else class="fold-space" />
      <RunDot :status="status" class="dot" />
      <button type="button" class="run" :aria-label="`Open the run of ${fnLabel(node.run.fn)}`" data-testid="tree-run" @click="emit('run', node.run.id)">
        <span class="fn" :title="node.run.fn" data-testid="tree-fn">{{ fnLabel(node.run.fn) }}</span>
        <span class="stats">
          <ApprovalWait v-if="since !== undefined" compact :since="since" />
          <span v-else-if="waited !== ''" class="waited" data-testid="tree-waited">{{ waited }}</span>
          <span v-if="took !== ''">{{ took }}</span>
          <RunCostTag :run="node.run" :of="of ?? node.run.totalCost" zero />
        </span>
        <UiIcon name="chevron-right" :size="13" class="go" />
      </button>
    </div>
    <ul v-if="open && hasChildren" class="children">
      <TreeLlmRow v-for="call in node.llmCalls" :key="call.id" :call="call" @llm="emit('llm', $event)" />
      <TreeBranch v-for="child in node.children" :key="child.run.id" :node="child" :live="live" :waiting-since="waitingSince" :depth="depth + 1" :of="of ?? node.run.totalCost" @run="emit('run', $event)" @llm="emit('llm', $event)" />
    </ul>
  </li>
</template>

<style scoped>
.branch { list-style: none; min-width: 0; }
.node { display: flex; align-items: center; gap: var(--space-1); min-width: 0; }
.fold, .fold-space { display: grid; place-items: center; flex: none; width: 24px; height: 24px; border: 0; border-radius: var(--radius-sm); background: transparent; color: var(--text-faint); }
.fold:hover { background: var(--surface-2); }
.run {
  display: flex; align-items: center; gap: var(--space-2); flex: 1; min-width: 0; min-height: 36px; padding: 0 var(--space-2);
  border: 0; border-radius: var(--radius); background: transparent; color: var(--text); text-align: left; font-size: var(--text-sm);
}
.run:hover { background: var(--surface-2); }
.run:focus-visible { outline: none; box-shadow: var(--ring); }
.label { flex: none; font-weight: var(--weight-medium); }
.dot { flex: none; margin-left: var(--space-1); }
.fn { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: var(--weight-medium); }
.run { justify-content: flex-end; }
.go { flex: none; color: var(--text-faint); opacity: 0; transition: opacity var(--fast) var(--ease); }
.run:hover .go, .run:focus-visible .go { opacity: 1; }
.waited { color: var(--warn); }
.stats { display: flex; gap: var(--space-2); flex: none; color: var(--text-faint); font-size: var(--text-xs); font-variant-numeric: tabular-nums; }
.children { display: grid; gap: 2px; margin: 0 0 0 11px; padding: 0 0 0 var(--space-3); border-left: 1px solid var(--border); }
</style>
