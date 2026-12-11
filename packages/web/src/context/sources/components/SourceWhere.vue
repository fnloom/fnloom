<script setup lang="ts">
/**
 * The add-source wizard's "Sign in and location" step, for a kind that signs in or asks where its files are (a
 * repository, a branch, a folder). Sign-in: the person's own sign-ins for the kind to choose from, a new one started in
 * another tab (through fnloom.com, or this hub's own app for the provider when it has one) and picked up when this tab
 * gets focus again, a sign-in with a code through fnloom.com (first on plain http at a network address, which fnloom.com
 * can't send a browser back to), or a pasted token (with a self-hosted server's address). Location: each field in order, typed, or
 * chosen from the service's own values a level at a time (open a folder, go back up, choose the folder you are in).
 * When the service says the sign-in must be made again, it says so above the sign-in buttons.
 */
import { safeHref } from '@fnloom/sdk';
import { PROVIDER_LABELS, type ConnectionView, type SourceChoice, type SourceKindInfo } from '@fnloom/core';
import { computed, onMounted, onUnmounted, ref, shallowRef } from 'vue';
import { UiBanner, UiButton, UiInput } from '../../../ui/index.ts';
import { readLocation, withLocationField } from '../logic/sources.ts';
import type { SignInWays, SourcesStore } from '../state/sources.ts';
import SecureAddressHelp from '../../../components/SecureAddressHelp.vue';
import CodeSignInDialog from '../../../connect/CodeSignInDialog.vue';
import { codeFirst } from '../../../connect/logic.ts';

const props = withDefaults(defineProps<{
  store: SourcesStore;
  info: SourceKindInfo;
  location: Readonly<Record<string, string>>;
  /** The sign-in chosen ('' for none). */
  connection: string;
  /** Open on "Sign in again" (a source paused because its sign-in stopped working). */
  reconnect?: boolean;
  /** The app path the sign-in tab comes back to. */
  returnTo?: string;
}>(), { reconnect: false, returnTo: '/context?tab=sources&signedIn=1' });
const emit = defineEmits<{ 'update:location': [location: Record<string, string>]; 'update:connection': [connection: string] }>();

const connections = shallowRef<readonly ConnectionView[]>([]);
const listing = ref(false);
const listProblem = ref('');
const ways = ref<SignInWays>({ fnloom: true, hub: false });
const signInAgain = ref(props.reconnect);
/** A sign-in tab is open: its sign-in shows up when this tab gets focus again. */
const waiting = ref(false);
const problem = ref('');
const token = ref('');
const server = ref('');
const tokenProblem = ref('');
/** The words for the values chosen from a list, by field (the value itself is shown when there are none). */
const labels = ref<Record<string, string>>({});

/** The field whose values are open, the levels opened in it (a folder in a folder), and what that level holds. */
interface Browsing {
  readonly field: string;
  readonly trail: readonly SourceChoice[];
  readonly options: readonly SourceChoice[];
  readonly loading: boolean;
  readonly problem: string;
}
const browsing = ref<Browsing | undefined>(undefined);

const connect = computed(() => props.info.connect);
const provider = computed(() => (connect.value === undefined ? '' : PROVIDER_LABELS[connect.value.provider]));
const fields = computed(() => props.info.location ?? []);
const needsSignIn = computed(() => connect.value !== undefined && props.connection === '');

