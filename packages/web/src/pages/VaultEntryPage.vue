<script setup lang="ts">
/**
 * One vault entry (`/vault/<name>`, and `/admin/vault/<name>` in the admin area): what it holds, its placeholder to
 * copy, its type, whose value it takes and the hosts a secret may go to, what needs it, and its values as the person
 * looking may know them (set or not, and a secret's last four: never its value). From here a value is set (the set form,
 * `?set=shared|mine`), replaced or cleared; an admin reveals the shared value (audited, the owner told; refused while
 * acting as someone else) and a person their own; the owner or an admin changes its rules and hosts, reads its audit
 * and removes it. A host a person's fn asked to send a secret to waits under "Hosts asked for" until an admin allows it
 * (added to its hosts) or refuses it; the fn stays unavailable until then.
 */
import type { Json, ShareRule, VaultEntryView, VaultPer, VaultUseView } from '@fnloom/core';
import { computed, onUnmounted, ref, shallowRef, watch } from 'vue';
import { RouterLink, useRoute, useRouter } from 'vue-router';
import { z } from 'zod';
import AppPage from '../app/AppPage.vue';
import { links, ROUTES } from '../app/routes.ts';
import { useRouteQuery } from '../app/url.ts';
import ConfirmDialog from '../admin/components/ConfirmDialog.vue';
import LoadState from '../admin/components/LoadState.vue';
import { usePickerSources } from '../components/pickers/sources.ts';
import { useStores } from '../state/stores.ts';
import { UiBadge, UiBanner, UiButton, UiChipInput, UiIconButton, UiSegmented, UiVisibility, copyText, fullTime } from '../ui/index.ts';
import VaultSetForm from '../vault/components/VaultSetForm.vue';
import { ACTION_WORDS, PER_WORDS, resolvesWords, settable, typeWords, valueWords } from '../vault/logic.ts';

const { vault, toasts, session } = useStores();
const route = useRoute();
const router = useRouter();
const admin = computed(() => route.name === ROUTES.adminVaultEntry);
const name = computed(() => String(route.params['name'] ?? ''));
/** Which set form is open (`?set=`): none, the shared value's, or the person's own. */
const SetTarget = z.enum(['none', 'shared', 'mine']);
const setting = useRouteQuery(ROUTES.vaultEntry).choice('set', SetTarget, 'none');

// the entry and its audit are the store's `Loaded`: a newer load wins, so a slow answer for one entry never shows on another
const entry = vault.entry.value;
const loading = vault.entry.loading;
const problem = vault.entry.problem;
const uses = computed<readonly VaultUseView[]>(() => vault.audit.value.value ?? []);
/** Load the entry again in place (after a change), or (`fresh`) another entry from nothing. */
async function load(fresh = false): Promise<void> {
  await vault.open(name.value, !fresh);
}

const targets = computed(() => (entry.value === undefined ? [] : settable(entry.value)));
const openSet = (target: 'shared' | 'mine'): void => { setting.value = target; };
function saved(next: VaultEntryView): void {
  vault.entry.set(next);
  setting.value = 'none';
  toasts.push({ tone: 'ok', title: next.secret ? `Sealed ${next.name}` : `Set ${next.name}` });
  void load();
}

async function clear(target: 'shared' | 'mine'): Promise<void> {
  const at = name.value;
  const done = await vault.clear(at, target);
  if (!done.ok) { toasts.push({ tone: 'danger', title: done.problem }); return; }
  if (at !== name.value) { return; }
  vault.entry.set(done.value);
  void load();
}

async function copyPlaceholder(): Promise<void> {
  if (entry.value !== undefined && await copyText(entry.value.placeholder)) { toasts.push({ tone: 'ok', title: 'Placeholder copied' }); }
}

// the audited reveal: asked first (the owner is told), shown until hidden, never kept anywhere else
const revealing = ref<'shared' | 'mine' | undefined>(undefined);
const revealed = shallowRef<{ target: 'shared' | 'mine'; value: Json } | undefined>(undefined);
const revealBusy = ref(false);
const revealText = computed(() => (revealed.value === undefined ? '' : typeof revealed.value.value === 'string' ? revealed.value.value : JSON.stringify(revealed.value.value, null, 2)));
const revealOpen = computed({ get: () => revealing.value !== undefined, set: (open: boolean) => { if (!open) revealing.value = undefined; } });
async function reveal(): Promise<void> {
  const target = revealing.value;
  if (target === undefined) return;
  const at = name.value;
  revealBusy.value = true;
  const done = await vault.reveal(at, target);
  // moved to another entry meanwhile: this entry's value is never shown under that one's name
  if (at !== name.value) return;
  revealBusy.value = false;
  revealing.value = undefined;
  if (!done.ok) { toasts.push({ tone: 'danger', title: done.problem }); return; }
  revealed.value = { target, value: done.value };
  void load();
}

