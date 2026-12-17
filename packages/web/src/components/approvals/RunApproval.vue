<script setup lang="ts">
/**
 * A run waiting for approval, answered from its details window (Phase 1 item 4): the same card as in the chat and the
 * inbox (its args, the sensitive files it touches, the subagent that asks), pinned to the bottom of the window so
 * Approve and Deny stay in sight however long the details are (or, with `pinned` off, simply in place: the dense sheet). Answering goes through the same `approve` the chat's
 * card uses; the hub tells every open chat and the inbox at once, and the details then show the run going.
 */
import type { Json, RunId, RunStatus } from '@fnloom/core';
import { computed, watch } from 'vue';
import { useFnNotice } from '../../fns/state/fn-notices.ts';
import { useStoresIfAny } from '../../state/stores.ts';
import ApprovalCard from './ApprovalCard.vue';

const props = withDefaults(defineProps<{
  run: RunId;
  status: RunStatus;
  args: Json | undefined;
  /** Pinned to the bottom of a scrolling window (the details); off where it sits in a list (the dense sheet). */
  pinned?: boolean;
}>(), { pinned: true });

const stores = useStoresIfAny();
const noticeOf = useFnNotice();
const approval = computed(() => (props.status === 'awaiting-approval' ? stores?.chat.approvals.byRun.value.get(props.run) : undefined));

watch(() => [props.run, props.status] as const, ([run, status]) => {
  if (status === 'awaiting-approval') { void stores?.chat.approvals.load([run], true); }
}, { immediate: true });

async function decide(approve: boolean, reason: string, answer: Json | undefined): Promise<void> {
  const found = approval.value;
  if (stores === undefined || found === undefined) { return; }
  if (await stores.chat.approvals.decide(found, approve, reason, answer)) { stores.toasts.ok(approve ? 'Approved' : 'Denied'); return; }
  stores.toasts.error("Couldn't send your answer", stores.chat.approvals.problem.value);
}
</script>

<template>
  <div v-if="approval" :class="{ pinned }" data-testid="run-approval">
    <ApprovalCard
      class="card" :ident="approval.id" :data-approval="approval.id" :fn="approval.fn" description="" :args="approval.args ?? args" :preview="approval.preview"
      :rememberable="false" :notice="noticeOf(approval.fn)" :ask="approval.ask" :asker="approval.subagent?.title ?? ''" :raised-at="approval.createdAt" :time-left="approval.timeLeft" :record="approval"
      @decide="(approve, _remember, reason, answer) => decide(approve, reason, answer)"
    />
  </div>
</template>

<style scoped>
/* pinned to the bottom of the details' scroll, so the answer is always in reach */
.pinned { position: sticky; bottom: 0; z-index: 1; padding-top: var(--space-2); background: linear-gradient(to bottom, transparent, var(--bg) var(--space-2)); }
.card { max-height: min(60dvh, 560px); }
</style>
