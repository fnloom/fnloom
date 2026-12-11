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

/** Your own account. */
export class AccountStore {
  readonly #api: Pick<AuthApi, 'account'> & Partial<Pick<AuthApi, 'setPlace'>>;
  readonly #session: UserKeeper | undefined;
  readonly view = new Loaded<PersonView>();
  /** Why the last change of your time zone failed, if it did. */
  readonly placeError = ref<string | undefined>(undefined);

  constructor(api: Pick<AuthApi, 'account'> & Partial<Pick<AuthApi, 'setPlace'>>, session?: UserKeeper) {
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