watch(name, () => {
  // another entry: nothing revealed or being revealed stays from the last one
  revealing.value = undefined;
  revealed.value = undefined;
  revealBusy.value = false;
  void load(true);
}, { immediate: true });
onUnmounted(() => {
  revealed.value = undefined;
  vault.close();
});

// rules: the owner or an admin
const people = usePickerSources().people();
const rules = ref<{ use: ShareRule; change: ShareRule; see: ShareRule; hosts: string[]; per: VaultPer } | undefined>(undefined);
watch(entry, (next) => {
  rules.value = next === undefined || !next.mayManage ? undefined : { use: next.use, change: next.change, see: next.see, hosts: [...next.hosts], per: next.per };
}, { immediate: true });
const PER_OPTIONS = (['shared', 'either', 'person'] as const).map((value) => ({ value, label: PER_WORDS[value] }));
const readHost = (text: string): string | undefined => (/^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/i.test(text.trim()) ? text.trim().toLowerCase() : undefined);
const rulesBusy = ref(false);
async function saveRules(): Promise<void> {
  if (rules.value === undefined || entry.value === undefined) return;
  rulesBusy.value = true;
  const done = await vault.share({ name: entry.value.name, use: rules.value.use, change: rules.value.change, ...(entry.value.secret ? {} : { see: rules.value.see }), hosts: rules.value.hosts, per: rules.value.per });
  rulesBusy.value = false;
  if (!done.ok) { toasts.push({ tone: 'danger', title: done.problem }); return; }
  toasts.push({ tone: 'ok', title: `Saved ${done.value.name}'s rules` });
  void load();
}

const removing = ref(false);
async function remove(): Promise<void> {
  if (entry.value === undefined) return;
  const force = entry.value.origin.fns.length + entry.value.origin.systems.length > 0;
  const done = await vault.remove(entry.value.name, force);
  removing.value = false;
  if (!done.ok) { toasts.push({ tone: 'danger', title: done.problem }); return; }
  void router.push(admin.value ? links.adminVault() : links.vault());
}

const neededBy = computed(() => (entry.value === undefined ? [] : [...entry.value.origin.fns, ...entry.value.origin.systems]));
const isAdmin = computed(() => session.user.value?.role === 'admin');

// hosts a person's fn asked to send this secret to: waiting for an admin (allow adds it, refuse leaves it off), or refused
const hostRequests = computed(() => entry.value?.hostRequests ?? []);
const deciding = ref('');
async function decideHost(host: string, allow: boolean): Promise<void> {
  if (entry.value === undefined) { return; }
  deciding.value = host;
  const done = await vault.decideHost(entry.value.name, host, allow);
  deciding.value = '';
  if (!done.ok) { toasts.push({ tone: 'danger', title: done.problem }); return; }
  if (done.value.name === entry.value?.name) { vault.entry.set(done.value); }
  toasts.push({ tone: allow ? 'ok' : 'neutral', title: allow ? `${host} allowed for ${done.value.name}` : `${host} refused for ${done.value.name}` });
  void load();
}
</script>

