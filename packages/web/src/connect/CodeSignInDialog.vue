<script setup lang="ts">
/**
 * Sign in with a code (fnloom Connect): for a browser fnloom.com can't send back to the hub, such as a phone on the
 * home network over plain http or a Tailscale address. Opening it asks the hub for a code (`begin`). The person opens
 * fnloom.com's code page on any device (the link, or the QR code, which has the code filled in), checks the hub is
 * theirs, and signs in there. The hub polls fnloom.com itself. This dialog asks the hub every two seconds how it
 * stands, and "Waiting…" turns into "Connected as …". Cancel stops the hub waiting; closing while it waits cancels too.
 */
import type { CodeSignIn, CodeSignInStatus, ConnectionId, ConnectionView } from '@fnloom/core';
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue';
import QrCode from '../components/QrCode.vue';
import type { Outcome } from '../state/loaded.ts';
import { UiButton, UiDialog, UiIcon, UiSpinner } from '../ui/index.ts';
import { copyText } from '../ui/clipboard.ts';
import { useNow } from '../ui/now.ts';
import { accountTitle } from './logic.ts';

const props = defineProps<{
  /** The provider's name, as people know it (Google). */
  provider: string;
  /** Ask the hub for a code. */
  begin: () => Promise<Outcome<CodeSignIn>>;
  /** How the sign-in stands (undefined: the hub couldn't say this time). */
  status: (id: ConnectionId) => Promise<CodeSignInStatus | undefined>;
  /** Stop the hub waiting. */
  cancel: (id: ConnectionId) => Promise<void>;
}>();
const emit = defineEmits<{ connected: [connection: ConnectionView] }>();
const open = defineModel<boolean>('open', { required: true });

const now = useNow();

const code = ref<CodeSignIn | undefined>(undefined);
const state = ref<CodeSignInStatus['status'] | 'starting'>('starting');
const problem = ref('');
/** The account signed in to: replaced whole, never changed in place (a deep `ref` of it is too deep a type for TypeScript 7). */
const connection = shallowRef<ConnectionView | undefined>(undefined);
const copied = ref(false);
let timer: ReturnType<typeof setTimeout> | undefined;
/** Counts the codes asked for, so an answer for an earlier one is dropped. */
let run = 0;

const minutesLeft = computed(() => (code.value === undefined ? 0 : Math.max(1, Math.round((code.value.expiresAt - now.value) / 60_000))));
const ended = computed(() => state.value === 'failed' || state.value === 'expired' || state.value === 'cancelled');

function stop(): void {
  if (timer !== undefined) { clearTimeout(timer); timer = undefined; }
}

async function start(): Promise<void> {
  stop();
  const mine = ++run;
  state.value = 'starting';
  problem.value = '';
  code.value = undefined;
  connection.value = undefined;
  const got = await props.begin();
  // cancelled or asked again meanwhile: the hub needn't wait for this code
  if (mine !== run) { if (got.ok) { void props.cancel(got.value.id); } return; }
  if (!got.ok) { state.value = 'failed'; problem.value = got.problem; return; }
  code.value = got.value;
  state.value = 'waiting';
  timer = setTimeout(() => { void check(mine); }, 2000);
}

async function check(mine: number): Promise<void> {
  const id = code.value?.id;
  if (id === undefined || mine !== run) { return; }
  const status = await props.status(id);
  if (mine !== run || state.value !== 'waiting') { return; }
  if (status !== undefined && status.status !== 'waiting') {
    state.value = status.status;
    problem.value = status.problem ?? '';
    if (status.status === 'connected' && status.connection !== undefined) {
      connection.value = status.connection;
      emit('connected', status.connection);
    }
    return;
  }
  timer = setTimeout(() => { void check(mine); }, 2000);
}

async function cancelSignIn(): Promise<void> {
  const id = code.value?.id;
  const waiting = state.value === 'waiting';
  stop();
  run++;
  state.value = 'cancelled';
  if (id !== undefined && waiting) { await props.cancel(id); }
  open.value = false;
}

async function copy(): Promise<void> {
  if (code.value === undefined) { return; }
  copied.value = await copyText(code.value.userCode);
  if (copied.value) { setTimeout(() => { copied.value = false; }, 2000); }
}