/** This page is on plain http at a network address: fnloom.com can't send the browser back, so the code comes first. */
const preferCode = codeFirst(window.location);
/** The sign-in buttons: through fnloom.com, with a code, and this hub's own app when it has one (each named only when both are offered). */
const signInButtons = computed(() => {
  const both = ways.value.fnloom && ways.value.hub;
  const buttons: Array<{ readonly via: 'fnloom' | 'hub' | 'code' | undefined; readonly label: string; readonly testid: string }> = [];
  if (ways.value.fnloom || !ways.value.hub) { buttons.push({ via: both ? 'fnloom' : undefined, label: 'Connect through fnloom.com', testid: 'source-signin-fnloom' }); }
  if (ways.value.fnloom) {
    const code = { via: 'code' as const, label: 'Sign in with a code', testid: 'source-signin-code' };
    if (preferCode) { buttons.unshift(code); } else { buttons.splice(1, 0, code); }
  }
  if (ways.value.hub) { buttons.push({ via: both ? 'hub' : undefined, label: `Use this hub’s ${provider.value} app`, testid: 'source-signin-hub' }); }
  return buttons;
});
/** The code sign-in dialog is open. */
const codeOpen = ref(false);
function beginCode() { return props.store.startCodeSignIn(props.info.kind); }
/** A code sign-in finished: the person's sign-ins are read again, and the new one is chosen. */
async function codeConnected(): Promise<void> {
  signInAgain.value = false;
  await refresh();
}

function choose(id: string): void {
  emit('update:connection', id);
  browsing.value = undefined;
}

/** Load the person's sign-ins: the only one is chosen at first, and one that appeared since (a sign-in just made) is chosen. */
let loaded = false;
async function refresh(): Promise<void> {
  if (connect.value === undefined) { return; }
  const before = new Set(connections.value.map((one) => one.id));
  listing.value = true;
  const result = await props.store.connections(props.info.kind);
  listing.value = false;
  if (!result.ok) { listProblem.value = result.problem; return; }
  listProblem.value = '';
  connections.value = result.value;
  const ready = result.value.filter((one) => one.status === 'connected');
  if (!loaded) {
    loaded = true;
    const [only] = ready;
    if (props.connection === '' && ready.length === 1 && only !== undefined) { choose(only.id); }
    return;
  }
  const fresh = ready.find((one) => !before.has(one.id));
  if (fresh !== undefined) { waiting.value = false; signInAgain.value = false; choose(fresh.id); }
}

/** A choice's page was opened (the Drive picker): its choices are asked for again when this tab gets focus back. */
let relist = false;
function linkOpened(): void { relist = true; }

function focused(): void {
  void refresh();
  if (relist && browsing.value !== undefined) { relist = false; void load({ ...browsing.value }); }
}

onMounted(async () => {
  if (connect.value === undefined) { return; }
  window.addEventListener('focus', focused);
  await Promise.all([refresh(), props.store.signInWays(connect.value.provider, connect.value.scopes, connect.value.fnloomScopes).then((found) => { ways.value = found; })]);
});
onUnmounted(() => { window.removeEventListener('focus', focused); });

/** Start a sign-in and open the provider in a new tab (this tab when the browser blocks it). */
async function signIn(via: 'fnloom' | 'hub' | 'code' | undefined): Promise<void> {
  problem.value = '';
  if (via === 'code') { codeOpen.value = true; return; }
  const started = await props.store.startSignIn(props.info.kind, props.returnTo, via);
  if (!started.ok) { problem.value = started.problem; return; }
  // never a `javascript:` or `data:` address
  const href = safeHref(started.value);
  if (href === undefined) { problem.value = 'The sign-in address isn’t a web address.'; return; }
  const opened = window.open(href, '_blank');
  if (opened === null) { window.location.assign(href); return; }
  // the sign-in tab can't reach back into this one
  try { opened.opener = null; } catch { /* a browser where it can't be cut */ }
  waiting.value = true;
}

async function paste(): Promise<void> {
  tokenProblem.value = '';
  const value = token.value.trim();
  const address = server.value.trim();
  if (value === '') { tokenProblem.value = 'Paste the token.'; return; }
  if (address !== '' && !/^https?:\/\/[^\s/]+/i.test(address)) { tokenProblem.value = 'The server address starts with https://, like https://git.example.com.'; return; }
  const made = await props.store.pasteToken(props.info.kind, value, address === '' ? undefined : address);
  if (!made.ok) { tokenProblem.value = made.problem; return; }
  connections.value = [...connections.value.filter((one) => one.id !== made.value.id), made.value];
  token.value = '';
  signInAgain.value = false;
  choose(made.value.id);
}

