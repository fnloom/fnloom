<script setup lang="ts">
/**
 * The Sync section of a per-person system's page (a system with the sync fns: Gmail, Outlook mail, the calendars):
 * the account's syncs with their state, progress, storage and last problem, and buttons to sync now, pause, resume,
 * start over, turn off, turn on again and delete the copy; and a form to turn a sync on. Every button runs the
 * system's own sync fn as the person (outside any chat: no chat is made), so the hub's approvals apply (turning on
 * asks once, deleting the copy every time: the approval waits in the inbox).
 */
import { QualifiedName, type Json } from '@fnloom/core';
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { PersonRuns, runsDeps } from '../system-pages/runs.ts';
import { problemText } from '../state/problems.ts';
import { useStores } from '../state/stores.ts';
import { UiBadge, UiBanner, UiButton, UiCard, UiInput, relativeTime } from '../ui/index.ts';
import { useNow } from '../ui/now.ts';
import { scopesOf, syncActions, syncAnswer, syncsOf, syncTone, windowWords, type SyncAction, type SyncAnswer, type SyncRow } from './sync.ts';

const props = defineProps<{
  /** The system (`gmail`). */
  system: string;
  /** The connection's id: what the fns' `account` takes. */
  connection: string;
  /** The account as the service names it (its email), which the syncs are listed by. */
  label: string | undefined;
  /** What a scope is called there (`label`, `folder`, `calendar`). */
  scopeWord?: string;
}>();

const { chat, data } = useStores();
const now = useNow();
const runs = new PersonRuns(runsDeps(chat));
const answer = ref<SyncAnswer | undefined>(undefined);
const busy = ref('');
const problem = ref('');
const waiting = ref(false);
const scopes = ref('');
const backDays = ref('');
const everyMinutes = ref('');

const rows = computed(() => syncsOf(answer.value, props.label));

/** Run one of the system's sync fns as the person; keep its answer. */
async function call(fn: SyncAction['fn'] | 'sync_status', args: Record<string, Json> = {}): Promise<void> {
  busy.value = fn;
  problem.value = '';
  waiting.value = false;
  try {
    const name = QualifiedName.parse(`${props.system}/${fn}`);
    // how the syncs stand is a plain read (no run of the person's to keep); the buttons are the person's own runs
    if (fn === 'sync_status') {
      try {
        answer.value = syncAnswer(await data.readFn(name, { account: props.connection })) ?? answer.value;
      } catch (error) {
        problem.value = problemText(error, "Couldn't read your syncs.");
      }
      return;
    }
    const outcome = await runs.run(name, { account: props.connection, ...args }, { waiting: () => { waiting.value = true; } });
    if (!outcome.ok) { problem.value = outcome.problem; return; }
    answer.value = syncAnswer(outcome.output) ?? answer.value;
    if (fn === 'sync_on') { scopes.value = ''; }
  } finally {
    busy.value = '';
    waiting.value = false;
  }
}

/** A row's button. */
function act(row: SyncRow, action: SyncAction): void {
  void call(action.fn, { scopes: [row.scope] });
}

/** The form's "turn on". */
function turnOn(): void {
  const named = scopesOf(scopes.value);
  if (named.length === 0) { problem.value = `Name at least one ${props.scopeWord ?? 'scope'}.`; return; }
  const back = Number(backDays.value);
  const every = Number(everyMinutes.value);
  void call('sync_on', {
    scopes: named,
    ...(backDays.value.trim() === '' || Number.isNaN(back) ? {} : { backDays: back }),
    ...(everyMinutes.value.trim() === '' || Number.isNaN(every) ? {} : { everyMinutes: every }),
  });
}

onMounted(() => { void call('sync_status'); });
onBeforeUnmount(() => { runs.close(); });
</script>

<template>
  <UiCard title="Sync" subtitle="Keep a copy here as your own records, searchable by words and meaning, kept up to date in the background." compact data-testid="connect-sync">
    <UiBanner v-if="problem !== ''" tone="danger">{{ problem }}</UiBanner>
    <p v-if="waiting" class="note">Waiting for your approval: answer it in your inbox.</p>
    <ul v-if="rows.length > 0" class="syncs">
      <li v-for="row in rows" :key="row.scope" class="sync">
        <div class="head">
          <strong class="name">{{ row.name }}</strong>
          <UiBadge :tone="syncTone(row)" dot :live="row.state === 'on' && row.phase !== 'up to date'">{{ row.state === 'on' ? row.phase : row.state }}</UiBadge>
        </div>
        <p class="detail">
          {{ row.items }} kept · {{ row.storage }}<template v-if="row.backlog !== undefined && row.backlog > 0"> · about {{ row.backlog }} to copy</template>
          · {{ windowWords(row) }} · keeps {{ row.keep }} · every {{ row.everyMinutes }} min
          <template v-if="row.lastSync !== undefined"> · synced {{ relativeTime(Date.parse(row.lastSync), now) }}</template>
        </p>
        <p v-if="row.error !== undefined" class="error">{{ row.error }}</p>
        <div class="actions">
          <UiButton v-for="action in syncActions(row)" :key="action.fn" size="sm" :variant="action.danger === true ? 'danger' : 'secondary'" :loading="busy === action.fn" :disabled="busy !== ''" @click="act(row, action)">{{ action.label }}</UiButton>
        </div>
      </li>
    </ul>
    <p v-else-if="answer !== undefined" class="note">Nothing syncs for this account yet.</p>
    <form class="on" @submit.prevent="turnOn">
      <UiInput v-model="scopes" :label="`Turn on for (${props.scopeWord ?? 'scope'}s, by name)`" placeholder="Inbox" size="sm" data-testid="sync-scopes" />
      <UiInput v-model="backDays" label="Days back" placeholder="365 (0: everything)" size="sm" />
      <UiInput v-model="everyMinutes" label="Every (minutes)" placeholder="5" size="sm" />
      <UiButton type="submit" size="sm" variant="primary" :loading="busy === 'sync_on'" :disabled="busy !== ''">Turn on</UiButton>
    </form>
  </UiCard>
</template>

<style scoped>
.syncs { display: grid; margin: 0; padding: 0; list-style: none; }
.sync { display: grid; gap: var(--space-1); padding: var(--space-3) 0; }
.sync + .sync { border-top: 1px solid var(--border); }
.head { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
.name { overflow-wrap: anywhere; }
.detail, .note { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.error { margin: 0; color: var(--danger); font-size: var(--text-sm); }
.actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }
.on { display: flex; flex-wrap: wrap; align-items: end; gap: var(--space-2); margin-top: var(--space-3); padding-top: var(--space-3); border-top: 1px solid var(--border); }
</style>
