/**
 * The signed-in person's own account, for Settings › Account: their role, how they sign in (the providers they used,
 * a password) and the groups they are in, as the hub's People list shows them (`account`); their time zone and date
 * formats (`setPlace`): this browser reports its own as the app starts, unless they set theirs by hand; changing their
 * password (`changePassword`, which signs their other devices out); and the devices signed in to their account, each
 * of which they can sign out (`signedInDevices`, `signOutDevice`, `signOutOtherDevices`).
 */
import type { DevicePlace, PasswordChanged, PersonView, PlaceChange, SignedInDevice, UserView } from '@fnloom/core';
import { ref } from 'vue';
import type { AuthApi } from '../api/auth.ts';
import { Loaded, Task, type Outcome } from './loaded.ts';
import { problemText } from './problems.ts';

/** Where the person's new view goes (the signed-in session). */
export interface UserKeeper {
  keepUser(user: UserView): void;
}

/** How far a device's clock may be off before the app warns: a minute. */
export const CLOCK_SKEW_WARN = 60_000;

/**
 * How far a device's clock is ahead of the hub's, from one ask: sent and answered by the device's clock, the hub's
 * reading in between (taken as halfway). Undefined within `CLOCK_SKEW_WARN`.
 */
export function skewOf(sent: number, hub: number, answered: number): number | undefined {
  const ahead = Math.round((sent + answered) / 2 - hub);
  return Math.abs(ahead) > CLOCK_SKEW_WARN ? ahead : undefined;
}

/** A clock's error in words: "5 minutes ahead", "2 hours behind". */
export function skewWords(ahead: number): string {
  const minutes = Math.round(Math.abs(ahead) / 60_000);
  const amount = minutes >= 120 ? `${String(Math.round(minutes / 60))} hours` : `${String(minutes)} ${minutes === 1 ? 'minute' : 'minutes'}`;
  return `${amount} ${ahead > 0 ? 'ahead' : 'behind'}`;
}

/**
 * Warn, once a person signs in, when this device's clock is more than a minute off the hub's: every time the app shows,
 * and what it tells the chat agent "now" is, would read wrong.
 */
export async function warnClock(account: Pick<AccountStore, 'clockSkew'>, toasts: { push(input: { title: string; body?: string; tone?: 'warn'; duration?: number }): number }): Promise<void> {
  const ahead = await account.clockSkew();
  if (ahead === undefined) return;
  toasts.push({
    tone: 'warn', duration: 0, title: `This device's clock is ${skewWords(ahead)}`,
    body: 'Times may look wrong here. Set the device to set its clock automatically.',
  });
}

/** The account calls the store makes. */
export type AccountApi = Pick<AuthApi, 'account' | 'changePassword' | 'signedInDevices' | 'signOutDevice' | 'signOutOtherDevices'> & Partial<Pick<AuthApi, 'setPlace' | 'hubClock'>>;

/** Your own account. */
export class AccountStore {
  readonly #api: AccountApi;
  readonly #session: UserKeeper | undefined;
  readonly view = new Loaded<PersonView>();
  /** Why the last change of your time zone failed, if it did. */
  readonly placeError = ref<string | undefined>(undefined);
  /** The devices signed in to your account, the last seen first, this one marked `current`. */
  readonly devices = new Loaded<readonly SignedInDevice[]>();
  /** Changing your password. */
  readonly passwordChange = new Task();
  /** Signing devices out. */
  readonly signingOut = new Task();

  constructor(api: AccountApi, session?: UserKeeper) {
    this.#api = api;
    this.#session = session;
  }

  /** Fetch it (quietly when it is shown already). */
  load(): Promise<void> {
    return this.view.load(() => this.#api.account.call(), 'Couldn’t load your account.', this.view.value.value !== undefined);
  }

  /** Fetch the devices signed in to your account (quietly when they are shown already). */
  loadDevices(): Promise<void> {
    return this.devices.load(() => this.#api.signedInDevices.call({}), 'Couldn’t load your signed-in devices.', this.devices.value.value !== undefined);
  }

  /** Change your password; your other devices are signed out, so the list shows this one alone after. */
  async changePassword(current: string, password: string): Promise<Outcome<PasswordChanged>> {
    const outcome = await this.passwordChange.run(() => this.#api.changePassword.call({ current, password }), 'Couldn’t change your password.');
    if (outcome.ok) this.#keepOnly((device) => device.current);
    return outcome;
  }

  /** Sign one of your other devices out. */
  async signOutDevice(device: SignedInDevice): Promise<boolean> {
    const outcome = await this.signingOut.run(() => this.#api.signOutDevice.call({ device: device.id }), 'Couldn’t sign that device out.');
    if (outcome.ok) this.#keepOnly((one) => one.id !== device.id);
    return outcome.ok;
  }

  /** Sign out every device but this one; how many went, or undefined when it failed. */
  async signOutOthers(): Promise<number | undefined> {
    const outcome = await this.signingOut.run(() => this.#api.signOutOtherDevices.call({}), 'Couldn’t sign your other devices out.');
    if (!outcome.ok) return undefined;
    this.#keepOnly((device) => device.current);
    return outcome.value.signedOut;
  }

  /** Keep the listed devices that pass (once the hub has ended the others). */
  #keepOnly(keep: (device: SignedInDevice) => boolean): void {
    const listed = this.devices.value.value;
    if (listed !== undefined) this.devices.set(listed.filter(keep));
  }

  /** Tell the hub this browser's zone and formats (kept unless the person set theirs by hand). A failure is quiet. */
  async reportDevice(device: DevicePlace): Promise<void> {
    try {
      await this.#place({ source: 'device', ...device });
    } catch {
      // the next message carries the zone too
    }
  }

  /**
   * How far this device's clock is ahead of the hub's (ms; negative: behind), when it is off by more than a minute;
   * undefined when it is close enough or the hub can't be asked. `now` is this device's clock.
   */
  async clockSkew(now: () => number = Date.now): Promise<number | undefined> {
    if (this.#api.hubClock === undefined) return undefined;
    try {
      const sent = now();
      const { now: hub } = await this.#api.hubClock.call({});
      return skewOf(sent, hub, now());
    } catch {
      return undefined;
    }
  }

  /** Set the time zone (and formats) by hand: browsers stop changing it. */
  setManual(place: Omit<DevicePlace, 'locale'> & { locale?: string | undefined }): Promise<boolean> {
    return this.#change(() => this.#place({ source: 'manual', ...place }));
  }

  /** Follow the browser again, starting with this one's. */
  followDevice(device: DevicePlace): Promise<boolean> {
    return this.#change(() => this.#place({ source: 'auto', ...device }));
  }

  async #change(run: () => Promise<void>): Promise<boolean> {
    this.placeError.value = undefined;
    try {
      await run();
      return true;
    } catch (error) {
      this.placeError.value = problemText(error, 'Couldn’t change your time zone.');
      return false;
    }
  }

  async #place(change: PlaceChange): Promise<void> {
    if (this.#api.setPlace === undefined) return;
    const user = await this.#api.setPlace.call(change);
    this.#session?.keepUser(user);
  }
}
