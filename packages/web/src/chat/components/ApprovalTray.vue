<script setup lang="ts">
/**
 * Runs waiting for approval, just above the composer so they can't be lost at the foot of a long thread. The oldest
 * shows as an approval card (what it will do, then Approve or Deny with how long to remember the answer where that
 * is allowed); its buttons stay in sight in its footer, and a body too tall for the room scrolls on its own. With several waiting, the rest are listed under
 * it, and Deny all answers every one while Approve all answers only those with no preview: a write or schema change is
 * approved from its own card, once the person has seen what it does. Each listed one names its fn in plain words (its qualified name on hover).
 * A subagent's call names the subagent; when it has more calls waiting, "Approve all N from this subagent" answers
 * those of them with nothing more to show (no preview, no form), as Approve all does; the rest need their own card.
 */
import type { ApprovalId, Json, Remember } from '@fnloom/core';
import { computed } from 'vue';
import ApprovalCard from '../../components/approvals/ApprovalCard.vue';
import { approvableTogether, subagentBatch } from '../../components/approvals/rules.ts';
import { UiButton, UiIcon } from '../../ui/index.ts';
import { useFnNotice } from '../../fns/state/fn-notices.ts';
import { fnLabel } from '../logic/labels.ts';
import type { ApprovalView } from './types.ts';

const props = defineProps<{ items: readonly ApprovalView[] }>();
const emit = defineEmits<{ decide: [id: ApprovalId, approve: boolean, remember: Remember, reason: string, answer: Json | undefined]; decideAll: [ids: ApprovalId[], approve: boolean, remember: Remember] }>();

/** How many of the others are listed by name. */
const LISTED = 3;
const noticeOf = useFnNotice();

const current = computed(() => props.items[0]);
const others = computed(() => props.items.slice(1));
const together = computed(() => approvableTogether(props.items).map((item) => item.id));
/** The waiting calls of the subagent the current card is from that need no form filled: answered together. */
const batch = computed(() => subagentBatch(props.items, current.value?.subagent?.run));
const fromSubagent = computed(() => batch.value.together.map((item) => item.id));

function decide(approve: boolean, remember: Remember, reason: string, answer: Json | undefined): void {
  const item = current.value;
  if (item !== undefined) { emit('decide', item.id, approve, remember, reason, answer); }
}
</script>

<template>
  <ApprovalCard
    v-if="current" class="tray" bounded :data-approval="current.id" :ident="current.id" :fn="current.fn" :description="current.description" :args="current.args"
    :preview="current.preview" :rememberable="current.rememberable" :notice="noticeOf(current.fn)" :ask="current.ask" :asker="current.subagent?.title ?? ''" :raised-at="current.raisedAt" :time-left="current.timeLeft" :record="current.record" @decide="decide"
  >
    <template v-if="others.length > 0" #after>
      <div class="others" data-testid="approvals-others">
        <span class="lead">{{ others.length === 1 ? 'Also waiting' : `${others.length} more waiting` }}</span>
        <ul>
          <li v-for="item in others.slice(0, LISTED)" :key="item.id">
            <span class="name" :title="item.fn" data-testid="approval-other-fn">{{ item.preview?.title ?? fnLabel(item.fn) }}</span>
            <span v-if="item.subagent" class="who" :title="`Asked by the subagent “${item.subagent.title}”`">{{ item.subagent.title }}</span>
            <span v-if="item.preview" class="own" title="It has a preview, so it is approved from its own card"><UiIcon name="shield" :size="12" />own answer</span>
          </li>
          <li v-if="others.length > LISTED" class="rest">and {{ others.length - LISTED }} more</li>
        </ul>
      </div>
    </template>
    <template v-if="others.length > 0" #buttons="{ remember }">
      <UiButton
        v-if="fromSubagent.length > 1" size="sm" variant="ghost" data-testid="approve-subagent"
        :title="batch.own > 0 ? `${batch.own} more need their own card: they write, touch sensitive files or ask something` : 'Approves every call this subagent is waiting on'"
        @click="emit('decideAll', fromSubagent, true, 'once')"
      >
        Approve all {{ fromSubagent.length }} from this subagent
      </UiButton>
      <span v-if="fromSubagent.length > 1 && batch.own > 0" class="own-note" data-testid="subagent-own">{{ batch.own }} more need their own card</span>
      <UiButton size="sm" variant="ghost" data-testid="deny-all" @click="emit('decideAll', items.map((item) => item.id), false, remember)">Deny all</UiButton>
      <UiButton
        v-if="together.length > 1" size="sm" variant="ghost" data-testid="approve-all" :title="`Approves the ${together.length} with nothing more to show; the rest wait for their own answer`"
        @click="emit('decideAll', together, true, remember)"
      >
        {{ together.length === items.length ? 'Approve all' : `Approve ${together.length}` }}
      </UiButton>
    </template>
  </ApprovalCard>
</template>

<style scoped>
.tray { max-height: min(50dvh, 520px); animation: ui-rise-in var(--medium) var(--ease); }
.others { display: flex; flex-wrap: wrap; align-items: baseline; gap: var(--space-1) var(--space-2); min-width: 0; color: var(--text-dim); font-size: var(--text-xs); }
.lead { font-weight: var(--weight-strong); }
ul { display: flex; flex-wrap: wrap; gap: var(--space-1) var(--space-3); min-width: 0; margin: 0; padding: 0; list-style: none; }
li { display: inline-flex; align-items: center; gap: var(--space-1); min-width: 0; }
.name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.own { display: inline-flex; align-items: center; gap: 2px; color: var(--warn); }
.rest { color: var(--text-faint); }
.own-note { align-self: center; color: var(--text-faint); font-size: var(--text-xs); }
.who { max-width: 16em; overflow: hidden; color: var(--text-faint); text-overflow: ellipsis; white-space: nowrap; }
</style>
