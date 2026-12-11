<script setup lang="ts">
/**
 * A person's accounts to one system (several accounts per person: a work and a personal Google account), the default
 * first: each with its name and email, its state, and what can be done to it: make it the default (the one the chat
 * uses when nobody names an account), rename it, connect it again, or disconnect it. With `selectable`, choosing a row
 * picks the account whose settings and switches the page below edits. Nobody else sees these.
 */
import type { ConnectionId, ConnectionView } from '@fnloom/core';
import { ref } from 'vue';
import { UiBadge, UiButton, UiIcon, UiInput, UiMenu, relativeTime } from '../ui/index.ts';
import type { MenuItem } from '../ui/types.ts';
import { useNow } from '../ui/now.ts';
import { accountSubtitle, accountTitle, STATUS_WORDS } from './logic.ts';

const props = withDefaults(defineProps<{
  accounts: readonly ConnectionView[];
  /** The account the page below edits. */
  selected?: ConnectionId | undefined;
  /** Rows can be chosen (the connect page); otherwise only their actions. */
  selectable?: boolean;
  busy?: boolean;
}>(), { selected: undefined, selectable: false, busy: false });

const emit = defineEmits<{
  select: [id: ConnectionId];
  makeDefault: [id: ConnectionId];
  rename: [id: ConnectionId, name: string | null];
  reconnect: [id: ConnectionId];
  disconnect: [id: ConnectionId];
}>();

const now = useNow();
/** The account being renamed, and the name typed so far. */
const renaming = ref<ConnectionId | undefined>(undefined);
const draft = ref('');

type Action = 'default' | 'rename' | 'disconnect';

function actions(account: ConnectionView): MenuItem<Action>[] {
  return [
    ...(account.isDefault !== true && account.status === 'connected' ? [{ value: 'default' as const, label: 'Make default', icon: 'check' as const, about: 'Use this account when the chat doesn’t name one.' }] : []),
    { value: 'rename', label: account.name === undefined ? 'Name it' : 'Rename', icon: 'edit' },
    { value: 'disconnect', label: 'Disconnect', icon: 'trash' },
  ];
}

function choose(account: ConnectionView, action: Action): void {
  if (action === 'default') { emit('makeDefault', account.id); return; }
  if (action === 'disconnect') { emit('disconnect', account.id); return; }
  renaming.value = account.id;
  draft.value = account.name ?? '';
}

function saveName(account: ConnectionView): void {
  const name = draft.value.trim();
  renaming.value = undefined;
  if (name === (account.name ?? '')) { return; }
  emit('rename', account.id, name === '' ? null : name);
}

/** The account's detail and how long it has been connected, in one line. */
function detail(account: ConnectionView): string {
  return [account.account?.detail, `since ${relativeTime(account.createdAt, now.value)}`].filter((part) => part !== undefined && part !== '').join(' · ');
}

function pick(account: ConnectionView): void {
  if (props.selectable && renaming.value !== account.id) { emit('select', account.id); }
}
</script>

<template>
  <ul class="accounts" aria-label="Your accounts" data-testid="connection-accounts">
    <li
      v-for="account in accounts" :key="account.id" class="account" :class="{ picked: selectable && account.id === selected, selectable }"
      :data-account="account.account?.label ?? account.id" data-testid="connection-account-row"
    >
      <form v-if="renaming === account.id" class="rename" @submit.prevent="saveName(account)">
        <UiInput v-model="draft" label="Name" :placeholder="account.account?.label ?? 'work, personal…'" size="sm" autofocus hint="Leave empty to go by its email." data-testid="connection-account-name" />
        <div class="rename-actions">
          <UiButton size="sm" type="submit" :loading="busy" data-testid="connection-account-save">Save</UiButton>
          <UiButton size="sm" variant="ghost" @click="renaming = undefined">Cancel</UiButton>
        </div>
      </form>
      <component
        :is="selectable ? 'button' : 'div'" v-else class="who" :class="{ pick: selectable }"
        v-bind="selectable ? { type: 'button', 'aria-pressed': account.id === selected, title: `Show ${accountTitle(account)}’s settings` } : {}"
        @click="pick(account)"
      >
        <span class="mark" aria-hidden="true"><UiIcon name="user" :size="16" /></span>
        <span class="text">
          <span class="label">
            {{ accountTitle(account) }}
            <span v-if="accountSubtitle(account)" class="email">{{ accountSubtitle(account) }}</span>
          </span>
          <span class="detail">
            <UiBadge v-if="account.isDefault === true" tone="accent" data-testid="connection-account-default">Default</UiBadge>
            <UiBadge :tone="STATUS_WORDS[account.status].tone" dot>{{ STATUS_WORDS[account.status].label }}</UiBadge>
            <span>{{ detail(account) }}</span>
          </span>
          <span v-if="account.problem" class="problem">{{ account.problem }}</span>
        </span>
      </component>
      <div class="actions">
        <UiButton v-if="account.status !== 'connected' && account.status !== 'pending'" size="sm" variant="secondary" icon="refresh" :loading="busy" data-testid="connection-account-reconnect" @click="emit('reconnect', account.id)">Reconnect</UiButton>
        <UiMenu :items="actions(account)" :label="`${accountTitle(account)} actions`" @select="choose(account, $event)">
          <template #trigger="{ toggle, attrs }">
            <button type="button" class="more" v-bind="attrs" :disabled="busy" :title="`${accountTitle(account)} actions`" data-testid="connection-account-menu" @click="toggle">
              <UiIcon name="more" :size="18" />
            </button>
          </template>
        </UiMenu>
      </div>
    </li>
  </ul>
</template>

<style scoped>
.accounts { display: grid; margin: 0; padding: 0; list-style: none; }
.account { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-3); padding: var(--space-3) 0; }
.account + .account { border-top: 1px solid var(--border); }
.account.selectable { padding-inline: var(--space-2); border-radius: var(--radius); }
.account.picked { background: var(--surface-2); }
/* the account's name picks it (its settings show below); its actions sit beside it */
.who { display: flex; align-items: center; gap: var(--space-3); flex: 1 1 12rem; min-width: 0; text-align: left; font: inherit; color: inherit; }
button.who { border: 0; background: transparent; padding: 0; cursor: pointer; border-radius: var(--radius); }
button.who:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.text { display: grid; gap: 2px; min-width: 0; }
.mark { display: grid; place-items: center; width: 2rem; height: 2rem; border-radius: 50%; background: var(--surface-2); color: var(--accent); flex: none; }
.picked .mark { background: var(--surface); }
.label { font-weight: var(--weight-strong); overflow-wrap: anywhere; }
.email { margin-left: var(--space-1); font-weight: normal; color: var(--text-dim); font-size: var(--text-sm); }
.detail { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); color: var(--text-dim); font-size: var(--text-sm); }
.problem { color: var(--danger); font-size: var(--text-sm); }
.actions { display: flex; align-items: center; gap: var(--space-2); }
.more { display: grid; place-items: center; width: 2rem; height: 2rem; border: 0; border-radius: var(--radius); background: transparent; color: var(--text-dim); cursor: pointer; }
.more:hover { background: var(--surface-2); color: var(--text); }
.rename { display: grid; gap: var(--space-2); flex: 1 1 12rem; min-width: 0; }
.rename-actions { display: flex; gap: var(--space-2); }
</style>
