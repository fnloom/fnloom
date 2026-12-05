/**
 * The admins' own OAuth apps, by provider ("Use your own app" in Settings › Sign-in apps): a client id and its secret
 * (sealed in the vault), kept in the `signInApps` hub option. A provider with one signs everyone in through it and never
 * asks fnloom Connect; without one, fnloom.com (when it signs in to that provider), else the hub's settings'
 * `FNLOOM_OAUTH_*` client.
 */
import { SIGN_IN_APPS_OPTION, type ActorId, type ConnectProvider, type SignInApps } from '@fnloom/core';
import type { SecretVault } from '../api/index.ts';
import type { HubStore } from '../store/index.ts';
import type { OwnClient } from './providers.ts';

/** The admins' own apps, read from the store (kept in memory until changed here). */
export class OwnApps {
  readonly #store: HubStore;
  readonly #secrets: SecretVault;
  readonly #clock: () => number;
  #clients: Promise<Partial<Record<ConnectProvider, OwnClient>>> | undefined;

  constructor(deps: { readonly store: HubStore; readonly secrets: SecretVault; readonly clock: () => number }) {
    this.#store = deps.store;
    this.#secrets = deps.secrets;
    this.#clock = deps.clock;
  }

  /** The apps with their secrets revealed, for signing in (never sent to a browser). */
  clients(): Promise<Partial<Record<ConnectProvider, OwnClient>>> {
    this.#clients ??= this.#read().catch((error: unknown) => { this.#clients = undefined; throw error; });
    return this.#clients;
  }

  /** Set a provider's own app (replacing one set before, whose secret is removed). */
  async set(provider: ConnectProvider, app: { readonly clientId: string; readonly clientSecret: string; readonly baseUrl?: string | undefined; readonly tenant?: string | undefined }, by: ActorId): Promise<void> {
    const apps = await this.#apps();
    const secret = await this.#secrets.store({ name: `sign-in-app:${provider}`, owner: by, value: app.clientSecret });
    const before = apps[provider]?.secret;
    // a tenant is Microsoft's only; `common` is the default, so it isn't kept
    const tenant = provider === 'microsoft' && app.tenant !== undefined && app.tenant !== 'common' ? { tenant: app.tenant } : {};
    try {
      await this.#put({ ...apps, [provider]: { clientId: app.clientId, secret, ...(app.baseUrl === undefined ? {} : { baseUrl: app.baseUrl }), ...tenant } }, by);
    } catch (error) {
      // the app wasn't kept: neither is its secret
      await this.#secrets.remove(secret).catch(() => undefined);
      throw error;
    }
    if (before !== undefined) await this.#secrets.remove(before);
  }

  /** Take a provider's own app off (sign-ins go back to fnloom.com); false when there was none. */
  async clear(provider: ConnectProvider, by: ActorId): Promise<boolean> {
    const apps = await this.#apps();
    const had = apps[provider];
    if (had === undefined) return false;
    const { [provider]: _gone, ...rest } = apps;
    await this.#put(rest, by);
    await this.#secrets.remove(had.secret);
    return true;
  }

  async #apps(): Promise<SignInApps> {
    const row = await this.#store.table('hubOptions').get(SIGN_IN_APPS_OPTION);
    return row?.key === SIGN_IN_APPS_OPTION ? row.value : {};
  }

  async #put(apps: SignInApps, by: ActorId): Promise<void> {
    await this.#store.table('hubOptions').put({ key: SIGN_IN_APPS_OPTION, value: apps, setBy: by, updatedAt: this.#clock() });
    this.#clients = undefined;
  }

  async #read(): Promise<Partial<Record<ConnectProvider, OwnClient>>> {
    const out: Partial<Record<ConnectProvider, OwnClient>> = {};
    for (const [provider, app] of Object.entries(await this.#apps()) as Array<[ConnectProvider, SignInApps[ConnectProvider]]>) { // eslint-disable-line @typescript-eslint/consistent-type-assertions -- the keys of a partial record of providers
      if (app === undefined) continue;
      const secret = await this.#secrets.reveal(app.secret);
      if (secret === undefined) continue;
      out[provider] = { clientId: app.clientId, clientSecret: secret, ...(app.baseUrl === undefined ? {} : { baseUrl: app.baseUrl }), ...(app.tenant === undefined ? {} : { tenant: app.tenant }) };
    }
    return out;
  }
}
