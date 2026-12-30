<script setup lang="ts">
/**
 * The add-source wizard's "Sign in and location" step, for a kind that signs in or asks where its files are (a
 * repository, a branch, a folder). Sign-in: the person's own sign-ins for the kind to choose from, a new one started in
 * another tab (through fnloom.com, or this hub's own app for the provider when it has one) and picked up when this tab
 * gets focus again, a sign-in with a code through fnloom.com (first on plain http at a network address, which fnloom.com
 * can't send a browser back to), or a pasted token (with a self-hosted server's address). Location: each field in order, typed, or
 * chosen from the service's own values a level at a time (open a folder, go back up, choose the folder you are in).
 * When the service says the sign-in must be made again, it says so above the sign-in buttons. A field that takes several
 * values (`multiple`: fs's folders) lists each one chosen with a way to take it out, and each choice adds one more.
 * A level's values are cards, one per value with its name on a line and what it is below: radio buttons for a field
 * that takes one (the one chosen stays marked, and the list stays open until Done, so arrow keys can move through it),
 * checkboxes for one that takes several. A per-instance kind's Instance list opens by itself while nothing is chosen.
 *
 * One sign-in for the connect page and the sources: the accounts listed are every one the person has with the kind's
 * provider, wherever they signed in (a calendar's connect page, another source), each once, the default marked and
 * chosen for them. With any, the sign-in buttons wait behind "Add another account"; with none, they show at once.
 * An account chosen that wasn't granted what the kind needs (it was connected for a calendar), or that needs signing in
 * again, offers to sign in to that same account again with the kind's access too, rather than a second sign-in.
 */
import { safeHref } from '@fnloom/sdk';
import { INSTANCE_FIELD, PROVIDER_LABELS, type ConnectionId, type SourceChoice, type SourceKindInfo, type SourceSignIn } from '@fnloom/core';
import { computed, onMounted, onUnmounted, ref, shallowRef } from 'vue';
import { UiBadge, UiBanner, UiButton, UiInput } from '../../../ui/index.ts';
import { locationValues } from '@fnloom/core';
import { readLocation, withLocationField, withLocationValue, withoutLocationValue } from '../logic/sources.ts';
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

const connections = shallowRef<readonly SourceSignIn[]>([]);
const listing = ref(false);
const listProblem = ref('');
const ways = ref<SignInWays>({ fnloom: true, hub: false });
const signInAgain = ref(props.reconnect);
/** A sign-in tab is open: its sign-in shows up when this tab gets focus again. */
const waiting = ref(false);
/** "Add another account" was pressed: the sign-in buttons show beside the person's accounts. */
const adding = ref(false);
/** The account being signed in to again (more access, or it ran out), until it comes back working. */
const renewing = ref<ConnectionId | undefined>(undefined);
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
/** A provider whose every account is its own address (Zendesk): a pasted token needs it. */
const addressed = computed(() => connect.value?.provider === 'zendesk');
const provider = computed(() => (connect.value === undefined ? '' : PROVIDER_LABELS[connect.value.provider]));
const fields = computed(() => props.info.location ?? []);
const needsSignIn = computed(() => connect.value !== undefined && props.connection === '');
/** The account chosen, as listed. */
const chosen = computed(() => connections.value.find((one) => one.id === props.connection));
/** The sign-in buttons show: no account yet, "Add another account" pressed, or a sign-in that stopped working. */
const showSignIn = computed(() => connections.value.length === 0 || adding.value || signInAgain.value);
/** What the chosen account lacks for this kind (`missing`: access it wasn't granted; `expired`: it needs signing in again), or nothing. */
const lacking = computed((): 'missing' | 'expired' | undefined => {
  const one = chosen.value;
  if (one === undefined) { return undefined; }
  if (one.status !== 'connected') { return 'expired'; }
  return (one.missingScopes ?? []).length > 0 ? 'missing' : undefined;
});
/** The words for the access a kind needs that the chosen account lacks: the kind's name. */
const kindWords = computed(() => props.info.label);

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
function beginCode() { return props.store.startCodeSignIn(props.info.kind, renewing.value); }
/** A code sign-in finished: the person's sign-ins are read again, and the new one is chosen. */
async function codeConnected(): Promise<void> {
  signInAgain.value = false;
  await refresh();
}

function choose(id: string): void {
  emit('update:connection', id);
  browsing.value = undefined;
}

/**
 * Load the person's accounts: the only one (else their default) is chosen at first, one that appeared since (a sign-in
 * just made) is chosen, and an account signed in to again stops the wait once it works for the kind.
 */