function setField(name: string, value: string, label?: string): void {
  labels.value = { ...labels.value, [name]: label ?? value };
  emit('update:location', withLocationField(props.info, props.location, name, value));
}

/** The fields before one, as the service is asked for its values (another repository has other folders). */
function before(field: string): Record<string, string> {
  const at = fields.value.findIndex((one) => one.name === field);
  const names = new Set(fields.value.slice(0, Math.max(0, at)).map((one) => one.name));
  return Object.fromEntries(Object.entries(readLocation(props.location)).filter(([key]) => names.has(key)));
}

/** Whether a field's values are still open (the person may have closed them while they loaded). */
const browsingOpen = (): boolean => browsing.value !== undefined;
/** Counts the levels asked for, so an answer that came after another was asked for is dropped. */
let asked = 0;
async function load(next: Browsing): Promise<void> {
  const mine = ++asked;
  browsing.value = { ...next, loading: true, problem: '' };
  const parent = next.trail.at(-1)?.value;
  const found = await props.store.choices(props.info.kind, next.field, before(next.field), props.connection, parent);
  if (mine !== asked || !browsingOpen()) { return; }
  if (found.ok) { browsing.value = { ...next, options: found.value, loading: false, problem: '' }; return; }
  if (found.signIn) { signInAgain.value = true; }
  browsing.value = { ...next, options: [], loading: false, problem: found.problem };
}

function browse(field: string): void { void load({ field, trail: [], options: [], loading: true, problem: '' }); }
function openChoice(choice: SourceChoice): void { if (browsing.value !== undefined) { void load({ ...browsing.value, trail: [...browsing.value.trail, choice] }); } }
/** Go back to a level: 0 is the top. */
function up(level: number): void { if (browsing.value !== undefined) { void load({ ...browsing.value, trail: browsing.value.trail.slice(0, level) }); } }
function pick(choice: SourceChoice): void {
  if (browsing.value === undefined) { return; }
  setField(browsing.value.field, choice.value, browsing.value.trail.length === 0 ? choice.label : [...browsing.value.trail.map((one) => one.label), choice.label].join(' / '));
  browsing.value = undefined;
}
/** Choose the level open now (the folder you are in). */
function pickHere(): void {
  const trail = browsing.value?.trail ?? [];
  const here = trail.at(-1);
  if (browsing.value === undefined || here === undefined) { return; }
  setField(browsing.value.field, here.value, trail.map((one) => one.label).join(' / '));
  browsing.value = undefined;
}

const accountLine = (one: ConnectionView): string => [one.account?.detail, one.status === 'connected' ? undefined : one.status === 'pending' ? 'Waiting for sign-in' : 'Needs signing in again'].filter((part) => part !== undefined && part !== '').join(' · ');
</script>

