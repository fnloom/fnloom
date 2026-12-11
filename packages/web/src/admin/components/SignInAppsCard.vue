<script setup lang="ts">
/**
 * Settings › Hub (admins): how people sign in to Google, Microsoft, Dropbox, GitHub and GitLab from this hub. Each
 * provider signs in through fnloom.com (recommended: no app to set up; the sign-in comes back sealed so only this hub
 * can read it) or through an app of the hub's own: its client id and secret (and a self-hosted GitHub or GitLab's
 * address), with the redirect URL to register and where to make one. It says why fnloom.com can't be used when it
 * can't, what signs in to each, and that switching asks the people already signed in to sign in again. "Check this app"
 * asks the provider whether it knows the app's client id and secret (the one typed, else the saved one), with no one
 * signing in, and says what it answered.
 */
import type { ConnectProvider, SignInAppCheck, SignInAppView } from '@fnloom/core';
import { computed, onMounted, ref } from 'vue';
import { useStores } from '../../state/stores.ts';
import { UiBadge, UiBanner, UiButton, UiCard, UiInput } from '../../ui/index.ts';

const { admin, toasts } = useStores();
const store = admin.signInApps;
const apps = computed(() => store.apps.value.value ?? []);

type Way = 'fnloom' | 'own';
/** The way chosen per provider (until saved), and the own app's form. */
const chosen = ref<Partial<Record<ConnectProvider, Way>>>({});
const forms = ref<Partial<Record<ConnectProvider, { clientId: string; clientSecret: string; baseUrl: string; tenant: string }>>>({});
const problems = ref<Partial<Record<ConnectProvider, string>>>({});
/** What "Check this app" found, per provider (until the form changes). */
const checks = ref<Partial<Record<ConnectProvider, SignInAppCheck>>>({});
const checking = ref<ConnectProvider | undefined>(undefined);

onMounted(() => { void store.load(); });

/** What a provider uses now, as a choice: its own app, else fnloom.com. */
const current = (app: SignInAppView): Way => (app.use === 'own' ? 'own' : 'fnloom');
const wayOf = (app: SignInAppView): Way => chosen.value[app.provider] ?? (app.use === 'none' && !app.fnloom.available ? 'own' : current(app));
const formOf = (app: SignInAppView) => forms.value[app.provider] ?? { clientId: app.own?.clientId ?? '', clientSecret: '', baseUrl: app.own?.baseUrl ?? '', tenant: app.own?.tenant ?? 'common' };
/** A self-hosted server can stand in for the provider's own (GitHub Enterprise Server, GitLab self-managed). */
const selfHosted = (app: SignInAppView): boolean => app.provider === 'github' || app.provider === 'gitlab';
/** Switching the way asks the people signed in the other way to sign in again. */
const switching = (app: SignInAppView): boolean => wayOf(app) !== current(app);

const USE_WORDS: Record<SignInAppView['use'], { readonly label: string; readonly tone: 'ok' | 'accent' | 'warn' }> = {
  fnloom: { label: 'Through fnloom.com', tone: 'ok' },
  own: { label: 'This hub’s own app', tone: 'accent' },
  none: { label: 'Not set up', tone: 'warn' },
};

function choose(app: SignInAppView, way: Way): void {
  chosen.value = { ...chosen.value, [app.provider]: way };
  problems.value = { ...problems.value, [app.provider]: '' };
}

function setForm(app: SignInAppView, key: 'clientId' | 'clientSecret' | 'baseUrl' | 'tenant', value: string): void {
  forms.value = { ...forms.value, [app.provider]: { ...formOf(app), [key]: value } };
  checks.value = { ...checks.value, [app.provider]: undefined };
}

/** Whether there is an app to check: one typed with its secret, or one saved. */
const checkable = (app: SignInAppView): boolean => (formOf(app).clientSecret.trim() !== '' && formOf(app).clientId.trim() !== '') || app.own !== undefined;

const CHECK_TONES: Record<SignInAppCheck['result'], 'ok' | 'warn' | 'danger'> = { ok: 'ok', 'bad-client': 'danger', redirect: 'warn', unreachable: 'warn', unknown: 'warn' };

