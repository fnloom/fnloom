<script setup lang="ts">
/**
 * One provider's sign-in setting (Settings › Hub › Sign-in apps, and a system's config page through the `SignInApp`
 * app part): through fnloom.com (recommended: no app to set up; the sign-in comes back sealed so only this hub can read
 * it) or through an app of the hub's own: its client id and secret (and a self-hosted GitHub or GitLab's address, a
 * Microsoft app's directory), with the redirect URL to register and where to make one. It says why fnloom.com can't be
 * used when it can't, what signs in to it, and that switching asks the people already signed in to sign in again.
 * It saves on its own, through the admin's sign-in apps store. A saved app's secret is never shown: it reads "Set",
 * kept sealed, with Replace and Clear, as a config page's secret field does. "Check this app" asks the provider whether
 * it knows the app's client id and secret (the one typed, else the saved one), with no one signing in, and says what it
 * answered.
 */
import type { SignInAppCheck, SignInAppView } from '@fnloom/core';
import { computed, ref } from 'vue';
import { useStores } from '../../state/stores.ts';
import { UiBadge, UiBanner, UiButton, UiInput } from '../../ui/index.ts';

const props = defineProps<{ app: SignInAppView }>();

const { admin, toasts } = useStores();
const store = admin.signInApps;

type Way = 'fnloom' | 'own';
/** The way chosen (until saved), and the own app's form. */
const chosen = ref<Way | undefined>(undefined);
const form = ref<{ clientId: string; clientSecret: string; baseUrl: string; tenant: string } | undefined>(undefined);
const problem = ref('');
/** Whether the kept secret is being replaced (or was cleared) rather than kept. */
const replacing = ref(false);
const cleared = ref(false);
/** What "Check this app" found (until the form changes). */
const checked = ref<SignInAppCheck | undefined>(undefined);
const checking = ref(false);

/** What the provider uses now, as a choice: its own app, else fnloom.com. */
const current = computed((): Way => (props.app.use === 'own' ? 'own' : 'fnloom'));
const way = computed((): Way => chosen.value ?? (props.app.use === 'none' && !props.app.fnloom.available ? 'own' : current.value));
const fields = computed(() => form.value ?? { clientId: props.app.own?.clientId ?? '', clientSecret: '', baseUrl: props.app.own?.baseUrl ?? '', tenant: props.app.own?.tenant ?? 'common' });
/** A self-hosted server can stand in for the provider's own (GitHub Enterprise Server, GitLab self-managed). */
const selfHosted = computed(() => props.app.provider === 'github' || props.app.provider === 'gitlab' || addressed.value);
/** A provider whose every account is its own address (Zendesk): the address is required. */
const addressed = computed(() => props.app.provider === 'zendesk');
/** Switching the way asks the people signed in the other way to sign in again. */
const switching = computed(() => way.value !== current.value);

const USE_WORDS: Record<SignInAppView['use'], { readonly label: string; readonly tone: 'ok' | 'accent' | 'warn' }> = {
  fnloom: { label: 'Through fnloom.com', tone: 'ok' },
  own: { label: 'This hub’s own app', tone: 'accent' },
  none: { label: 'Not set up', tone: 'warn' },
};

function choose(next: Way): void {
  chosen.value = next;
  problem.value = '';
}

function setField(key: 'clientId' | 'clientSecret' | 'baseUrl' | 'tenant', value: string): void {
  form.value = { ...fields.value, [key]: value };
  checked.value = undefined;
  if (key === 'clientSecret' && value !== '') { cleared.value = false; }
}

/** The saved app's secret stays kept until Replace or Clear. */
const kept = computed(() => props.app.own !== undefined && !replacing.value && fields.value.clientSecret === '');
const secretChip = computed(() => (fields.value.clientSecret !== '' ? { tone: 'accent' as const, word: 'New, unsaved' } : cleared.value ? { tone: 'warn' as const, word: 'Not set' } : { tone: 'neutral' as const, word: 'Not set' }));
function replace(clear: boolean): void {
  replacing.value = true;
  cleared.value = clear;
  setField('clientSecret', '');
}
function keep(): void {
  replacing.value = false;
  cleared.value = false;
  setField('clientSecret', '');
}