let loaded = false;
async function refresh(): Promise<void> {
  if (connect.value === undefined) { return; }
  const before = new Map(connections.value.map((one) => [one.id, one.updatedAt]));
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
    const first = ready.length === 1 ? only : ready.find((one) => one.isDefault === true);
    if (props.connection === '' && first !== undefined) { choose(first.id); }
    return;
  }
  const fresh = ready.find((one) => !before.has(one.id));
  if (fresh !== undefined) { waiting.value = false; signInAgain.value = false; adding.value = false; renewing.value = undefined; choose(fresh.id); return; }
  // "Add another account" signed in to an account the person already has: that one was renewed in place (one account
  // everywhere), with the kind's access too
  const added = adding.value ? ready.find((one) => one.updatedAt > (before.get(one.id) ?? one.updatedAt) && (one.missingScopes ?? []).length === 0) : undefined;
  if (added !== undefined) { waiting.value = false; adding.value = false; choose(added.id); return; }
  const again = renewing.value === undefined ? undefined : ready.find((one) => one.id === renewing.value && (one.missingScopes ?? []).length === 0);
  if (again !== undefined) { waiting.value = false; signInAgain.value = false; renewing.value = undefined; choose(again.id); }
}

/** A choice's page was opened (the Drive picker): its choices are asked for again when this tab gets focus back. */
let relist = false;
function linkOpened(): void { relist = true; }

function focused(): void {
  void refresh();
  if (relist && browsing.value !== undefined) { relist = false; void load({ ...browsing.value }); }
}

onMounted(async () => {
  openInstances();
  if (connect.value === undefined) { return; }
  window.addEventListener('focus', focused);
  await Promise.all([refresh(), props.store.signInWays(connect.value.provider, connect.value.scopes, connect.value.fnloomScopes).then((found) => { ways.value = found; })]);
});
onUnmounted(() => { window.removeEventListener('focus', focused); });

/**
 * Start a sign-in and open the provider in a new tab (this tab when the browser blocks it): another account, or with
 * `renew` one of the person's accounts again, asking for what it has and what this kind needs too.
 */
