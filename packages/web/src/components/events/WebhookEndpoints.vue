<script setup lang="ts">
/**
 * Inbound webhook endpoints (`webhookList`): each is a secret URL that GitHub, Stripe or any other sender calls, and each
 * call becomes a `hub/webhook.received` event that the endpoint's person hears (and a hook can react to). Admins see
 * every endpoint and may make one for anyone; a person sees and makes their own when the admin allows it. The URL is
 * shown once, when the endpoint is made or given a new one. Each row turns its endpoint on or off, sets its calls a
 * minute, gives it a new URL (the old one stops at once) or deletes it.
 */
import { WEBHOOK_DEFAULT_RATE, WEBHOOK_MAX_RATE, type WebhookEndpoint, type WebhookRules } from '@fnloom/core';
import { computed, onMounted, ref, shallowRef } from 'vue';
import RemoveDialog from '../../admin/components/RemoveDialog.vue';
import SecretDialog from '../../admin/components/SecretDialog.vue';
import { usePickerSources } from '../pickers/sources.ts';
import { useActorNames } from '../../state/actor-names.ts';
import { useStores } from '../../state/stores.ts';
import { UiBadge, UiBanner, UiButton, UiInput, UiPicker, UiSwitch, relativeTime } from '../../ui/index.ts';
import { useNow } from '../../ui/now.ts';
import { useEventsApi } from './api.ts';

const api = useEventsApi();
const { toasts } = useStores();
const now = useNow(30_000);
const rules = shallowRef<WebhookRules | undefined>(undefined);
const endpoints = shallowRef<WebhookEndpoint[]>([]);
const loading = ref(true);
const problem = ref('');
const busy = ref<string | undefined>(undefined);

/** The new endpoint form. */
const name = ref('');
const perMinute = ref('');
const owner = ref<readonly string[]>([]);
/** The URL just made, shown once. */
const shown = ref<{ url: string; title: string } | undefined>(undefined);
const showing = computed({ get: () => shown.value !== undefined, set: (open: boolean) => { if (!open) { shown.value = undefined; } } });
/** The endpoint being deleted. */
const removing = ref<WebhookEndpoint | undefined>(undefined);
const confirming = computed({ get: () => removing.value !== undefined, set: (open: boolean) => { if (!open) { removing.value = undefined; } } });
/** Each row's calls-a-minute draft, by id. */
const rates = ref<Record<string, string>>({});

const personSource = usePickerSources().source('person');
const { nameOf } = useActorNames(personSource, () => endpoints.value.map((one) => one.owner));

async function load(): Promise<void> {
  loading.value = true;
  problem.value = '';
  try {
    const [allowed, list] = await Promise.all([api.webhookRules.call({}), api.webhookList.call({})]);
    rules.value = allowed;
    endpoints.value = list;
    rates.value = Object.fromEntries(list.map((one) => [one.id, one.perMinute === undefined ? '' : String(one.perMinute)]));
  } catch (error) {
    problem.value = error instanceof Error ? error.message : 'Couldn’t load the webhooks.';
  } finally {
    loading.value = false;
  }
}
onMounted(() => { void load(); });

/** A calls-a-minute typed: a whole number within bounds, or undefined for the default. */
function rateOf(text: string): number | undefined {
  const value = Math.round(Number(text));
  return text.trim() === '' || !Number.isFinite(value) ? undefined : Math.min(WEBHOOK_MAX_RATE, Math.max(1, value));
}

async function create(): Promise<void> {
  if (name.value.trim() === '') { return; }
  busy.value = 'create';
  try {
    const rate = rateOf(perMinute.value);
    const forWhom = owner.value[0];
    const made = await api.webhookCreate.call({
      name: name.value.trim(), ...(rate === undefined ? {} : { perMinute: rate }), ...(forWhom === undefined ? {} : { owner: forWhom }),
    });
    shown.value = { url: made.url, title: `Webhook “${made.endpoint.name}” made` };
    name.value = '';
    perMinute.value = '';
    owner.value = [];
    await load();
  } catch (error) {
    toasts.error('Couldn’t make the webhook', error instanceof Error ? error.message : undefined);
  } finally {
    busy.value = undefined;
  }
}

