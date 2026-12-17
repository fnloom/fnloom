<script setup lang="ts">
/**
 * An approval on a system page (`components.Approval`): the app's approval card for one waiting run, the same as in the
 * chat and the inbox — the fn's system's own approval view when it has one, else the standard card with Edit when the
 * hub offers it. Answered in a chat (`inChat`, the page's `host.runs`), the answer may be remembered as the chat's
 * rules allow; outside one (the inbox's, `host.inbox`) every answer is for this run only. An answer sent from the
 * system's view or Edit goes to the hub from the card itself (the page hears of it as it hears of any answer).
 */
import type { Json, Remember } from '@fnloom/core';
import type { ApprovalProps } from '@fnloom/sdk';
import ApprovalCard from '../components/approvals/ApprovalCard.vue';
import { isRememberable } from '../components/approvals/rules.ts';

withDefaults(defineProps<ApprovalProps>(), { inChat: false, description: '' });
const emit = defineEmits<{ decide: [approve: boolean, remember: Remember, reason: string, answer: Json | undefined] }>();
</script>

<template>
  <ApprovalCard
    :ident="approval.id" :data-approval="approval.id" :fn="approval.fn" :description="description" :args="approval.args" :preview="approval.preview"
    :rememberable="inChat && isRememberable(approval)" :ask="approval.ask" :asker="approval.subagent?.title ?? ''" :raised-at="approval.createdAt" :time-left="approval.timeLeft" :record="approval"
    @decide="(approve, remember, reason, answer) => emit('decide', approve, remember, reason, answer)"
  />
</template>