/** Ask the provider whether it knows the app typed (with its secret), else the saved one. */
async function check(app: SignInAppView): Promise<void> {
  const form = formOf(app);
  const typed = form.clientSecret.trim() !== '';
  const baseUrl = form.baseUrl.trim();
  const tenant = app.provider === 'microsoft' ? form.tenant.trim() : '';
  checking.value = app.provider;
  problems.value = { ...problems.value, [app.provider]: '' };
  const done = await store.checkApp({
    provider: app.provider,
    ...(typed ? { clientId: form.clientId.trim(), clientSecret: form.clientSecret.trim(), ...(baseUrl === '' ? {} : { baseUrl }), ...(tenant === '' || tenant === 'common' ? {} : { tenant }) } : {}),
  });
  checking.value = undefined;
  if (done.ok) { checks.value = { ...checks.value, [app.provider]: done.value }; } else { problems.value = { ...problems.value, [app.provider]: done.problem }; }
}

async function save(app: SignInAppView): Promise<void> {
  problems.value = { ...problems.value, [app.provider]: '' };
  if (wayOf(app) === 'fnloom') {
    const done = await store.useFnloom(app.provider);
    if (done.ok) { toasts.ok(`${app.label} signs in through fnloom.com`); } else { problems.value = { ...problems.value, [app.provider]: done.problem }; }
    return;
  }
  const form = formOf(app);
  const baseUrl = form.baseUrl.trim();
  if (form.clientId.trim() === '' || form.clientSecret.trim() === '') { problems.value = { ...problems.value, [app.provider]: 'Enter the app’s client id and secret.' }; return; }
  if (baseUrl !== '' && !/^https?:\/\/[^\s/]+/i.test(baseUrl)) { problems.value = { ...problems.value, [app.provider]: 'The server address starts with https://.' }; return; }
  const tenant = app.provider === 'microsoft' ? form.tenant.trim() : '';
  if (tenant !== '' && !/^[\w.-]+$/.test(tenant)) { problems.value = { ...problems.value, [app.provider]: 'The directory is common, organizations, consumers, a tenant id or a domain.' }; return; }
  const done = await store.useOwn({
    provider: app.provider, clientId: form.clientId.trim(), clientSecret: form.clientSecret.trim(), ...(baseUrl === '' ? {} : { baseUrl }), ...(tenant === '' || tenant === 'common' ? {} : { tenant }),
  });
  if (!done.ok) { problems.value = { ...problems.value, [app.provider]: done.problem }; return; }
  forms.value = { ...forms.value, [app.provider]: { ...form, clientSecret: '' } };
  toasts.ok(`${app.label} signs in with this hub’s own app`);
}

/** An example server address for a self-hosted provider. */
const placeholderOf = (app: { readonly provider: string }): string => `https://${app.provider}.example.com`;

const people = (count: number): string => `${String(count)} ${count === 1 ? 'person' : 'people'}`;
</script>

