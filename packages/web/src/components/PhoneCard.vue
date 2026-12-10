<script setup lang="ts">
/**
 * Settings › App › "Use it on your phone": how a phone (or another computer) gets the hub's secure address, which
 * installing the app and notifications need. With the hub's own certificate: install the hub's authority (a QR code
 * and a link to download it, then the iPhone or Android steps to trust it), open the secure address (a QR code per
 * network), then install. With a certificate the hub was given, only the secure address. Off: who can turn it on.
 * Kept to this computer: how to let other devices connect, and no link (none would work). Admins can make the
 * address's QR code sign the phone in too, with a one-tap link that works once, for a few minutes. Opened over plain
 * http on another device (the phone itself), it checks whether this device trusts the hub's certificate (a request to
 * the same address over https): if not, it says to install the certificate first; if so, it links the secure address.
 */
import { isLoopbackHost, type HttpsView, type PhoneSignInMade } from '@fnloom/core';
import { computed, ref, watch } from 'vue';
import { phoneSignInLink, plainTwin } from '../state/https.ts';
import { useNow } from '../ui/now.ts';
import { UiBanner, UiButton, UiCard, UiIcon, UiSpinner } from '../ui/index.ts';
import QrCode from './QrCode.vue';

const props = withDefaults(defineProps<{
  view: HttpsView | undefined;
  /** The authority's download path, when the hub has one of its own and https is on. */
  authority: string | undefined;
  loading: boolean;
  problem: string;
  /** Whether this person may make a one-tap sign-in link (admins). */
  canSignIn?: boolean;
  /** The one-tap sign-in link made, while it lasts. */
  signIn?: PhoneSignInMade | undefined;
  signingIn?: boolean;
  signInProblem?: string;
  /** Whether an https address answers from this device (its certificate trusted); a seam for tests. */
  probe?: ((url: string) => Promise<boolean>) | undefined;
  /** This page's address (a seam for tests). */
  here?: string | undefined;
}>(), { canSignIn: false, signIn: undefined, signingIn: false, signInProblem: '', probe: undefined, here: undefined });
const emit = defineEmits<{ 'make-sign-in': []; 'drop-sign-in': [] }>();

