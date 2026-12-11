/**
 * The signed-in person's own account, for Settings › Account: their role, how they sign in (the providers they used,
 * a password) and the groups they are in, as the hub's People list shows them (`account`); and their time zone and
 * date formats (`setPlace`): this browser reports its own as the app starts, unless they set theirs by hand.
 */
import type { DevicePlace, PersonView, PlaceChange, UserView } from '@fnloom/core';
import { ref } from 'vue';
import type { AuthApi } from '../api/auth.ts';
import { Loaded } from './loaded.ts';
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

/** Your own account. */
export class AccountStore {
  readonly #api: Pick<AuthApi, 'account'> & Partial<Pick<AuthApi, 'setPlace' | 'hubClock'>>;
  readonly #session: UserKeeper | undefined;
  readonly view = new Loaded<PersonView>();
  /** Why the last change of your time zone failed, if it did. */
  readonly placeError = ref<string | undefined>(undefined);

  constructor(api: Pick<AuthApi, 'account'> & Partial<Pick<AuthApi, 'setPlace' | 'hubClock'>>, session?: UserKeeper) {
    this.#api = api;
    this.#session = session;
  }

  /** Fetch it (quietly when it is shown already). */
  load(): Promise<void> {
    return this.view.load(() => this.#api.account.call(), 'Couldn’t load your account.', this.view.value.value !== undefined);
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