<template>
  <AppPage :title="entry?.label ?? name" :description="entry?.description ?? ''" width="readable" keep-title>
    <template #crumb>
      <RouterLink :to="admin ? links.adminVault() : links.vault()">Vault</RouterLink>
    </template>
    <LoadState :loading="loading && entry === undefined" :problem="problem" :ready="entry !== undefined" :empty="false" :lines="6" @retry="load(true)">
      <div v-if="entry" class="vault-entry" data-testid="vault-entry">
        <section class="facts">
          <div class="placeholder">
            <code data-testid="vault-placeholder">{{ entry.placeholder }}</code>
            <UiIconButton icon="copy" label="Copy the placeholder" @click="copyPlaceholder" />
          </div>
          <p class="hint">{{ entry.secret ? 'Fns and the chat pass this placeholder; the hub swaps in the value only where it is sent.' : 'Code reads it as' }} <code v-if="!entry.secret">vault.{{ entry.name }}</code></p>
          <dl>
            <dt>Kind</dt><dd><UiBadge :tone="entry.secret ? 'accent' : 'neutral'">{{ entry.secret ? 'Secret' : 'Plain value' }}</UiBadge> {{ typeWords(entry.type) }}</dd>
            <dt>Whose value</dt><dd>{{ PER_WORDS[entry.per] }}</dd>
            <dt v-if="entry.secret">Sent only to</dt><dd v-if="entry.secret" data-testid="vault-hosts">{{ entry.hosts.length === 0 ? 'No host yet: an admin adds one' : entry.hosts.join(', ') }}</dd>
            <dt>Owner</dt><dd>{{ entry.ownerName ?? entry.owner }}</dd>
            <dt v-if="neededBy.length > 0">Needed by</dt><dd v-if="neededBy.length > 0">{{ neededBy.join(', ') }}</dd>
            <dt v-if="entry.lastUsed !== undefined">Last used</dt><dd v-if="entry.lastUsed !== undefined">{{ fullTime(entry.lastUsed) }}</dd>
          </dl>
          <UiBanner :tone="entry.pending ? 'warn' : 'neutral'" :icon="entry.pending ? 'warning' : 'info'" data-testid="vault-resolves">{{ entry.mayUse ? resolvesWords(entry) : 'You can\'t use this entry; ask an admin.' }}</UiBanner>
          <UiBanner v-if="entry.rotationDue" tone="warn">A value is older than {{ entry.rotateEvery }} days: replace it.</UiBanner>
        </section>

        <section v-if="entry.secret && hostRequests.length > 0" class="host-requests" data-testid="vault-host-requests">
          <h2>Hosts asked for</h2>
          <p class="hint">A fn wants to send this secret to a host that isn't on its list. {{ isAdmin ? 'Allowing adds the host; refusing leaves it off.' : 'An admin allows or refuses it; the fn waits until then.' }}</p>
          <div v-for="request in hostRequests" :key="request.host" class="value-row host-row" :data-host-request="request.host">
            <span class="which"><code>{{ request.host }}</code></span>
            <span class="state">
              <UiBadge :tone="request.status === 'pending' ? 'warn' : 'danger'">{{ request.status === 'pending' ? 'Waiting for an admin' : 'Refused' }}</UiBadge>
              <template v-if="request.fn"> for {{ request.fn }}</template> · {{ fullTime(request.at) }}
            </span>
            <span v-if="isAdmin" class="buttons">
              <UiButton size="sm" variant="primary" icon="check" :loading="deciding === request.host" data-testid="vault-host-allow" @click="decideHost(request.host, true)">Allow</UiButton>
              <UiButton v-if="request.status === 'pending'" size="sm" variant="ghost" data-testid="vault-host-refuse" @click="decideHost(request.host, false)">Refuse</UiButton>
            </span>
          </div>
        </section>

        <section class="values">
          <h2>Values</h2>
          <div v-if="entry.per !== 'person'" class="value-row" data-testid="vault-shared">
            <span class="which">Shared</span>
            <span class="state" data-testid="vault-shared-state">{{ valueWords(entry.shared, entry.secret) }}<template v-if="entry.shared.setAt"> · {{ fullTime(entry.shared.setAt) }}</template></span>
            <span class="buttons">
              <UiButton v-if="entry.mayChange" size="sm" icon="key" data-testid="vault-set-shared" @click="openSet('shared')">{{ entry.shared.set ? 'Replace' : 'Set' }}</UiButton>
              <UiButton v-if="entry.mayChange && entry.shared.set" size="sm" variant="ghost" data-testid="vault-clear-shared" @click="clear('shared')">Clear</UiButton>
              <UiButton v-if="entry.mayReveal && entry.shared.set && entry.secret" size="sm" variant="ghost" icon="eye" data-testid="vault-reveal-shared" @click="revealing = 'shared'">Reveal</UiButton>
            </span>
          </div>
          <div v-if="entry.per !== 'shared'" class="value-row" data-testid="vault-mine">
            <span class="which">Yours</span>
            <span class="state" data-testid="vault-mine-state">{{ valueWords(entry.mine, entry.secret) }}</span>
            <span class="buttons">
              <UiButton size="sm" icon="key" data-testid="vault-set-mine" @click="openSet('mine')">{{ entry.mine?.set ? 'Replace' : 'Set yours' }}</UiButton>
              <UiButton v-if="entry.mine?.set" size="sm" variant="ghost" data-testid="vault-clear-mine" @click="clear('mine')">Clear</UiButton>
              <UiButton v-if="entry.mine?.set && entry.secret" size="sm" variant="ghost" icon="eye" data-testid="vault-reveal-mine" @click="revealing = 'mine'">Reveal</UiButton>
            </span>
          </div>
          <p v-if="entry.per === 'shared' && !entry.mayChange && !entry.shared.set" class="hint">An admin sets this value.</p>
          <VaultSetForm v-if="setting !== 'none' && targets.includes(setting)" :entry="entry" :target="setting === 'mine' ? 'mine' : 'shared'" @saved="saved" @cancel="setting = 'none'" />
          <div v-if="revealed" class="revealed" data-testid="vault-revealed">
            <pre><code>{{ revealText }}</code></pre>
            <UiIconButton icon="copy" label="Copy" @click="copyText(revealText)" />
            <UiButton size="sm" variant="ghost" data-testid="vault-hide" @click="revealed = undefined">Hide</UiButton>
          </div>
        </section>

        <section v-if="rules" class="rules" data-testid="vault-rules">
          <h2>Rules</h2>
          <UiVisibility v-model="rules.use" :people="people" label="Whose runs may use it" />
          <UiVisibility v-if="!entry.secret" v-model="rules.change" :people="people" label="Who may change the shared value" />
          <UiVisibility v-if="!entry.secret" v-model="rules.see" :people="people" label="Who may see its value" />
          <p v-if="entry.secret" class="hint">A secret's shared value is set by an admin, and only an admin reveals it.</p>
          <UiSegmented v-model="rules.per" :options="PER_OPTIONS" label="Whose value" />
          <UiChipInput v-if="entry.secret" v-model="rules.hosts" :read="readHost" label="Hosts it may be sent to" :hint="isAdmin ? '' : 'Only an admin adds a host.'" refusal="Write a host like api.example.com, or *.example.com." testid="vault-hosts-input" />
          <div class="buttons">
            <UiButton variant="danger" size="sm" icon="trash" data-testid="vault-remove" @click="removing = true">Remove</UiButton>
            <UiButton variant="primary" size="sm" :loading="rulesBusy" data-testid="vault-save-rules" @click="saveRules">Save rules</UiButton>
          </div>
        </section>

        <section v-if="entry.mayManage && uses.length > 0" class="audit" data-testid="vault-audit">
          <h2>Audit</h2>
          <ul>
            <li v-for="use in uses" :key="use.id" :data-vault-use="use.action">
              <span class="action">{{ ACTION_WORDS[use.action] }}</span>
              <span class="who">{{ use.actorName ?? use.actor }}</span>
              <span class="detail">{{ [use.fn, use.system, use.host, use.scope, use.last4 ? `…${use.last4}` : undefined, use.reason].filter(Boolean).join(' · ') }}</span>
              <span class="at">{{ fullTime(use.at) }}</span>
            </li>
          </ul>
        </section>
      </div>
    </LoadState>
    <ConfirmDialog
      v-model:open="revealOpen" :title="`Reveal ${name}?`" :busy="revealBusy" :danger="false" confirm="Reveal"
      :body="revealing === 'mine' ? 'Your own value is shown here until you hide it. It is recorded.' : 'The value is shown here until you hide it. It is recorded, and its owner is told.'"
      @confirm="reveal"
    />
    <ConfirmDialog
      v-model:open="removing" :title="`Remove ${name}?`" confirm="Remove"
      :body="neededBy.length > 0 ? `${neededBy.join(', ')} need it and become unavailable. Its values are removed too.` : 'Its values are removed too.'"
      @confirm="remove"
    />
  </AppPage>