async function change(endpoint: WebhookEndpoint, patch: { enabled?: boolean; perMinute?: number | null }): Promise<void> {
  busy.value = endpoint.id;
  try {
    const next = await api.webhookUpdate.call({ id: endpoint.id, ...patch });
    endpoints.value = endpoints.value.map((one) => (one.id === next.id ? next : one));
    rates.value = { ...rates.value, [next.id]: next.perMinute === undefined ? '' : String(next.perMinute) };
    if (patch.enabled !== undefined) { toasts.ok(patch.enabled ? `${next.name} answers again` : `${next.name} is off: calls get “not found”`); }
  } catch (error) {
    toasts.error('Couldn’t change the webhook', error instanceof Error ? error.message : undefined);
  } finally {
    busy.value = undefined;
  }
}

function saveRate(endpoint: WebhookEndpoint): void {
  const rate = rateOf(rates.value[endpoint.id] ?? '');
  if (rate === endpoint.perMinute) { return; }
  void change(endpoint, { perMinute: rate ?? null });
}

async function rotate(endpoint: WebhookEndpoint): Promise<void> {
  busy.value = endpoint.id;
  try {
    const made = await api.webhookRotate.call({ id: endpoint.id });
    shown.value = { url: made.url, title: `New URL for “${made.endpoint.name}”` };
    endpoints.value = endpoints.value.map((one) => (one.id === made.endpoint.id ? made.endpoint : one));
  } catch (error) {
    toasts.error('Couldn’t make a new URL', error instanceof Error ? error.message : undefined);
  } finally {
    busy.value = undefined;
  }
}

async function remove(): Promise<void> {
  const endpoint = removing.value;
  if (endpoint === undefined) { return; }
  busy.value = endpoint.id;
  try {
    await api.webhookDelete.call({ id: endpoint.id });
    endpoints.value = endpoints.value.filter((one) => one.id !== endpoint.id);
    removing.value = undefined;
    toasts.ok(`${endpoint.name} deleted`);
  } catch (error) {
    toasts.error('Couldn’t delete the webhook', error instanceof Error ? error.message : undefined);
  } finally {
    busy.value = undefined;
  }
}
</script>