async function save(): Promise<void> {
  const app = props.app;
  problem.value = '';
  if (way.value === 'fnloom') {
    const done = await store.useFnloom(app.provider);
    if (done.ok) { chosen.value = undefined; toasts.ok(`${app.label} signs in through fnloom.com`); } else { problem.value = done.problem; }
    return;
  }
  const typed = fields.value;
  const baseUrl = typed.baseUrl.trim();
  if (typed.clientId.trim() === '' || typed.clientSecret.trim() === '') { problem.value = 'Enter the app’s client id and secret.'; return; }
  if (baseUrl !== '' && !/^https?:\/\/[^\s/]+/i.test(baseUrl)) { problem.value = 'The server address starts with https://.'; return; }
  if (baseUrl === '' && addressed.value) { problem.value = `Enter your ${app.label} address (https://yourcompany.zendesk.com).`; return; }
  const tenant = app.provider === 'microsoft' ? typed.tenant.trim() : '';
  if (tenant !== '' && !/^[\w.-]+$/.test(tenant)) { problem.value = 'The directory is common, organizations, consumers, a tenant id or a domain.'; return; }
  const done = await store.useOwn({
    provider: app.provider, clientId: typed.clientId.trim(), clientSecret: typed.clientSecret.trim(), ...(baseUrl === '' ? {} : { baseUrl }), ...(tenant === '' || tenant === 'common' ? {} : { tenant }),
  });
  if (!done.ok) { problem.value = done.problem; return; }
  chosen.value = undefined;
  form.value = { ...typed, clientSecret: '' };
  replacing.value = false;
  cleared.value = false;
  toasts.ok(`${app.label} signs in with this hub’s own app`);
}

/** Whether there is an app to check: one typed with its secret, or one saved. */
const checkable = computed(() => (fields.value.clientSecret.trim() !== '' && fields.value.clientId.trim() !== '') || props.app.own !== undefined);

const CHECK_TONES: Record<SignInAppCheck['result'], 'ok' | 'warn' | 'danger'> = { ok: 'ok', 'bad-client': 'danger', redirect: 'warn', unreachable: 'warn', unknown: 'warn' };

/** Ask the provider whether it knows the app typed (with its secret), else the saved one. */
async function check(): Promise<void> {
  const app = props.app;
  const typed = fields.value;
  const withSecret = typed.clientSecret.trim() !== '';
  const baseUrl = typed.baseUrl.trim();
  const tenant = app.provider === 'microsoft' ? typed.tenant.trim() : '';
  checking.value = true;
  problem.value = '';
  const done = await store.checkApp({
    provider: app.provider,
    ...(withSecret ? { clientId: typed.clientId.trim(), clientSecret: typed.clientSecret.trim(), ...(baseUrl === '' ? {} : { baseUrl }), ...(tenant === '' || tenant === 'common' ? {} : { tenant }) } : {}),
  });
  checking.value = false;
  if (done.ok) { checked.value = done.value; } else { problem.value = done.problem; }
}

/** An example server address for a self-hosted provider. */
const placeholder = computed(() => (addressed.value ? 'https://yourcompany.zendesk.com' : `https://${props.app.provider}.example.com`));

const people = (count: number): string => `${String(count)} ${count === 1 ? 'person' : 'people'}`;
</script>