<template>
  <UiCard title="Sign-in apps" subtitle="How people sign in to Google, Microsoft, Dropbox, GitHub and GitLab from this hub, for connected systems and sources." data-testid="sign-in-apps">
    <UiBanner v-if="store.apps.problem.value !== ''" tone="danger">{{ store.apps.problem.value }}</UiBanner>
    <p v-else-if="store.apps.loading.value && apps.length === 0" class="dim">Loading…</p>
    <ul v-else class="apps">
      <li v-for="app in apps" :key="app.provider" class="app" :data-provider="app.provider" data-testid="sign-in-app">
        <div class="head">
          <strong>{{ app.label }}</strong>
          <UiBadge :tone="USE_WORDS[app.use].tone" dot>{{ USE_WORDS[app.use].label }}</UiBadge>
        </div>
        <p v-if="app.needs.length > 0" class="dim">Used by {{ app.needs.map((need) => need.what).join(', ') }}.</p>
        <fieldset class="ways">
          <legend class="sr">How {{ app.label }} sign-ins are made</legend>
          <label class="way" :class="{ off: !app.fnloom.available }">
            <input type="radio" :name="`sign-in-${app.provider}`" value="fnloom" :checked="wayOf(app) === 'fnloom'" :disabled="!app.fnloom.available" data-testid="sign-in-app-fnloom" @change="choose(app, 'fnloom')" />
            <span>
              <strong>Sign in through fnloom.com</strong><span v-if="app.fnloom.available" class="dim"> (recommended)</span>
              <span class="dim block">Nothing to set up. fnloom.com passes each sign-in to this hub sealed, so only this hub can read it, and keeps nothing.</span>
              <span v-if="!app.fnloom.available" class="warn block" data-testid="sign-in-app-why">{{ app.fnloom.why ?? 'fnloom.com can’t sign in to it for this hub.' }}</span>
            </span>
          </label>
          <label class="way">
            <input type="radio" :name="`sign-in-${app.provider}`" value="own" :checked="wayOf(app) === 'own'" data-testid="sign-in-app-own" @change="choose(app, 'own')" />
            <span><strong>Use your own app</strong><span class="dim block">An OAuth app you make with {{ app.label }}, for this hub only.</span></span>
          </label>
        </fieldset>
        <div v-if="wayOf(app) === 'own'" class="own">
          <p class="dim">{{ app.instructions }}</p>
          <div class="redirect">
            <span class="dim">Redirect URL to register</span>
            <code data-testid="sign-in-app-redirect">{{ app.redirect }}</code>
          </div>
          <p v-if="app.own?.from === 'env'" class="dim">This app is set in the hub’s settings file; one saved here takes its place.</p>
          <div class="fields">
            <UiInput :model-value="formOf(app).clientId" label="Client id" autocomplete="off" data-testid="sign-in-app-client-id" @update:model-value="setForm(app, 'clientId', $event)" />
            <UiInput
              :model-value="formOf(app).clientSecret" type="password" label="Client secret" autocomplete="off" :hint="app.own === undefined ? '' : 'Kept as a secret; enter it again to change the app.'"
              data-testid="sign-in-app-secret" @update:model-value="setForm(app, 'clientSecret', $event)"
            />
            <UiInput
              v-if="selfHosted(app)" :model-value="formOf(app).baseUrl" type="url" label="Server address (self-hosted only)" :placeholder="placeholderOf(app)"
              data-testid="sign-in-app-server" @update:model-value="setForm(app, 'baseUrl', $event)"
            />
            <UiInput
              v-if="app.provider === 'microsoft'" :model-value="formOf(app).tenant" label="Directory (tenant)" placeholder="common"
              hint="Who may sign in: common (work, school and personal accounts), organizations (work and school only), consumers (personal only), or your directory's tenant id or domain. It must match the account types the app allows."
              data-testid="sign-in-app-tenant" @update:model-value="setForm(app, 'tenant', $event)"
            />
          </div>
        </div>
        <UiBanner v-if="switching(app) && app.connections > 0" tone="warn" data-testid="sign-in-app-switch">
          Switching asks {{ people(app.connections) }} to sign in to {{ app.label }} again.
        </UiBanner>
        <UiBanner v-if="checks[app.provider] !== undefined" :tone="CHECK_TONES[checks[app.provider]?.result ?? 'unknown']" data-testid="sign-in-app-check-result" :data-result="checks[app.provider]?.result">
          {{ checks[app.provider]?.message }}
          <span v-if="checks[app.provider]?.detail" class="dim block">{{ app.label }} said: {{ checks[app.provider]?.detail }}</span>
        </UiBanner>
        <p v-if="problems[app.provider]" class="problem" role="alert">{{ problems[app.provider] }}</p>
        <div v-if="switching(app) || (wayOf(app) === 'own' && (formOf(app).clientSecret !== '' || checkable(app)))" class="actions">
          <UiButton v-if="switching(app) || formOf(app).clientSecret !== ''" variant="primary" size="sm" :loading="store.save.busy.value" data-testid="sign-in-app-save" @click="save(app)">Save</UiButton>
          <UiButton
            v-if="wayOf(app) === 'own' && checkable(app)" variant="secondary" size="sm" :loading="checking === app.provider" data-testid="sign-in-app-check"
            title="Ask the provider whether it knows this client id and secret; no one signs in and nothing is saved." @click="check(app)"
          >
            Check this app
          </UiButton>
        </div>
      </li>
    </ul>
  </UiCard>
</template>

<style scoped>
.apps { display: grid; gap: var(--space-3); margin: 0; padding: 0; list-style: none; }
.app { display: grid; gap: var(--space-2); padding-top: var(--space-3); border-top: 1px solid var(--border); }
.app:first-child { padding-top: 0; border-top: 0; }
.head { display: flex; flex-wrap: wrap; gap: var(--space-2); align-items: center; }
.ways { display: grid; gap: var(--space-2); margin: 0; padding: 0; border: 0; }
.way { display: flex; gap: var(--space-2); align-items: flex-start; cursor: pointer; }
.way.off { cursor: not-allowed; }
.way.off strong { color: var(--text-dim); }
.own { display: grid; gap: var(--space-2); padding-left: var(--space-5); }
.fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: var(--space-3); align-items: start; }
.redirect { display: grid; gap: 2px; }
.redirect code { overflow-wrap: anywhere; }
.block { display: block; }
.dim { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.warn { color: var(--warn); font-size: var(--text-sm); }
.problem { margin: 0; color: var(--danger); font-size: var(--text-sm); }
.actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }
.sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
p { margin: 0; }
</style>
