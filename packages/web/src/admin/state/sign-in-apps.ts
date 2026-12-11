/**
 * How the hub signs people in to Google, Microsoft, Dropbox, GitHub and GitLab (Settings › Hub, admins): through
 * fnloom.com, or an app of the hub's own for the provider (its client id and secret, a self-hosted server's address).
 * Every change answers with every provider's setting, which replaces the ones shown.
 */
import type { ConnectProvider, SignInAppCheck, SignInAppCheckInput, SignInAppInput, SignInAppView } from '@fnloom/core';
import { Loaded, Task, type Outcome } from '../../state/loaded.ts';
import type { AdminApi } from '../api.ts';

/** The callers the card uses. */
export type SignInAppsApi = Pick<AdminApi, 'signInApps' | 'setSignInApp' | 'clearSignInApp' | 'checkSignInApp'>;

/** Each provider's sign-in setting. */
export class SignInAppsStore {
  readonly #api: SignInAppsApi;
  readonly apps = new Loaded<SignInAppView[]>();
  readonly save = new Task();
  readonly check = new Task();

  constructor(api: SignInAppsApi) {
    this.#api = api;
  }

  /** Fetch them (quietly when shown already). */
  load(): Promise<void> {
    return this.apps.load(() => this.#api.signInApps.call({}), 'Couldn’t load the sign-in apps.', this.apps.value.value !== undefined);
  }

  /** Use the hub's own app for a provider. */
  async useOwn(input: SignInAppInput): Promise<Outcome<SignInAppView[]>> {
    const done = await this.save.run(() => this.#api.setSignInApp.call(input), 'Couldn’t save the app.');
    if (done.ok) { this.apps.set(done.value); }
    return done;
  }

  /**
   * "Check this app": ask the provider whether it knows the client id and secret, with no one signing in; the app as
   * typed (with a secret), else the saved one. Nothing is saved.
   */
  checkApp(input: SignInAppCheckInput): Promise<Outcome<SignInAppCheck>> {
    return this.check.run(() => this.#api.checkSignInApp.call(input), 'Couldn’t check the app.');
  }

  /** Stop using the hub's own app for a provider: sign-ins go through fnloom.com. */
  async useFnloom(provider: ConnectProvider): Promise<Outcome<SignInAppView[]>> {
    const done = await this.save.run(() => this.#api.clearSignInApp.call({ provider }), 'Couldn’t change it.');
    if (done.ok) { this.apps.set(done.value); }
    return done;
  }
}