<template>
  <div class="row">
    <div class="head">
      <strong>{{ app.label }}</strong>
      <UiBadge :tone="USE_WORDS[app.use].tone" dot>{{ USE_WORDS[app.use].label }}</UiBadge>
    </div>
    <p v-if="app.needs.length > 0" class="dim">Used by {{ app.needs.map((need) => need.what).join(', ') }}.</p>
    <fieldset class="ways">
      <legend class="sr">How {{ app.label }} sign-ins are made</legend>
      <!-- a provider at the company's own address (Zendesk) has no fnloom.com way at all: its own app only -->
      <label v-if="!addressed" class="way" :class="{ off: !app.fnloom.available }">
        <input type="radio" :name="`sign-in-${app.provider}`" value="fnloom" :checked="way === 'fnloom'" :disabled="!app.fnloom.available" data-testid="sign-in-app-fnloom" @change="choose('fnloom')" />
        <span>
          <strong>Sign in through fnloom.com</strong><span v-if="app.fnloom.available" class="dim"> (recommended)</span>
          <span class="dim block">Nothing to set up. fnloom.com passes each sign-in to this hub sealed, so only this hub can read it, and keeps nothing.</span>
          <span v-if="!app.fnloom.available" class="warn block" data-testid="sign-in-app-why">{{ app.fnloom.why ?? 'fnloom.com can’t sign in to it for this hub.' }}</span>
        </span>
      </label>
      <label class="way">
        <input type="radio" :name="`sign-in-${app.provider}`" value="own" :checked="way === 'own'" data-testid="sign-in-app-own" @change="choose('own')" />
        <span><strong>Use your own app</strong><span class="dim block">An OAuth app you make with {{ app.label }}, for this hub only.</span></span>
      </label>
    </fieldset>
    <div v-if="way === 'own'" class="own">
      <p class="dim">{{ app.instructions }}</p>
      <div class="redirect">
        <span class="dim">Redirect URL to register</span>
        <code data-testid="sign-in-app-redirect">{{ app.redirect }}</code>
      </div>
      <p v-if="app.own?.from === 'env'" class="dim">This app is set in the hub’s settings file; one saved here takes its place.</p>
      <div class="fields">
        <UiInput :model-value="fields.clientId" label="Client id" autocomplete="off" data-testid="sign-in-app-client-id" @update:model-value="setField('clientId', $event)" />
        <div class="secret" data-testid="sign-in-app-secret-field">
          <span class="secret-label">Client secret</span>
          <template v-if="kept">
            <span class="state"><UiBadge tone="ok" dot data-testid="sign-in-app-secret-state">Set</UiBadge><span class="dim">Kept sealed: it is never shown again.</span></span>
            <span class="buttons">
              <UiButton size="sm" variant="secondary" icon="edit" data-testid="sign-in-app-secret-replace" @click="replace(false)">Replace</UiButton>
              <UiButton size="sm" variant="ghost" icon="trash" data-testid="sign-in-app-secret-clear" @click="replace(true)">Clear</UiButton>
            </span>
          </template>
          <template v-else>
            <span class="state"><UiBadge :tone="secretChip.tone" dot data-testid="sign-in-app-secret-state">{{ secretChip.word }}</UiBadge></span>
            <UiInput
              :model-value="fields.clientSecret" type="password" label="Client secret" hide-label autocomplete="off" placeholder="Paste it here"
              data-testid="sign-in-app-secret" @update:model-value="setField('clientSecret', $event)"
            />
            <UiButton v-if="app.own !== undefined" class="keep" size="sm" variant="ghost" icon="undo" data-testid="sign-in-app-secret-keep" @click="keep">Keep the saved one</UiButton>
          </template>
        </div>
        <UiInput
          v-if="selfHosted" :model-value="fields.baseUrl" type="url" :label="addressed ? `Your ${app.label} address` : 'Server address (self-hosted only)'" :placeholder="placeholder"
          data-testid="sign-in-app-server" @update:model-value="setField('baseUrl', $event)"
        />
        <UiInput
          v-if="app.provider === 'microsoft'" :model-value="fields.tenant" label="Directory (tenant)" placeholder="common"
          hint="Who may sign in: common (work, school and personal accounts), organizations (work and school only), consumers (personal only), or your directory's tenant id or domain. It must match the account types the app allows."
          data-testid="sign-in-app-tenant" @update:model-value="setField('tenant', $event)"
        />
      </div>
    </div>
    <UiBanner v-if="switching && app.connections > 0" tone="warn" data-testid="sign-in-app-switch">
      Switching asks {{ people(app.connections) }} to sign in to {{ app.label }} again.
    </UiBanner>
    <UiBanner v-if="checked !== undefined" :tone="CHECK_TONES[checked.result]" data-testid="sign-in-app-check-result" :data-result="checked.result">
      {{ checked.message }}
      <span v-if="checked.detail" class="dim block">{{ app.label }} said: {{ checked.detail }}</span>
    </UiBanner>
    <p v-if="problem" class="problem" role="alert">{{ problem }}</p>
    <div v-if="switching || (way === 'own' && (fields.clientSecret !== '' || checkable))" class="actions">
      <UiButton v-if="switching || fields.clientSecret !== ''" variant="primary" size="sm" :loading="store.save.busy.value" data-testid="sign-in-app-save" @click="save">Save</UiButton>
      <UiButton
        v-if="way === 'own' && checkable" variant="secondary" size="sm" :loading="checking" data-testid="sign-in-app-check"
        title="Ask the provider whether it knows this client id and secret; no one signs in and nothing is saved." @click="check"
      >
        Check this app
      </UiButton>
    </div>
  </div>
</template>

<style scoped>
.row { display: grid; gap: var(--space-2); min-width: 0; }
.head { display: flex; flex-wrap: wrap; gap: var(--space-2); align-items: center; }
.ways { display: grid; gap: var(--space-2); margin: 0; padding: 0; border: 0; min-width: 0; }
.way { display: flex; gap: var(--space-2); align-items: flex-start; cursor: pointer; }
.way.off { cursor: not-allowed; }
.way.off strong { color: var(--text-dim); }
.own { display: grid; gap: var(--space-2); padding-left: var(--space-5); min-width: 0; }
.fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(200px, 100%), 1fr)); gap: var(--space-3); align-items: start; }
.redirect { display: grid; gap: 2px; min-width: 0; }
.secret { display: grid; gap: var(--space-2); align-content: start; min-width: 0; }
.secret-label { font-size: var(--text-sm); font-weight: var(--weight-medium); }
.state { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
.buttons { display: flex; flex-wrap: wrap; gap: var(--space-2); }
.keep { justify-self: start; }
.redirect code { overflow-wrap: anywhere; }
.block { display: block; }
.dim { margin: 0; color: var(--text-dim); font-size: var(--text-sm); }
.warn { color: var(--warn); font-size: var(--text-sm); }
.problem { margin: 0; color: var(--danger); font-size: var(--text-sm); }
.actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }
.sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
p { margin: 0; }
</style>
