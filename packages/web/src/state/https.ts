/**
 * The hub's https, for Settings: whether it is on, the secure address on each network of the hub's computer, the
 * hub's own authority (to install on a phone) and the admin's switch. Loaded when Settings asks.
 */
import { AUTHORITY_PATHS, PHONE_SIGN_IN_KEY, type HttpsView, type PhoneSignInMade } from '@fnloom/core';
import { computed, shallowRef } from 'vue';
import type { HttpsApi } from '../api/https.ts';
import { Task, type Outcome } from './loaded.ts';

/** The hub's https and the admin's switch. */
export class HttpsStore {
  readonly #api: HttpsApi;
  /** What the hub said; undefined until it answers. */
  readonly view = shallowRef<HttpsView | undefined>(undefined);
  /** Loading it. */
  readonly loading = new Task();
  /** Switching it. */
  readonly saving = new Task();
  /** Making a one-tap phone sign-in link (admins). */
  readonly signingIn = new Task();
  /** The last one-tap phone sign-in link made here: its token is shown once, as a QR code. */
  readonly phoneSignIn = shallowRef<PhoneSignInMade | undefined>(undefined);
  /** The authority to install, when the hub has one of its own and https is on. */
  readonly authority = computed(() => (this.view.value?.on === true && this.view.value.source === 'own' ? AUTHORITY_PATHS.der : undefined));

  constructor(api: HttpsApi) {
    this.#api = api;
  }

  /** Ask the hub. */
  async load(): Promise<void> {
    const outcome = await this.loading.run(() => this.#api.https.call({}), "Couldn't read the hub's secure connection.");
    if (outcome.ok) { this.view.value = outcome.value; }
  }

  /** Make a one-tap sign-in link for a phone (admins): it works once, for a few minutes. */
  async makePhoneSignIn(): Promise<void> {
    const outcome = await this.signingIn.run(() => this.#api.createPhoneSignIn.call({}), "Couldn't make a sign-in link.");
    if (outcome.ok) { this.phoneSignIn.value = outcome.value; }
  }

  /** Forget the link shown (it expired, or the person is done). */
  dropPhoneSignIn(): void { this.phoneSignIn.value = undefined; }

  /** Switch it (admins). */
  async set(on: boolean): Promise<Outcome<HttpsView>> {
    const outcome = await this.saving.run(() => this.#api.setHttps.call({ on }), "Couldn't save the setting.");
    if (outcome.ok) { this.view.value = outcome.value; }
    return outcome;
  }
}

/** The sign-in page on a link's address, carrying a phone sign-in token in the fragment (never sent to a server). */
export function phoneSignInLink(link: string, token: string): string {
  const url = new URL('/sign-in', link);
  url.hash = new URLSearchParams({ [PHONE_SIGN_IN_KEY]: token }).toString();
  return url.toString();
}

/** A link's `http://` twin on the same port (the hub answers both), where a phone downloads the authority before it trusts https. */
export function plainTwin(link: string, path: string): string {
  const url = new URL(path, link);
  url.protocol = 'http:';
  return url.toString();
}
