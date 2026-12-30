<script setup lang="ts">
/**
 * Sign in, or make the admin account on a new hub. Afterwards it returns to the page that sent you here (`?next=`).
 * A new hub's admin account needs the setup code the hub printed to its log: the log's link fills it in
 * (`?setup=`), or it is typed in.
 *
 * With other ways to sign in (`setup.signInOptions`, identity providers an extension adds), each is a "Continue with …"
 * button: a plain link to its start on the hub, which sends the browser to the provider. The provider's way back lands
 * here: with a one-time code in the URL fragment (`#signin=`, swapped for tokens at once and wiped from the address bar;
 * it only works in this browser), or with `?problem=` when the sign-in was refused. Passwords then belong to the
 * break-glass admin only, so the password form folds away under "Sign in with a password". Without them (a hub for one
 * person) the page is the password form.
 *
 * The form's checks are the hub's own (see `SignInForm`). The fields carry the names and autocomplete hints password
 * managers look for, and after signing in with "Remember me" ticked the page also hands the browser the credential where
 * it takes one (`navigator.credentials`, secure pages only).
 */
import { PHONE_SIGN_IN_KEY, SIGN_IN_HANDOFF_KEY } from '@fnloom/core';
import { computed, onMounted, reactive, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import AppBrand from '../app/AppBrand.vue';
import { links, safeNext } from '../app/routes.ts';
import { DEV_SIGN_IN_KEY } from '../state/dev-sign-in.ts';
import { useStores } from '../state/stores.ts';
import { UiBanner, UiButton, UiIcon, UiInput, UiSkeleton } from '../ui/index.ts';

const { signInForm, identity } = useStores();
const form = signInForm();
const hubName = identity.name;
const version = identity.version;
const route = useRoute();
const input = reactive({
  email: form.remembered.email ?? '', password: '', name: '', remember: form.remembered.remember,
  setup: typeof route.query['setup'] === 'string' ? route.query['setup'] : '',
});
const router = useRouter();
/** The password form, shown at once without providers, folded under its own button with them. */
const passwordOpen = ref(false);

const next = computed(() => safeNext(route.query['next']));
/** Why a provider sign-in was refused, as the hub's redirect back says. */
const refused = computed(() => (typeof route.query['problem'] === 'string' ? route.query['problem'] : ''));
/** Why a sign-in link (a phone's, or a provider's hand-over) didn't sign in, kept while the form loads. */
const linkProblem = ref('');
const problem = computed(() => form.problem.value || linkProblem.value || refused.value);
const providers = computed(() => (form.needsAdmin ? [] : form.options));
const showPassword = computed(() => form.needsAdmin || providers.value.length === 0 || passwordOpen.value);
/** An option's link: its start on the hub, coming back to where the person was going. */
const startHref = (href: string): string => `${href}${next.value === undefined ? '' : `?${new URLSearchParams({ next: next.value }).toString()}`}`;

/** A value the fragment carries (a hand-over the hub's callback left, or a phone sign-in link's token), if any. */
function fromFragment(key: string): string | undefined {
  const value = new URLSearchParams(route.hash.replace(/^#/, '')).get(key);
  return value === null || value === '' ? undefined : value;
}

onMounted(async () => {
  const dev = fromFragment(DEV_SIGN_IN_KEY);
  if (dev !== undefined) {
    // a dev sign-in link (development hubs only): the token leaves the address bar (and the history entry) first
    await router.replace({ query: next.value === undefined ? {} : { next: next.value }, hash: '' });
    const to = await form.finishDevSignIn(dev);
    if (to !== undefined) { await router.replace(safeNext(to) ?? next.value ?? links.chat()); return; }
    linkProblem.value = form.problem.value;
  }
  const phone = fromFragment(PHONE_SIGN_IN_KEY);
  if (phone !== undefined) {
    // the token leaves the address bar (and the history entry) before anything else runs
    await router.replace({ query: next.value === undefined ? {} : { next: next.value }, hash: '' });
    // asked first: whose account, and a yes on this device, before the link is used
    if (!(await form.askPhoneSignIn(phone))) { linkProblem.value = form.problem.value; }
  }
  const code = fromFragment(SIGN_IN_HANDOFF_KEY);
  if (code !== undefined) {
    // the code leaves the address bar (and the history entry) before anything else runs
    await router.replace({ query: next.value === undefined ? {} : { next: next.value }, hash: '' });
    if (await form.finishHandoff(code)) { await router.replace(next.value ?? links.chat()); return; }
    linkProblem.value = form.problem.value;
  }
  void form.load();
});

/** The browser's `PasswordCredential`, where it has one. */
type PasswordCredentialCtor = new (data: { id: string; password: string; name?: string }) => Credential;

/** Whether the browser's `PasswordCredential` is there (it is missing from TypeScript's DOM types). */
function isCredentialCtor(value: unknown): value is PasswordCredentialCtor {
  return typeof value === 'function';
}

/** Offer the browser the email and password to save; best effort, and only where the browser takes it. */
async function offerToSave(email: string, password: string): Promise<void> {
  const Ctor: unknown = Reflect.get(window, 'PasswordCredential');
  if (!isCredentialCtor(Ctor) || !window.isSecureContext) { return; }
  try {
    await navigator.credentials.store(new Ctor({ id: email, password, name: email }));
  } catch {
    // the browser said no, or the person dismissed it
  }
}

/** A phone sign-in link is waiting for the person's yes: the form steps aside. */
const asking = computed(() => form.phoneAsk.value !== undefined);

/** The person said yes to the phone sign-in link. */
async function allowPhone(): Promise<void> {
  const ask = form.phoneAsk.value;
  if (ask === undefined) { return; }
  if (await form.finishPhoneSignIn(ask.token)) { await router.replace(next.value ?? links.chat()); return; }
  linkProblem.value = form.problem.value;
}

async function submit(): Promise<void> {
  if (await form.submit(input)) {
    if (input.remember) { await offerToSave(input.email, input.password); }
    await router.replace(next.value ?? links.chat());
  }
}
</script>

<template>
  <div class="wrap">
    <div class="card">
      <AppBrand class="brand" :name="hubName" :size="36" />
      <template v-if="form.loading.value">
        <UiSkeleton shape="lines" :lines="1" />
        <UiSkeleton shape="block" :size="40" />
        <UiSkeleton shape="block" :size="40" />
        <UiSkeleton shape="block" :size="40" />
      </template>
      <div v-else class="body">
        <div class="titles">
          <h1 class="title">{{ form.needsAdmin ? 'Set up your hub' : 'Welcome back' }}</h1>
          <p class="lead">{{ form.needsAdmin ? 'Make the admin account. You can add people later.' : `Sign in to ${hubName}.` }}</p>
        </div>
        <UiBanner v-if="problem !== ''" tone="danger" data-testid="sign-in-problem">{{ problem }}</UiBanner>
        <div v-if="form.phoneAsk.value" class="phone-ask" data-testid="phone-sign-in-ask">
          <p><strong>Sign in as {{ form.phoneAsk.value.name }} on this device?</strong></p>
          <p class="lead">{{ form.phoneAsk.value.email }} made this link on another device. Say yes only if it was you, on your own phone.</p>
          <div class="phone-actions">
            <UiButton variant="ghost" data-testid="phone-sign-in-decline" @click="form.declinePhoneSignIn()">Not now</UiButton>
            <UiButton variant="primary" :loading="form.busy.value" data-testid="phone-sign-in-allow" @click="allowPhone">Allow</UiButton>
          </div>
        </div>

        <nav v-if="providers.length > 0 && !asking" class="providers" aria-label="Sign in with">
          <a v-for="provider in providers" :key="provider.id" class="provider" :href="startHref(provider.href)" :data-testid="`sso-${provider.id}`">
            <UiIcon name="key" :size="18" />
            <span>Continue with {{ provider.label }}</span>
            <UiIcon class="go" name="arrow-right" :size="16" />
          </a>
        </nav>
        <button
          v-if="providers.length > 0 && !passwordOpen && !asking" type="button" class="password-toggle" data-testid="password-toggle" :aria-expanded="passwordOpen"
          @click="passwordOpen = true"
        >
          Admin? Sign in with a password
        </button>

        <form v-if="showPassword && !asking" class="form" method="post" action="" novalidate data-testid="sign-in-form" @submit.prevent="submit">
          <p v-if="providers.length > 0" class="divider"><span>Break-glass password</span></p>
          <UiInput
            v-if="form.needsAdmin" v-model="input.setup" label="Setup code" name="setup" autocomplete="off" required data-testid="setup-code"
            hint="Printed in the hub’s log when it started, and saved in its data folder as setup-code.txt." :error="form.fields.value.setup ?? ''"
          />
          <UiInput v-if="form.needsAdmin" v-model="input.name" label="Your name" name="name" autocomplete="name" required :error="form.fields.value.name ?? ''" autofocus />
          <UiInput v-model="input.email" label="Email" name="username" type="email" autocomplete="username" required :error="form.fields.value.email ?? ''" :autofocus="!form.needsAdmin && input.email === ''" />
          <UiInput
            v-model="input.password" label="Password" name="password" type="password" revealable :autocomplete="form.needsAdmin ? 'new-password' : 'current-password'" required
            :autofocus="!form.needsAdmin && input.email !== ''"
            :hint="form.needsAdmin ? 'At least 8 characters.' : ''" :error="form.fields.value.password ?? ''"
          />
          <label class="remember">
            <input v-model="input.remember" type="checkbox" name="remember" data-testid="remember-me" />
            <span>Remember me</span>
          </label>
          <UiButton type="submit" :variant="providers.length > 0 ? 'secondary' : 'primary'" size="lg" block :loading="form.busy.value">{{ form.needsAdmin ? 'Create account and sign in' : 'Sign in' }}</UiButton>
          <p v-if="!form.needsAdmin && form.problem.value !== ''" class="forgot" data-testid="sign-in-forgot">
            Forgot your password? Whoever runs this hub can set a new one with <code>fnloom reset-password</code>.
          </p>
        </form>
      </div>
      <p v-if="version !== ''" class="version" data-testid="hub-version">{{ hubName }} · {{ version }}</p>
    </div>
  </div>
</template>

<style scoped>
.wrap {
  min-height: 100%; display: grid; place-items: center; padding: max(var(--space-5), var(--safe-top)) var(--space-4) max(var(--space-5), var(--safe-bottom));
  background: radial-gradient(1200px 600px at 50% -10%, var(--accent-soft), transparent 70%);
}
.card {
  width: min(400px, 100%); display: grid; gap: var(--space-4); padding: var(--space-6); background: var(--surface);
  border: 1px solid var(--border); border-radius: var(--radius-xl); box-shadow: var(--shadow-lg); animation: ui-rise-in var(--slow) var(--ease);
}
.brand { margin-bottom: var(--space-1); }
.body, .form { display: grid; gap: var(--space-4); animation: ui-fade-in var(--medium) var(--ease); }
.titles { display: grid; gap: var(--space-1); }
.title { margin: 0; font-size: var(--text-2xl); font-weight: var(--weight-strong); }
.lead { margin: 0; color: var(--text-dim); }
.forgot { margin: 0; color: var(--text-dim); font-size: var(--text-sm); text-align: center; }
.phone-ask { display: grid; gap: var(--space-3); padding: var(--space-4); border: 1px solid var(--border-strong); border-radius: var(--radius); }
.phone-ask p { margin: 0; }
.phone-actions { display: flex; justify-content: flex-end; gap: var(--space-2); }
.providers { display: grid; gap: var(--space-2); }
.provider {
  display: grid; grid-template-columns: auto minmax(0, 1fr) auto; align-items: center; gap: var(--space-3); min-height: 48px; padding: 0 var(--space-4);
  border: 1px solid var(--border-strong, var(--border)); border-radius: var(--radius-lg); background: var(--surface); color: var(--text);
  font-weight: var(--weight-medium); text-decoration: none;
  transition: border-color var(--fast) var(--ease), background-color var(--fast) var(--ease), transform var(--fast) var(--ease), box-shadow var(--fast) var(--ease);
}
.provider:hover { border-color: var(--accent); background: var(--accent-soft); box-shadow: var(--shadow-sm); }
.provider:active { transform: translateY(1px); }
.provider:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.provider .go { color: var(--text-faint); transition: transform var(--fast) var(--ease), color var(--fast) var(--ease); }
.provider:hover .go { color: var(--accent); transform: translateX(2px); }
.password-toggle {
  justify-self: center; min-height: 32px; padding: 0 var(--space-2); border: 0; background: transparent; color: var(--text-dim); font-size: var(--text-sm);
  cursor: pointer; text-decoration: underline; text-underline-offset: 3px;
}
.password-toggle:hover { color: var(--text); }
.divider { display: flex; align-items: center; gap: var(--space-3); margin: 0; color: var(--text-faint); font-size: var(--text-xs); text-transform: uppercase; letter-spacing: 0.06em; }
.divider::before, .divider::after { content: ''; flex: 1; height: 1px; background: var(--border); }
.remember { display: flex; align-items: center; gap: var(--space-2); width: fit-content; min-height: 32px; cursor: pointer; color: var(--text-dim); }
.remember input { width: 18px; height: 18px; margin: 0; accent-color: var(--accent); cursor: pointer; }
.version { margin: 0; color: var(--text-faint); font-size: var(--text-xs); text-align: center; }
@media (max-width: 420px) { .card { padding: var(--space-5); } }
</style>