async function signIn(via: 'fnloom' | 'hub' | 'code' | undefined, renew?: ConnectionId): Promise<void> {
  problem.value = '';
  renewing.value = renew;
  if (via === 'code') { codeOpen.value = true; return; }
  const started = await props.store.startSignIn(props.info.kind, props.returnTo, via, renew);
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

/** Sign in to the chosen account again, the first way offered, with what this kind needs too. */
function signInChosenAgain(): void {
  const one = chosen.value;
  if (one !== undefined) { void signIn(signInButtons.value[0]?.via, one.id); }
}

async function paste(): Promise<void> {
  tokenProblem.value = '';
  const value = token.value.trim();
  const address = server.value.trim();
  if (value === '') { tokenProblem.value = 'Paste the token.'; return; }
  if (address !== '' && !/^https?:\/\/[^\s/]+/i.test(address)) { tokenProblem.value = 'The server address starts with https://, like https://git.example.com.'; return; }
  if (address === '' && addressed.value) { tokenProblem.value = 'Enter your Zendesk address, like https://yourcompany.zendesk.com.'; return; }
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

/** Whether a field takes several values. */
const many = (name: string): boolean => fields.value.some((field) => field.name === name && field.multiple === true);
/** The words for one value of a field that takes several. */
const valueLabels = ref<Record<string, string>>({});
/** Choose a value: one more for a field that takes several, else the field's value. */
function choose1(name: string, value: string, label: string): void {
  if (!many(name)) { setField(name, value, label); return; }
  valueLabels.value = { ...valueLabels.value, [value]: label };
  emit('update:location', withLocationField(props.info, props.location, name, withLocationValue(props.location[name], value)));
}
function unchoose(name: string, value: string): void {
  emit('update:location', withLocationField(props.info, props.location, name, withoutLocationValue(props.location[name], value)));
}

/** The fields before one, as the service is asked for its values (another repository has other folders). */
function before(field: string): Record<string, string> {
  const at = fields.value.findIndex((one) => one.name === field);
  const names = new Set(fields.value.slice(0, Math.max(0, at)).map((one) => one.name));
  return Object.fromEntries(Object.entries(readLocation(props.location)).filter(([key]) => names.has(key)));
}

/** A required pick field before this one that is still empty (the instance before its folders), in words, or ''. */
function missingBefore(field: string): string {
  const at = fields.value.findIndex((one) => one.name === field);
  const empty = fields.value.slice(0, Math.max(0, at)).find((one) => one.required === true && one.pick === true && (props.location[one.name] ?? '').trim() === '');
  return empty === undefined ? '' : `Choose the ${empty.label.toLowerCase()} first.`;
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
/**
 * Choose a value from the list: a field that takes one keeps its list open with the value marked (Done closes it), so
 * arrow keys can move through the radio buttons; a field that takes several stays open where it is, for the next one.
 */
function pick(choice: SourceChoice): void {
  if (browsing.value === undefined) { return; }
  const field = browsing.value.field;
  choose1(field, choice.value, browsing.value.trail.length === 0 ? choice.label : [...browsing.value.trail.map((one) => one.label), choice.label].join(' / '));
}
/** Tick or untick a value of a field that takes several (its checkbox). */
function toggle(choice: SourceChoice, event: Event): void {
  if (browsing.value === undefined) { return; }
  if (event.target instanceof HTMLInputElement && event.target.checked) { pick(choice); return; }
  unchoose(browsing.value.field, choice.value);
}
/** Whether a value is the one chosen (or one of those chosen) for a field. */
function isChosen(field: string, value: string): boolean {
  return many(field) ? locationValues(props.location[field]).includes(value) : (props.location[field] ?? '') === value;
}
/** The list open is one level with nothing to open (an instance list): no trail, and no frame around the cards. */
const flat = (open: Browsing): boolean => open.trail.length === 0 && !open.options.some((option) => option.more === true);
/** Whether a field has a value chosen. */
const isChosenAny = (field: string): boolean => locationValues(props.location[field]).length > 0;
/** A per-instance kind's Instance list opens by itself while nothing is chosen: there is nothing to type. */
function openInstances(): void {
  const first = fields.value.find((field) => field.pick === true);
  if (first?.name === INSTANCE_FIELD && (props.location[INSTANCE_FIELD] ?? '') === '' && !needsSignIn.value && browsing.value === undefined) { browse(INSTANCE_FIELD); }
}
/** Choose the level open now (the folder you are in). */
function pickHere(): void {
  const trail = browsing.value?.trail ?? [];
  const here = trail.at(-1);
  if (browsing.value === undefined || here === undefined) { return; }
  choose1(browsing.value.field, here.value, trail.map((one) => one.label).join(' / '));
  if (!many(browsing.value.field)) { browsing.value = undefined; }
}

const accountLine = (one: SourceSignIn): string => [
  one.account?.detail, one.status === 'connected' ? ((one.missingScopes ?? []).length > 0 ? `Needs ${kindWords.value} access` : undefined) : one.status === 'pending' ? 'Waiting for sign-in' : 'Needs signing in again',
].filter((part) => part !== undefined && part !== '').join(' · ');
</script>

<template>
  <div class="where" data-testid="source-where">
    <section v-if="connect !== undefined" class="part" aria-label="Sign-in">
      <h4>{{ connections.length > 0 ? `Your ${provider} accounts` : `Sign in to ${provider}` }}</h4>
      <UiBanner v-if="signInAgain" tone="warn" data-testid="source-signin-again">
        Sign in again: the {{ provider }} sign-in stopped working (it ran out, or access was taken back). Choose a working one or connect again below.
      </UiBanner>
      <p v-if="listing && connections.length === 0" class="dim">Loading your sign-ins…</p>
      <p v-else-if="listProblem !== ''" class="error">{{ listProblem }}</p>
      <div v-else-if="connections.length > 0" class="accounts" role="radiogroup" aria-label="Your sign-ins" data-testid="source-connections">
        <label v-for="one in connections" :key="one.id" class="account" :class="{ on: connection === one.id }" :data-connection="one.id">
          <input type="radio" name="source-connection" :value="one.id" :checked="connection === one.id" @change="choose(one.id)" />
          <span class="account-text">
            <span class="account-name">
              <strong>{{ one.account?.label ?? 'An account' }}</strong>
              <UiBadge v-if="one.isDefault === true" tone="accent" data-testid="source-connection-default">Default</UiBadge>
            </span>
            <span v-if="accountLine(one) !== ''" class="dim">{{ accountLine(one) }}</span>
          </span>
        </label>
      </div>
      <p v-else class="dim">You haven’t signed in to {{ provider }} here yet.</p>
      <UiBanner v-if="lacking !== undefined && !signInAgain" tone="warn" data-testid="source-connection-lacks">
        <template v-if="lacking === 'missing'">
          {{ chosen?.account?.label ?? 'This account' }} hasn’t allowed {{ kindWords }} access yet (it was connected for something else). Sign in to it again to allow it too; it keeps working where it’s used now.
        </template>
        <template v-else>{{ chosen?.account?.label ?? 'This account' }} needs signing in again (it ran out, or access was taken back).</template>
        <div class="banner-action">
          <UiButton size="sm" variant="primary" icon="link" :loading="store.signingIn.busy.value" data-testid="source-connection-renew" @click="signInChosenAgain">
            {{ lacking === 'missing' ? `Allow ${kindWords} access` : 'Sign in again' }}
          </UiButton>
        </div>
      </UiBanner>
      <div v-if="!showSignIn" class="row">
        <UiButton variant="secondary" icon="plus" data-testid="source-add-account" @click="adding = true">Add another account</UiButton>
        <UiButton variant="ghost" size="sm" icon="refresh" :loading="listing" data-testid="source-signin-refresh" @click="refresh">Refresh</UiButton>
      </div>
      <div v-else class="row">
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
      <p v-if="showSignIn" class="dim">Through fnloom.com, the sign-in is passed to this hub sealed, so only this hub can read it; fnloom.com keeps nothing.</p>
      <details v-if="connect.tokenPaste && showSignIn" class="paste" data-testid="source-token">
        <summary>Paste a token instead</summary>
        <div class="paste-form">
          <UiInput
            v-model="token" type="password" label="Token" autocomplete="off" data-testid="source-token-value"
            :hint="addressed ? 'An API token as you@example.com/token:YOUR_TOKEN (Admin Center › Apps and integrations › Zendesk API), or an OAuth access token.' : ''"
          />
          <UiInput
            v-model="server" type="url" :label="addressed ? 'Your Zendesk address' : 'Server address (self-hosted only)'"
            :placeholder="addressed ? 'https://yourcompany.zendesk.com' : 'https://git.example.com'" data-testid="source-token-server"
          />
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
          <template v-if="field.multiple === true">
            <ul v-if="locationValues(location[field.name]).length > 0" class="values" data-testid="source-where-values">
              <li v-for="value in locationValues(location[field.name])" :key="value" :data-value="value">
                <span class="chosen">{{ valueLabels[value] ?? value }}</span>
                <UiButton size="sm" variant="ghost" icon="x" :aria-label="`Take out ${value}`" data-testid="source-where-unchoose" @click="unchoose(field.name, value)">Take out</UiButton>
              </li>
            </ul>
            <p v-else class="dim" data-testid="source-where-chosen">Nothing chosen</p>
            <div v-if="browsing?.field !== field.name" class="row">
              <UiButton size="sm" variant="secondary" icon="folder" :disabled="needsSignIn || missingBefore(field.name) !== ''" data-testid="source-browse" @click="browse(field.name)">
                {{ locationValues(location[field.name]).length > 0 ? 'Add another…' : 'Choose…' }}
              </UiButton>
            </div>
          </template>
          <div v-else-if="browsing?.field !== field.name" class="row">
            <span class="chosen" data-testid="source-where-chosen">{{ (location[field.name] ?? '') === '' ? 'Nothing chosen' : (labels[field.name] ?? location[field.name]) }}</span>
            <UiButton size="sm" variant="secondary" icon="folder" :disabled="needsSignIn || missingBefore(field.name) !== ''" data-testid="source-browse" @click="browse(field.name)">
              {{ (location[field.name] ?? '') === '' ? 'Choose…' : 'Change…' }}
            </UiButton>
            <UiButton v-if="(location[field.name] ?? '') !== '' && field.required !== true" size="sm" variant="ghost" @click="setField(field.name, '')">Clear</UiButton>
          </div>
          <p v-if="missingBefore(field.name) !== ''" class="dim">{{ missingBefore(field.name) }}</p>
          <p v-if="field.hint" class="dim">{{ field.hint }}</p>
          <p v-if="needsSignIn" class="dim">Sign in first to choose.</p>
          <div v-if="browsing?.field === field.name" class="browser" :class="{ flat: flat(browsing) }" data-testid="source-choices">
            <nav v-if="!flat(browsing)" class="trail" aria-label="Where you are">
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
            <div
              v-else class="options" :role="many(field.name) ? 'group' : 'radiogroup'" :aria-label="`Choose the ${field.label.toLowerCase()}`"
              data-testid="source-choice-list"
            >
              <div v-for="option in browsing.options" :key="option.value" class="option" :data-choice="option.value">
                <a v-if="option.link !== undefined && safeHref(option.link) !== undefined" class="card link" :href="safeHref(option.link)" target="_blank" rel="noopener noreferrer" data-testid="source-choice-link" @click="linkOpened">
                  <span class="words"><span class="name">{{ option.label }}</span><span v-if="option.hint" class="about">{{ option.hint }}</span></span>
                </a>
                <label v-else-if="option.link === undefined" class="card" :class="{ on: isChosen(field.name, option.value) }" data-testid="source-choice">
                  <input
                    v-if="many(field.name)" type="checkbox" :value="option.value" :checked="isChosen(field.name, option.value)"
                    @change="toggle(option, $event)"
                  >
                  <input v-else type="radio" :name="`source-choice-${field.name}`" :value="option.value" :checked="isChosen(field.name, option.value)" @change="pick(option)">
                  <span class="words"><span class="name">{{ option.label }}</span><span v-if="option.hint" class="about">{{ option.hint }}</span></span>
                </label>
                <UiButton v-if="option.more" size="sm" variant="ghost" icon="chevron-right" :aria-label="`Open ${option.label}`" data-testid="source-choice-open" @click="openChoice(option)">Open</UiButton>
              </div>
            </div>
            <div><UiButton size="sm" :variant="isChosenAny(field.name) ? 'primary' : 'ghost'" data-testid="source-choices-done" @click="browsing = undefined">{{ isChosenAny(field.name) ? 'Done' : 'Close' }}</UiButton></div>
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
.account { display: flex; gap: var(--space-2); align-items: flex-start; padding: var(--space-2) var(--space-3); border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface); cursor: pointer; }
.account:hover { border-color: var(--border-strong); }
.account.on { border-color: var(--accent); background: var(--accent-soft); }
.account:focus-within { box-shadow: var(--ring); }
.account input { margin: 3px 0 0; accent-color: var(--accent); }
.account-text { display: grid; gap: 2px; min-width: 0; overflow-wrap: anywhere; }
.account-name { display: flex; flex-wrap: wrap; gap: var(--space-2); align-items: center; }
.banner-action { margin-top: var(--space-2); }
.paste summary { cursor: pointer; font-size: var(--text-sm); }
.paste-form { display: grid; gap: var(--space-2); margin-top: var(--space-2); }
.pick { display: grid; gap: var(--space-1); }
.pick-label { font-weight: var(--weight-medium); font-size: var(--text-sm); }
.values { display: grid; gap: 2px; margin: 0; padding: 0; list-style: none; }
.values li { display: flex; gap: var(--space-2); align-items: center; padding: 2px var(--space-2); border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--surface); }
.chosen { flex: 1 1 12rem; min-width: 0; overflow-wrap: anywhere; }
.browser { display: grid; gap: var(--space-2); padding: var(--space-2) var(--space-3); border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface); }
.browser.flat { padding: 0; border: 0; background: none; }
.trail { display: flex; flex-wrap: wrap; gap: var(--space-1); align-items: center; font-size: var(--text-sm); }
.crumb { padding: 0; border: 0; background: none; color: var(--accent); cursor: pointer; font: inherit; }
/* one card per value: a radio (or checkbox) beside its name, what it is below; the one chosen in the accent */
.options { display: grid; gap: var(--space-2); max-height: 22rem; padding: 2px; overflow-y: auto; }
.option { display: flex; gap: var(--space-2); align-items: center; min-width: 0; }
.card {
  display: grid; flex: 1 1 auto; grid-template-columns: auto minmax(0, 1fr); gap: var(--space-3); align-items: start; min-width: 0; padding: var(--space-2) var(--space-3);
  border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface); color: var(--text); cursor: pointer;
  transition: border-color var(--fast) var(--ease), background-color var(--fast) var(--ease);
}
.card:hover { border-color: var(--border-strong); }
.card.on { border-color: var(--accent); background: var(--accent-soft); }
.card:focus-within { box-shadow: var(--ring); }
.card input { width: 16px; height: 16px; margin: 2px 0 0; accent-color: var(--accent); cursor: pointer; }
.words { display: grid; gap: 2px; min-width: 0; }
/* a name breaks only when it can't fit a line by itself, never mid-word otherwise */
.name { font-weight: var(--weight-medium); overflow-wrap: break-word; }
.about { color: var(--text-dim); font-size: var(--text-sm); overflow-wrap: break-word; }
a.card.link { grid-template-columns: minmax(0, 1fr); text-decoration: none; }
a.card.link .name { color: var(--accent); text-decoration: underline; }
</style>
