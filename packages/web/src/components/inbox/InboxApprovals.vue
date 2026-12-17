<script setup lang="ts">
/**
 * The runs waiting for the person's approval, at the head of the inbox, each as an approval card answered right
 * there (for this run only; a chat offers remembering the answer). Hidden when nothing waits. A subagent with more
 * than one call waiting gets "Approve all N from <subagent>": the calls with nothing more to show (no preview, no
 * form); the rest need their own card, as in the chat's tray.
 */
import type { Approval, Json } from '@fnloom/core';
import { computed } from 'vue';
import { useFnNotice } from '../../fns/state/fn-notices.ts';
import { UiButton } from '../../ui/index.ts';
import ApprovalCard from '../approvals/ApprovalCard.vue';
import { subagentBatches } from '../approvals/rules.ts';

const props = defineProps<{ items: readonly Approval[] }>();
const emit = defineEmits<{ decide: [approval: Approval, approve: boolean, reason: string, answer: Json | undefined]; decideAll: [approvals: Approval[]] }>();
const noticeOf = useFnNotice();
const batches = computed(() => subagentBatches(props.items).filter((batch) => batch.together.length > 1));
</script>

<template>
  <section v-if="items.length > 0" class="waiting" aria-label="Waiting for your approval" data-testid="inbox-approvals">
    <h2 class="title">Waiting for you <span class="count">{{ items.length }}</span></h2>
    <div v-for="batch in batches" :key="batch.run" class="batch" data-testid="inbox-subagent-batch">
      <UiButton size="sm" variant="secondary" icon="check" data-testid="approve-subagent" @click="emit('decideAll', batch.together)">
        Approve all {{ batch.together.length }} from “{{ batch.title }}”
      </UiButton>
      <span v-if="batch.own > 0" class="own">{{ batch.own }} more need their own card</span>
    </div>
    <ApprovalCard
      v-for="item in items" :key="item.id" :data-approval="item.id" :ident="item.id" :fn="item.fn" description="" :args="item.args" :preview="item.preview"
      :rememberable="false" :notice="noticeOf(item.fn)" :ask="item.ask" :asker="item.subagent?.title ?? ''" :raised-at="item.createdAt" :time-left="item.timeLeft" :record="item" @decide="(approve, _remember, reason, answer) => emit('decide', item, approve, reason, answer)"
    />
  </section>
</template>

<style scoped>
.waiting { display: grid; gap: var(--space-3); min-width: 0; }
.title { display: flex; align-items: center; gap: var(--space-2); margin: 0; font-size: var(--text-md); font-weight: var(--weight-strong); }
.count { color: var(--text-dim); font-weight: var(--weight-medium); font-variant-numeric: tabular-nums; }
.batch { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); min-width: 0; }
.own { color: var(--text-faint); font-size: var(--text-xs); }
</style>