watch(open, (shown, was) => {
  if (shown && !was) { void start(); }
  // closed while it waits (Escape, the backdrop, the close button): the hub stops waiting too
  if (!shown && was && state.value === 'waiting') { void cancelSignIn(); }
}, { immediate: true });
onBeforeUnmount(() => {
  const id = code.value?.id;
  if (state.value === 'waiting' && id !== undefined) { void props.cancel(id); }
  stop();
  run++;
});
</script>

<template>
  <UiDialog v-model:open="open" :title="`Sign in to ${provider} with a code`" description="Sign in on any device, through fnloom.com. Nothing has to open this hub's address." width="460px" data-testid="code-sign-in">
    <div class="body">
      <div v-if="state === 'starting'" class="status" data-testid="code-starting"><UiSpinner :size="16" /> Getting a code from fnloom.com…</div>
      <template v-else-if="code !== undefined && state !== 'failed' && state !== 'expired'">
        <ol class="steps">
          <li>
            On this device or any other, open
            <a :href="code.verificationUriComplete" target="_blank" rel="noopener noreferrer" data-testid="code-link">{{ code.verificationUri.replace(/^https:\/\//, '') }}</a>,
            or scan the QR code.
          </li>
          <li>Check that it names this hub, then sign in to {{ provider }}.</li>
        </ol>
        <div class="code-row">
          <output class="code" aria-label="Your code" data-testid="code-value">{{ code.userCode }}</output>
          <UiButton size="sm" variant="secondary" :icon="copied ? 'check' : 'copy'" data-testid="code-copy" @click="copy">{{ copied ? 'Copied' : 'Copy' }}</UiButton>
        </div>
        <QrCode :text="code.verificationUriComplete" :caption="code.verificationUri" :size="160" :label="`QR code that opens fnloom.com's code page with the code ${code.userCode}`" />
        <p v-if="state === 'waiting'" class="status" role="status" data-testid="code-waiting">
          <UiSpinner :size="16" /> Waiting for you to sign in… <span class="dim">The code works for {{ minutesLeft }} more minute{{ minutesLeft === 1 ? '' : 's' }}.</span>
        </p>
        <p v-else-if="state === 'connected'" class="status ok" role="status" data-testid="code-connected">
          <UiIcon name="check" :size="16" /> Connected as {{ connection === undefined ? provider : accountTitle(connection) }}.
        </p>
      </template>
      <p v-if="ended && problem !== ''" class="problem" role="alert" data-testid="code-problem">{{ problem }}</p>
      <p v-else-if="state === 'expired'" class="problem" role="alert" data-testid="code-problem">The code expired. Get a new one.</p>
    </div>
    <template #footer>
      <UiButton v-if="state === 'waiting' || state === 'starting'" variant="ghost" data-testid="code-cancel" @click="cancelSignIn">Cancel</UiButton>
      <UiButton v-if="ended" variant="primary" icon="refresh" data-testid="code-again" @click="start">Get a new code</UiButton>
      <UiButton v-if="state === 'connected' || ended" :variant="state === 'connected' ? 'primary' : 'ghost'" data-testid="code-done" @click="open = false">{{ state === 'connected' ? 'Done' : 'Close' }}</UiButton>
    </template>
  </UiDialog>
</template>

<style scoped>
.body { display: grid; gap: var(--space-3); }
.steps { margin: 0; padding-left: 1.25rem; display: grid; gap: var(--space-1); }
.steps a { color: var(--accent); font-weight: var(--weight-strong); overflow-wrap: anywhere; }
.code-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: var(--space-3); }
.code {
  font-family: var(--font-mono, monospace); font-size: 1.75rem; font-weight: var(--weight-strong); letter-spacing: 0.12em;
  padding: var(--space-2) var(--space-3); border-radius: var(--radius); background: var(--surface-2); user-select: all;
}
.status { display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: var(--space-2); margin: 0; text-align: center; }
.status.ok { color: var(--success, var(--accent)); font-weight: var(--weight-strong); }
.dim { color: var(--text-dim); font-size: var(--text-sm); }
.problem { margin: 0; color: var(--danger); font-size: var(--text-sm); }
</style>