const now = useNow(1_000);
/** The address the QR codes point at: the first network's. */
const first = computed(() => props.view?.links[0]);
/** Where a phone downloads the authority: plain http on the same address (it can't trust https before it has it). */
const download = computed(() => (props.authority === undefined || first.value === undefined ? undefined : plainTwin(first.value, props.authority)));
/** The one-tap sign-in link, while it still works. */
const live = computed(() => (props.signIn !== undefined && props.signIn.expiresAt > now.value ? props.signIn : undefined));
/** What the address's QR code opens: the sign-in link while there is one, else the address. */
const target = computed(() => (first.value !== undefined && live.value !== undefined ? phoneSignInLink(first.value, live.value.token) : first.value));
/** A time of day, as the person's clock shows it. */
const clockTime = (at: number): string => new Date(at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
/** Whether this device trusts the hub's certificate: checked only on plain http on a network address (a phone). */
const trust = ref<'unknown' | 'trusted' | 'untrusted'>('unknown');
/** This page over https on the same address. */
const secureHere = ref<string | undefined>(undefined);
/** An https request that fails (certificate not trusted, or no answer) gives false; an opaque answer is fine. */
const reaches = (url: string): Promise<boolean> => fetch(url, { mode: 'no-cors', cache: 'no-store', signal: AbortSignal.timeout(5_000) }).then(() => true, () => false);
watch(() => props.view?.on === true, async (on) => {
  const here = new URL(props.here ?? window.location.href);
  if (!on || here.protocol !== 'http:' || isLoopbackHost(here.hostname) || trust.value !== 'unknown') { return; }
  here.protocol = 'https:';
  secureHere.value = here.toString();
  trust.value = await (props.probe ?? reaches)(new URL('/readyz', here).toString()) ? 'trusted' : 'untrusted';
}, { immediate: true });
// an expired link is dropped, so the plain address comes back
watch(() => props.signIn !== undefined && live.value === undefined, (gone) => { if (gone) { emit('drop-sign-in'); } }, { immediate: true });
</script>

<template>
  <UiCard title="Use it on your phone" subtitle="Your phone needs the hub’s secure address to install the app and get notifications." data-testid="phone-card">
    <UiSpinner v-if="loading && view === undefined" />
    <UiBanner v-else-if="problem !== ''" tone="danger">{{ problem }}</UiBanner>
    <div v-else-if="view !== undefined && view.thisComputerOnly === true" data-testid="phone-local-only">
      <h3>Let other devices connect</h3>
      <p class="dim">The hub only answers this computer, so a phone can’t reach it. In the fnloom app, open the start page, turn on “Phones and other computers on this network can use it”, and restart the hub. A hub started from a terminal needs <code>FNLOOM_HOST</code> left at its default.</p>
    </div>
    <p v-else-if="view !== undefined && !view.on" class="dim" data-testid="https-off">The hub’s secure address is off. An admin can turn it on in Settings › Hub.</p>
    <template v-else-if="view !== undefined">
      <UiBanner v-if="trust === 'untrusted'" tone="warn" icon="shield" data-testid="phone-untrusted">
        This device doesn’t trust the hub’s certificate yet, so its secure address won’t open here.{{ authority !== undefined ? ' Install the certificate first (step 1), then open the secure address.' : ' Its certificate came from outside the hub: ask whoever set it up.' }}
      </UiBanner>
      <UiBanner v-else-if="trust === 'trusted' && secureHere !== undefined" tone="ok" icon="shield" data-testid="phone-trusted">
        This device trusts the hub. <a :href="secureHere">Open this page on the secure address</a>
      </UiBanner>
      <ol class="steps">
        <li v-if="authority !== undefined" data-testid="phone-authority">
          <h3>Trust the hub on your phone</h3>
          <p class="dim">Scan this with your phone’s camera, or open the link on the phone, to download the hub’s certificate. You do this once per phone.</p>
          <div class="row">
            <QrCode v-if="download !== undefined" :text="download" label="QR code to download the hub's certificate" />
            <div class="how">
              <a :href="authority" download class="download" data-testid="download-authority"><UiIcon name="download" :size="16" />Download the certificate</a>
              <p><strong>iPhone or iPad:</strong> allow the download, then open Settings › Profile Downloaded › Install. Then go to Settings › General › About › Certificate Trust Settings and turn on full trust for “{{ view.authorityName ?? view.host }}”.</p>
              <p><strong>Android:</strong> open the download, or go to Settings › Security › More security › Encryption &amp; credentials › Install a certificate › CA certificate, and pick it.</p>
              <p v-if="view.fingerprint !== undefined" class="dim small">Its fingerprint, if you want to check it: <code>{{ view.fingerprint }}</code></p>
            </div>
          </div>
        </li>
        <li data-testid="phone-address">
          <h3>Open the secure address</h3>
          <p v-if="view.links.length === 0" class="dim">This computer isn’t on a network other devices can reach.</p>
          <div v-else class="row">
            <QrCode v-if="target !== undefined" :key="target" :text="target" :caption="first" :label="live === undefined ? 'QR code of the hub\'s secure address' : 'QR code that opens the hub and signs you in'" />
            <div class="how">
              <p class="dim">On your phone, on the same Wi-Fi (or Tailscale):</p>
              <ul class="links">
                <li v-for="link in view.links" :key="link"><a :href="link" data-testid="https-link">{{ link }}</a></li>
              </ul>
              <div v-if="canSignIn" class="sign-in" data-testid="phone-sign-in">
                <template v-if="live !== undefined">
                  <p data-testid="phone-sign-in-live"><strong>The QR code signs you in too.</strong> It works once, until {{ clockTime(live.expiresAt) }}, and the phone asks you to allow it. Don’t share it.</p>
                  <UiButton size="sm" variant="ghost" data-testid="phone-sign-in-drop" @click="emit('drop-sign-in')">Show the plain address</UiButton>
                </template>
                <template v-else>
                  <p class="dim">Skip typing your password on the phone: make the QR code sign you in.</p>
                  <UiButton size="sm" icon="key" :loading="signingIn" data-testid="phone-sign-in-make" @click="emit('make-sign-in')">Sign in on my phone</UiButton>
                </template>
                <UiBanner v-if="signInProblem !== ''" tone="danger">{{ signInProblem }}</UiBanner>
              </div>
            </div>
          </div>
        </li>
        <li>
          <h3>Install the app</h3>
          <p class="dim"><strong>iPhone or iPad:</strong> in Safari, tap Share, then Add to Home Screen. <strong>Android:</strong> in Chrome, open the menu and tap Install app.</p>
        </li>
      </ol>
    </template>
  </UiCard>
</template>

<style scoped>
.steps { display: grid; gap: var(--space-5); margin: 0; padding-left: var(--space-5); }
h3 { margin: 0 0 var(--space-1); font-size: var(--text-md, 1rem); font-weight: var(--weight-strong); }
.steps p { margin: 0 0 var(--space-2); }
.row { display: flex; flex-wrap: wrap; align-items: flex-start; gap: var(--space-4); margin-top: var(--space-2); }
.how { flex: 1; min-width: min(100%, 260px); }
.links { margin: 0; padding-left: var(--space-4); overflow-wrap: anywhere; }
.dim { color: var(--text-dim); }
.small { font-size: var(--text-xs); }
.sign-in { display: grid; gap: var(--space-2); justify-items: start; margin-top: var(--space-3); }
.sign-in p { margin: 0; }
code { overflow-wrap: anywhere; }
.download {
  display: inline-flex; align-items: center; gap: var(--space-2); margin-bottom: var(--space-3); padding: var(--space-2) var(--space-3);
  border: 1px solid var(--border-strong); border-radius: var(--radius); color: var(--text); font-weight: var(--weight-medium); text-decoration: none;
}
.download:hover { background: var(--surface-2); text-decoration: none; }
.download:focus-visible { outline: none; box-shadow: var(--ring); }
</style>