</template>

<style scoped>
.vault-entry { display: grid; gap: var(--space-6); }
section { display: grid; gap: var(--space-3); }
h2 { margin: 0; font-size: var(--text-md); }
.placeholder { display: flex; align-items: center; gap: var(--space-2); padding: var(--space-2) var(--space-3); border: 1px solid var(--border); border-radius: var(--radius); background: var(--code-bg); }
.placeholder code { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.hint { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
dl { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: var(--space-2) var(--space-4); margin: 0; }
dt { color: var(--text-dim); font-size: var(--text-sm); }
dd { margin: 0; overflow-wrap: anywhere; }
.value-row { display: grid; grid-template-columns: 6rem minmax(0, 1fr) auto; gap: var(--space-3); align-items: center; padding: var(--space-2) 0; border-bottom: 1px solid var(--border); }
.which { color: var(--text-dim); font-size: var(--text-sm); }
.host-row { grid-template-columns: minmax(8rem, max-content) minmax(0, 1fr) auto; }
.host-row .which { overflow-wrap: anywhere; }
.buttons { display: flex; flex-wrap: wrap; gap: var(--space-2); justify-content: flex-end; }
.revealed { display: flex; align-items: flex-start; gap: var(--space-2); padding: var(--space-2) var(--space-3); border: 1px solid var(--warn); border-radius: var(--radius); background: var(--code-bg); }
.revealed pre { flex: 1; min-width: 0; margin: 0; overflow-wrap: anywhere; white-space: pre-wrap; }
.audit ul { display: grid; margin: 0; padding: 0; list-style: none; border: 1px solid var(--border); border-radius: var(--radius); }
.audit li { display: grid; grid-template-columns: 7rem 8rem minmax(0, 1fr) auto; gap: var(--space-3); padding: var(--space-2) var(--space-3); font-size: var(--text-sm); }
.audit li + li { border-top: 1px solid var(--border); }
.detail { color: var(--text-dim); overflow-wrap: anywhere; }
.at { color: var(--text-faint); white-space: nowrap; }
@media (max-width: 640px) {
  .value-row { grid-template-columns: minmax(0, 1fr); }
  .buttons { justify-content: flex-start; }
  .audit li { grid-template-columns: minmax(0, 1fr) auto; }
  .audit .detail { grid-column: 1 / -1; }
}
</style>
