<script setup lang="ts">
/**
 * Settings › Connections: every per-person system's accounts the person connected, in one place (several accounts per
 * person: a work and a personal Google account). Each system lists its accounts, the default first, with making another
 * the default, naming and disconnecting each (an account sources sign in with asks first, listing them: they pause
 * until the person signs in again); adding an account (or connecting one again) opens the system's page,
 * where its sign-in starts. A system connected per instance or service (MCP servers, API services) says how many and
 * links to its page. Only the person sees their accounts.
 */
import { PROVIDER_LABELS, type ConnectionId, type ConnectionView, type ConnectPage } from '@fnloom/core';
import { computed, onMounted } from 'vue';
import { useRouter } from 'vue-router';
import { links } from '../app/routes.ts';
import { useStores } from '../state/stores.ts';
import { UiBanner, UiButton, UiCard, UiEmpty, UiIcon, UiSkeleton } from '../ui/index.ts';
import AccountsList from './AccountsList.vue';
import DisconnectWarning from './DisconnectWarning.vue';
import { useDisconnectWarning } from './disconnect.ts';
import { accountTitle, connectedAs, pageConnections, pageIcon, scopedPage } from './logic.ts';

const { chat, session, toasts } = useStores();
const store = chat.connections;
const router = useRouter();

onMounted(() => { void store.load(store.pages.value.value !== undefined); });

/** Each page with the person's own accounts on it. */
const rows = computed(() => (store.pages.value.value ?? []).map((page) => {
  const mine = pageConnections(page, session.user.value?.id);
  const scoped = scopedPage(page);
  return { page, scoped, accounts: mine.accounts, summary: connectedAs(mine.accounts), provider: page.decl.how.flow === 'provider' ? PROVIDER_LABELS[page.decl.how.provider] : undefined };
}));

function open(page: ConnectPage): void {
  void router.push(links.connect(page.system));
}

async function makeDefault(id: ConnectionId): Promise<void> {
  const done = await store.update({ connection: id, isDefault: true });
  if (done.ok) { toasts.ok('Default account changed', `The chat uses ${accountTitle(done.value)} when nobody names an account.`); }
}

async function rename(id: ConnectionId, name: string | null): Promise<void> {
  await store.update({ connection: id, name });
}

async function disconnectNow(connection: ConnectionView): Promise<void> {
  const done = await store.disconnect(connection.id);
  if (done.ok) { toasts.ok('Disconnected', 'Its credentials were deleted.'); }
}

/** Disconnecting asks first when sources sign in with the account. */
const warning = useDisconnectWarning(store, disconnectNow);
const warningOpen = warning.open;

async function disconnect(id: ConnectionId): Promise<void> {
  await warning.ask(rows.value.flatMap((row) => row.accounts).find((one) => one.id === id));
}
</script>

<template>
  <div class="stack" data-testid="settings-connections">
    <UiSkeleton v-if="store.pages.value.value === undefined && store.pages.loading.value" :lines="5" />
    <UiBanner v-else-if="store.pages.problem.value !== '' && store.pages.value.value === undefined" tone="danger">{{ store.pages.problem.value }}</UiBanner>
    <UiEmpty v-else-if="rows.length === 0" icon="link" title="Nothing to connect" body="No system on this hub acts as you with an account of yours yet." />
    <UiCard
      v-for="row in rows" :key="row.page.system" compact
      :title="row.page.decl.title" :subtitle="row.provider === undefined ? row.page.decl.description : `${row.provider} accounts`"
      :data-system="row.page.system" data-testid="settings-connection"
    >
      <template #actions>
        <UiButton size="sm" variant="ghost" icon="arrow-up-right" :data-testid="`settings-connection-open-${row.page.system}`" @click="open(row.page)">Open</UiButton>
      </template>
      <AccountsList
        v-if="!row.scoped && row.accounts.length > 0" :accounts="row.accounts" :busy="store.saving.busy.value || warning.checking.value"
        @make-default="makeDefault" @rename="rename" @disconnect="disconnect" @reconnect="open(row.page)"
      />
      <p v-else-if="row.scoped" class="none">
        <UiIcon :name="pageIcon(row.page)" :size="14" />
        {{ row.accounts.length === 0 ? 'Nothing connected yet.' : `${row.accounts.length} connected.` }} Each {{ row.page.decl.scope === 'key' ? 'service' : 'server' }} is connected on its page.
      </p>
      <p v-else class="none">Not connected.</p>
      <p v-if="store.saving.problem.value !== ''" class="problem" role="alert">{{ store.saving.problem.value }}</p>
      <div v-if="!row.scoped" class="add">
        <UiButton size="sm" :variant="row.accounts.length === 0 ? 'primary' : 'secondary'" icon="plus" :disabled="!row.page.ready" :data-testid="`settings-connection-add-${row.page.system}`" @click="open(row.page)">
          {{ row.accounts.length === 0 ? 'Connect' : 'Add another account' }}
        </UiButton>
        <span v-if="row.summary !== undefined" class="note">The chat uses {{ row.summary }}.</span>
        <span v-else-if="!row.page.ready" class="note">An admin hasn't set it up yet.</span>
      </div>
    </UiCard>
    <DisconnectWarning v-model:open="warningOpen" :asked="warning.asking.value" :busy="store.saving.busy.value" @confirm="warning.confirm" />
  </div>
</template>

<style scoped>
.stack { display: grid; gap: var(--space-4); }
.none { display: flex; align-items: center; gap: var(--space-2); margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.problem { margin: var(--space-2) 0 0; color: var(--danger); font-size: var(--text-sm); }
.add { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); margin-top: var(--space-2); padding-top: var(--space-3); border-top: 1px solid var(--border); }
.note { color: var(--text-dim); font-size: var(--text-sm); }
</style>
