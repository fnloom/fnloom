<script setup lang="ts">
/**
 * One context item's owner and group, its history and its open proposals, on
 * its page: who owns it and the group it lives in (the group decides who sees it), with moving it to another group
 * and handing it to another person (either may come back as a proposal its owner or a manager accepts); its changes
 * newest first, who made each and why, with Revert on the versions kept; and the proposals waiting on it. Every
 * change is emitted for the page to do.
 */
import { ActorId, type ContextChangeRecord, type ContextDecideArgs, type ContextGroupId, type ContextGroupView, type ContextHistoryPage, type ContextProposalsPage, type ContextRecord } from '@fnloom/core';
import { computed, ref } from 'vue';
import LoadState from '../../admin/components/LoadState.vue';
import HubPicker from '../../components/pickers/HubPicker.vue';
import { UiButton, UiCard, UiSelect, fullTime, relativeTime } from '../../ui/index.ts';
import { groupPath } from '../logic/groups.ts';
import ProposalCard from './ProposalCard.vue';

const props = withDefaults(defineProps<{
  record: ContextRecord;
  /** Every group the person sees (for its group's place and where it can go). */
  groups: readonly ContextGroupView[];
  history: ContextHistoryPage | undefined;
  historyLoading?: boolean;
  historyProblem?: string;
  proposals: ContextProposalsPage | undefined;
  now: number;
  busy?: boolean;
  /** The proposal being decided. */
  busyId?: string;
  nameOf?: (actor: string) => string;
}>(), { historyLoading: false, historyProblem: '', busy: false, busyId: '', nameOf: (actor: string) => actor });
const emit = defineEmits<{ move: [group: ContextGroupId]; owner: [owner: ActorId]; revert: [change: ContextChangeRecord]; decide: [args: ContextDecideArgs]; retry: [] }>();

/** What each change did, in words. */
const ACTION_WORDS: Record<ContextChangeRecord['action'], string> = {
  baseline: 'As it was', create: 'Made', edit: 'Edited', status: 'Status changed', move: 'Moved', owner: 'New owner', merge: 'Merged', split: 'Split', link: 'Linked',
  revert: 'Put back', undo: 'Undone', import: 'Imported',
};

const home = computed(() => props.groups.find((group) => group.id === props.record.group));
const target = ref('');
const elsewhere = computed(() => props.groups.filter((group) => group.id !== props.record.group && (group.level === 'add' || group.level === 'manage')).map((group) => ({ value: group.id, label: groupPath(group) })));
const picked = ref<readonly string[]>([]);
const changes = computed(() => props.history?.items ?? []);
const waiting = computed(() => (props.proposals?.items ?? []).filter((one) => one.status === 'open'));
const latest = computed(() => changes.value[0]?.id);

function handOver(): void {
  const owner = ActorId.safeParse(picked.value[0]);
  if (owner.success) { emit('owner', owner.data); picked.value = []; }
}
</script>

<template>
  <UiCard title="Owner and group" subtitle="Its group decides who sees it." compact data-testid="context-owner">
    <dl class="facts">
      <div><dt>Owner</dt><dd data-testid="context-owner-name">{{ record.owner === undefined ? 'The hub (admins)' : nameOf(record.owner) }}</dd></div>
      <div><dt>Group</dt><dd data-testid="context-group-name">{{ home === undefined ? (record.group ?? '—') : groupPath(home) }}</dd></div>
    </dl>
    <div v-if="elsewhere.length > 0" class="act">
      <UiSelect v-model="target" :options="[{ value: '', label: 'Move to…' }, ...elsewhere]" label="Move to" hide-label size="sm" data-testid="context-move-to" />
      <UiButton size="sm" :disabled="target === ''" :loading="busy" data-testid="context-move" @click="emit('move', target); target = ''">Move</UiButton>
    </div>
    <div class="act">
      <HubPicker v-model="picked" source="person" :max="1" label="Hand it to" hide-label placeholder="Hand it to…" testid="context-owner-pick" />
      <UiButton size="sm" :disabled="picked.length === 0" :loading="busy" data-testid="context-hand-over" @click="handOver">Hand over</UiButton>
    </div>
  </UiCard>
  <UiCard v-if="waiting.length > 0" :title="`Proposals · ${waiting.length}`" subtitle="Changes waiting for its owner or a manager." compact data-testid="context-item-proposals">
    <div class="proposals">
      <ProposalCard v-for="proposal in waiting" :key="proposal.id" :proposal="proposal" :now="now" :busy="busyId === proposal.id" :name-of="nameOf" @decide="emit('decide', $event)" />
    </div>
  </UiCard>
  <UiCard title="History" subtitle="Every change, newest first; the last 20 versions can be put back." compact data-testid="context-history">
    <LoadState :loading="historyLoading && history === undefined" :problem="historyProblem" :ready="history !== undefined" :empty="changes.length === 0" :lines="3" empty-title="No changes yet" empty-icon="clock" @retry="emit('retry')">
      <ol class="changes">
        <li v-for="change in changes" :key="change.id" class="change" data-testid="context-change" :data-action="change.action">
          <span class="what">{{ ACTION_WORDS[change.action] }}</span>
          <span class="who">{{ nameOf(change.by) }}{{ change.run === undefined ? '' : ' (by an agent)' }}{{ change.proposal === undefined ? '' : ', from a proposal' }}</span>
          <time class="when" :datetime="new Date(change.at).toISOString()" :title="fullTime(change.at)">{{ relativeTime(change.at, now) }}</time>
          <span v-if="change.reason" class="why">{{ change.reason }}</span>
          <UiButton
            v-if="change.snapshot !== undefined && change.id !== latest" size="sm" variant="ghost" icon="undo" :loading="busy" data-testid="context-revert"
            @click="emit('revert', change)"
          >
            Revert to this
          </UiButton>
        </li>
      </ol>
    </LoadState>
  </UiCard>
</template>

<style scoped>
.facts { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 160px), 1fr)); gap: var(--space-3); margin: 0 0 var(--space-2); }
.facts dt { color: var(--text-faint); font-size: var(--text-xs); }
.facts dd { margin: 0; font-size: var(--text-sm); overflow-wrap: anywhere; }
.act { display: flex; flex-wrap: wrap; align-items: flex-end; gap: var(--space-2); margin-top: var(--space-2); }
.act > :first-child { flex: 1; min-width: 12rem; }
.proposals { display: grid; gap: var(--space-2); }
.changes { display: grid; gap: var(--space-2); margin: 0; padding: 0; list-style: none; }
.change { display: flex; flex-wrap: wrap; align-items: baseline; gap: var(--space-1) var(--space-2); font-size: var(--text-sm); }
.what { font-weight: var(--weight-medium); }
.who, .when { color: var(--text-dim); }
.why { flex-basis: 100%; color: var(--text-faint); font-size: var(--text-xs); }
</style>