<template>
  <div class="where" data-testid="source-where">
    <section v-if="connect !== undefined" class="part" aria-label="Sign-in">
      <h4>Sign in to {{ provider }}</h4>
      <UiBanner v-if="signInAgain" tone="warn" data-testid="source-signin-again">
        Sign in again: the {{ provider }} sign-in stopped working (it ran out, or access was taken back). Choose a working one or connect again below.
      </UiBanner>
      <p v-if="listing && connections.length === 0" class="dim">Loading your sign-ins…</p>
      <p v-else-if="listProblem !== ''" class="error">{{ listProblem }}</p>
      <div v-else-if="connections.length > 0" class="accounts" role="radiogroup" aria-label="Your sign-ins" data-testid="source-connections">
        <label v-for="one in connections" :key="one.id" class="account" :class="{ on: connection === one.id }" :data-connection="one.id">
          <input type="radio" name="source-connection" :value="one.id" :checked="connection === one.id" @change="choose(one.id)" />
          <span class="account-text">
            <strong>{{ one.account?.label ?? 'An account' }}</strong>
            <span v-if="accountLine(one) !== ''" class="dim">{{ accountLine(one) }}</span>
          </span>
        </label>
      </div>
      <p v-else class="dim">You haven’t signed in to {{ provider }} here yet.</p>
      <div class="row">
        <UiButton
          v-for="(button, i) in signInButtons" :key="button.testid" :variant="i === 0 && connections.length === 0 ? 'primary' : 'secondary'" icon="link"
          :loading="store.signingIn.busy.value" :data-testid="button.testid" @click="signIn(button.via)"
        >
          {{ button.label }}
        </UiButton>
        <UiButton variant="ghost" size="sm" icon="refresh" :loading="listing" data-testid="source-signin-refresh" @click="refresh">Refresh</UiButton>
      </div>
      <p v-if="waiting" class="dim" data-testid="source-signin-waiting">Finish signing in in the new tab, then come back: your sign-in shows up here.</p>
      <p v-if="ways.why" class="dim" data-testid="source-signin-why">{{ ways.why }}</p>
      <p v-if="problem !== ''" class="error" role="alert">{{ problem }}</p>
      <SecureAddressHelp :problem="problem" :code="ways.fnloom ? () => signIn('code') : undefined" />
      <CodeSignInDialog
        v-if="codeOpen" v-model:open="codeOpen" :provider="provider" :begin="beginCode" :status="(id) => store.codeStatus(id)" :cancel="(id) => store.cancelCode(id)"
        @connected="codeConnected"
      />
      <p class="dim">Through fnloom.com, the sign-in is passed to this hub sealed, so only this hub can read it; fnloom.com keeps nothing.</p>
      <details v-if="connect.tokenPaste" class="paste" data-testid="source-token">
        <summary>Paste a token instead</summary>
        <div class="paste-form">
          <UiInput v-model="token" type="password" label="Token" autocomplete="off" data-testid="source-token-value" />
          <UiInput v-model="server" type="url" label="Server address (self-hosted only)" placeholder="https://git.example.com" data-testid="source-token-server" />
          <div><UiButton variant="secondary" icon="key" :loading="store.signingIn.busy.value" data-testid="source-token-use" @click="paste">Use this token</UiButton></div>
          <p v-if="tokenProblem !== ''" class="error" role="alert">{{ tokenProblem }}</p>
        </div>
      </details>
    </section>

    <section v-if="fields.length > 0" class="part" aria-label="Location">
      <h4>Where its files are</h4>
      <template v-for="field in fields" :key="field.name">
        <UiInput
          v-if="field.pick !== true" :model-value="location[field.name] ?? ''" :label="field.label" :hint="field.hint ?? ''" :required="field.required === true"
          :data-testid="`source-where-${field.name}`" @update:model-value="setField(field.name, $event)"
        />
        <div v-else class="pick" :data-testid="`source-where-${field.name}`">
          <span class="pick-label">{{ field.label }}<span v-if="field.required" aria-hidden="true"> *</span></span>
          <div class="row">
            <span class="chosen" data-testid="source-where-chosen">{{ (location[field.name] ?? '') === '' ? 'Nothing chosen' : (labels[field.name] ?? location[field.name]) }}</span>
            <UiButton size="sm" variant="secondary" icon="folder" :disabled="needsSignIn" data-testid="source-browse" @click="browse(field.name)">Choose…</UiButton>
            <UiButton v-if="(location[field.name] ?? '') !== '' && field.required !== true" size="sm" variant="ghost" @click="setField(field.name, '')">Clear</UiButton>
          </div>
          <p v-if="field.hint" class="dim">{{ field.hint }}</p>
          <p v-if="needsSignIn" class="dim">Sign in first to choose.</p>
          <div v-if="browsing?.field === field.name" class="browser" data-testid="source-choices">
            <nav class="trail" aria-label="Where you are">
              <button type="button" class="crumb" data-testid="source-choices-top" @click="up(0)">Top</button>
              <template v-for="(level, i) in browsing.trail" :key="level.value">
                <span aria-hidden="true">›</span>
                <button type="button" class="crumb" data-testid="source-choices-level" @click="up(i + 1)">{{ level.label }}</button>
              </template>
            </nav>
            <div v-if="browsing.trail.length > 0" class="row">
              <UiButton size="sm" variant="ghost" icon="chevron-left" data-testid="source-choices-up" @click="up(browsing.trail.length - 1)">Up</UiButton>
              <UiButton size="sm" variant="primary" icon="check" data-testid="source-choices-here" @click="pickHere">Choose {{ browsing.trail.at(-1)?.label }}</UiButton>
            </div>
            <p v-if="browsing.loading" class="dim">Loading…</p>
            <p v-else-if="browsing.problem !== ''" class="error" role="alert" data-testid="source-choices-problem">{{ browsing.problem }}</p>
            <p v-else-if="browsing.options.length === 0" class="dim">Nothing here.</p>
            <ul v-else class="options">
              <li v-for="option in browsing.options" :key="option.value" :data-choice="option.value">
                <a v-if="option.link !== undefined && safeHref(option.link) !== undefined" class="choice link" :href="safeHref(option.link)" target="_blank" rel="noopener noreferrer" data-testid="source-choice-link" @click="linkOpened">
                  <span>{{ option.label }}</span><span v-if="option.hint" class="dim">{{ option.hint }}</span>
                </a>
                <button v-else-if="option.link === undefined" type="button" class="choice" data-testid="source-choice" @click="pick(option)">
                  <span>{{ option.label }}</span><span v-if="option.hint" class="dim">{{ option.hint }}</span>
                </button>
                <UiButton v-if="option.more" size="sm" variant="ghost" icon="chevron-right" :aria-label="`Open ${option.label}`" data-testid="source-choice-open" @click="openChoice(option)">Open</UiButton>
              </li>
            </ul>
            <div><UiButton size="sm" variant="ghost" @click="browsing = undefined">Close</UiButton></div>
          </div>
        </div>
      </template>
    </section>
  </div>