<template>
  <div class="webhooks" data-testid="webhooks">
    <p v-if="loading" class="note">Loading…</p>
    <UiBanner v-else-if="problem" tone="danger">{{ problem }} <UiButton size="sm" variant="ghost" @click="load()">Try again</UiButton></UiBanner>
    <template v-else-if="rules">
      <UiBanner v-if="!rules.publicUrl" tone="warn" data-testid="webhooks-no-public-url">
        This hub has no public address, so these URLs use its own address ({{ rules.base }}). Senders on the internet usually
        can’t reach that: put the hub behind a public address or a tunnel, and set FNLOOM_PUBLIC_URL.
      </UiBanner>

      <form v-if="rules.mayMake" class="card" data-testid="webhook-new" @submit.prevent="create">
        <h3 class="title">New webhook</h3>
        <p class="note">You get a secret URL to give the sender. Each call becomes an event only {{ rules.admin ? 'its person' : 'you' }} hear{{ rules.admin ? 's' : '' }}; a hook can react to it.</p>
        <div class="grid">
          <UiInput v-model="name" label="Name" placeholder="GitHub pushes" data-testid="webhook-name" />
          <UiInput v-model="perMinute" type="number" label="Calls a minute" :placeholder="String(WEBHOOK_DEFAULT_RATE)" :hint="`Up to ${WEBHOOK_MAX_RATE}. More are refused until the next minute.`" data-testid="webhook-rate" />
        </div>
        <UiPicker v-if="rules.admin" v-model="owner" :source="personSource" :max="1" label="For" placeholder="You (or find a person)" :code="false" testid="webhook-owner" />
        <div class="actions"><UiButton type="submit" variant="primary" :loading="busy === 'create'" :disabled="name.trim() === ''" data-testid="webhook-create">Make webhook</UiButton></div>
      </form>
      <p v-else class="note" data-testid="webhooks-not-allowed">Only admins may make webhooks on this hub.</p>

      <section class="card" aria-labelledby="webhooks-list" data-testid="webhook-list">
        <h3 id="webhooks-list" class="title">{{ rules.admin ? 'Every webhook' : 'Your webhooks' }}</h3>
        <p v-if="endpoints.length === 0" class="note">No webhooks yet. Nothing answers at {{ rules.base }} until one is made.</p>
        <ul v-else class="rows">
          <li v-for="one in endpoints" :key="one.id" class="row" :data-testid="`webhook-${one.id}`">
            <div class="head">
              <span class="what">
                <strong>{{ one.name }}</strong>
                <code class="url">{{ one.base }}/••••{{ one.tokenHint }}</code>
                <span class="dim">
                  <template v-if="rules.admin">{{ nameOf(one.owner) }} · </template>
                  {{ one.calls }} call{{ one.calls === 1 ? '' : 's' }}<template v-if="one.lastCalledAt">, last {{ relativeTime(one.lastCalledAt, now) }}</template>
                  <template v-if="(one.refused ?? 0) > 0"> · {{ one.refused }} refused</template>
                </span>
              </span>
              <UiBadge :tone="one.enabled ? 'ok' : 'neutral'" dot>{{ one.enabled ? 'On' : 'Off' }}</UiBadge>
            </div>
            <div class="controls">
              <UiSwitch :model-value="one.enabled" :disabled="busy === one.id" label="Answers calls" :data-testid="`webhook-enabled-${one.id}`" @update:model-value="change(one, { enabled: $event })" />
              <span class="rate">
                <UiInput
                  :model-value="rates[one.id] ?? ''" type="number" label="Calls a minute" hide-label size="sm" :placeholder="String(WEBHOOK_DEFAULT_RATE)" class="rate-input"
                  :data-testid="`webhook-rate-${one.id}`" @update:model-value="rates = { ...rates, [one.id]: $event }" @enter="saveRate(one)"
                />
                <span class="dim">calls a minute</span>
              </span>
              <UiButton v-if="rateOf(rates[one.id] ?? '') !== one.perMinute" size="sm" :disabled="busy === one.id" :data-testid="`webhook-rate-save-${one.id}`" @click="saveRate(one)">Set</UiButton>
              <UiButton size="sm" variant="ghost" icon="refresh" :loading="busy === one.id" :data-testid="`webhook-rotate-${one.id}`" @click="rotate(one)">New URL</UiButton>
              <UiButton size="sm" variant="danger" icon="trash" :data-testid="`webhook-delete-${one.id}`" @click="removing = one">Delete</UiButton>
            </div>
          </li>
        </ul>
      </section>
      <p class="note">
        Calls must be POST, PUT or PATCH, with a body of at most 32 KB. The body and the sender’s event and signature headers
        go into the event as they were sent: a hook should treat them as outside text.
      </p>
    </template>

    <SecretDialog
      v-model:open="showing" :secret="shown?.url ?? ''" :title="shown?.title ?? ''"
      description="Give this URL to the sender (GitHub, Stripe, …). The hub keeps only a fingerprint of its secret part."
      lost="If it is lost, make a new URL for the webhook: the old one stops working."
    />
    <RemoveDialog
      v-model:open="confirming" :title="`Delete “${removing?.name ?? ''}”?`" :busy="busy === removing?.id"
      body="Its URL stops answering at once. Events it already made stay until the log’s retention removes them."
      @confirm="remove()"
    />
  </div>
</template>

<style scoped>
.webhooks { display: grid; gap: var(--space-4); }
.card { display: grid; gap: var(--space-3); padding: var(--space-4); border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); }
.title { margin: 0; font-size: var(--text-md); font-weight: var(--weight-strong); }
.note { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(12rem, 1fr)); align-items: start; gap: var(--space-3); }
.actions { display: flex; justify-content: flex-end; }
.rows { display: grid; gap: var(--space-3); margin: 0; padding: 0; list-style: none; }
.row { display: grid; gap: var(--space-2); }
.row + .row { padding-top: var(--space-3); border-top: 1px solid var(--border); }
.head { display: flex; flex-wrap: wrap; gap: var(--space-2); align-items: flex-start; }
.what { display: grid; flex: 1 1 14rem; gap: 2px; min-width: 0; overflow-wrap: anywhere; }
.url { font-family: var(--mono); font-size: var(--text-sm); }
.dim { color: var(--text-dim); font-size: var(--text-sm); }
.controls { display: flex; flex-wrap: wrap; gap: var(--space-2) var(--space-3); align-items: center; }
.rate { display: inline-flex; flex: none; gap: var(--space-2); align-items: center; }
.rate-input { width: 5.5rem; }
</style>