</template>

<style scoped>
.where { display: grid; gap: var(--space-4); }
.part { display: grid; gap: var(--space-2); }
h4 { margin: 0; font-size: var(--text-sm); }
p { margin: 0; }
.dim { color: var(--text-dim); font-size: var(--text-sm); }
.error { color: var(--danger); font-size: var(--text-sm); }
.row { display: flex; flex-wrap: wrap; gap: var(--space-2); align-items: center; }
.accounts { display: grid; gap: var(--space-1); }
.account { display: flex; gap: var(--space-2); align-items: flex-start; padding: var(--space-2) var(--space-3); border: 1px solid var(--border); border-radius: var(--radius-md); background: var(--surface); cursor: pointer; }
.account.on { border-color: var(--accent); }
.account-text { display: grid; gap: 2px; min-width: 0; overflow-wrap: anywhere; }
.paste summary { cursor: pointer; font-size: var(--text-sm); }
.paste-form { display: grid; gap: var(--space-2); margin-top: var(--space-2); }
.pick { display: grid; gap: var(--space-1); }
.pick-label { font-weight: var(--weight-medium); font-size: var(--text-sm); }
.chosen { flex: 1 1 12rem; min-width: 0; overflow-wrap: anywhere; }
.browser { display: grid; gap: var(--space-2); padding: var(--space-2) var(--space-3); border: 1px solid var(--border); border-radius: var(--radius-md); background: var(--surface); }
.trail { display: flex; flex-wrap: wrap; gap: var(--space-1); align-items: center; font-size: var(--text-sm); }
.crumb { padding: 0; border: 0; background: none; color: var(--accent); cursor: pointer; font: inherit; }
.options { display: grid; gap: 2px; margin: 0; padding: 0; list-style: none; max-height: 16rem; overflow-y: auto; }
.options li { display: flex; gap: var(--space-2); align-items: center; }
.choice { display: flex; flex: 1; gap: var(--space-2); min-width: 0; padding: var(--space-1) var(--space-2); border: 0; border-radius: var(--radius-sm); background: none; color: var(--text); text-align: left; cursor: pointer; font: inherit; overflow-wrap: anywhere; }
.choice:hover { background: var(--surface-2); }
a.choice.link { color: var(--accent, var(--text)); text-decoration: underline; }
</style>
