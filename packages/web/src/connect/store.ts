/**
 * The connect pages: every per-person system the hub offers, with the asker's connections. Loaded once for the nav
 * and again when a page opens; every change answers with the stored connection, which replaces the one held.
 */
import type { CodeSignIn, CodeSignInStatus, ConnectionChange, ConnectionId, ConnectionSource, ConnectionView, ConnectKey, ConnectPage, ConnectProvider, InstanceName, Json, SourceKind, SystemName } from '@fnloom/core';
import { computed } from 'vue';
import type { ConnectionsApi } from '../api/connections.ts';
import { Loaded, Task, type Outcome } from '../state/loaded.ts';
import { connectNav, type ConnectTarget } from './logic.ts';

/** What starting a connection came to: go to the provider's sign-in, or the connection made by a form. */
export type ConnectStarted = { readonly url: string } | { readonly connection: ConnectionView };

/** How a sign-in the hub makes (`flow: 'provider'`) goes: through fnloom.com or this hub's own app, and where it comes back to. */
export interface ConnectHow {
  readonly via?: 'fnloom' | 'hub' | undefined;
  /** An app path to come back to (absent: the system's connect page). */
  readonly returnTo?: string | undefined;
  /** Signing in to this account of the person's again (absent: adding one). */
  readonly renew?: ConnectionId | undefined;
}

/** Every connect page, and changing a connection. */
export class ConnectionsStore {
  readonly #api: ConnectionsApi;
  readonly pages = new Loaded<ConnectPage[]>();
  readonly saving = new Task();
  /** The nav entries the pages add. */
  readonly nav = computed(() => connectNav(this.pages.value.value ?? []));

  constructor(api: ConnectionsApi) {
    this.#api = api;
  }

  /** Load the pages; `quiet` keeps the loading state off (a refresh). */
  async load(quiet = false): Promise<void> {
    await this.pages.load(() => this.#api.connectPages.call({}), 'Couldn’t load the connect pages.', quiet);
  }

  /** One system's page, once loaded. */
  page(system: SystemName): ConnectPage | undefined {
    return this.pages.value.value?.find((p) => p.system === system);
  }

  /**
   * Start connecting: an OAuth system answers the sign-in address, a form system the connection made. `target` connects
   * to one instance of an instance-scoped system (an MCP server) or one key of a key-scoped one (an API service).
   */
  async connect(system: SystemName, form?: Json, target?: ConnectTarget, how: ConnectHow = {}): Promise<Outcome<ConnectStarted>> {
    const body = { system, ...(form === undefined ? {} : { form }), ...target, ...(how.via === undefined ? {} : { via: how.via }), ...(how.returnTo === undefined ? {} : { returnTo: how.returnTo }), ...(how.renew === undefined ? {} : { renew: how.renew }) };
    const done = await this.saving.run(() => this.#api.connect.call(body), 'Couldn’t start connecting.');
    if (done.ok && 'connection' in done.value) { this.#put(done.value.connection); }
    return done;
  }

  /**
   * Sign in with a code through fnloom.com (a system's provider sign-in, or a source kind's): the code to show and the
   * link to open on any device. `renew`: one of the person's accounts, signed in to again.
   */
  async connectCode(target: { readonly system: SystemName; readonly instance?: InstanceName | undefined; readonly key?: ConnectKey | undefined } | { readonly kind: SourceKind }, renew?: ConnectionId): Promise<Outcome<CodeSignIn>> {
    const body = { ...target, ...(renew === undefined ? {} : { renew }) };
    return this.saving.run(() => this.#api.connectCode.call(body), 'Couldn’t get a code to sign in with.');
  }

  /** How a code sign-in stands; undefined when the hub couldn't say this time. A connected account goes on its page. */
  async codeStatus(id: ConnectionId): Promise<CodeSignInStatus | undefined> {
    try {
      const status = await this.#api.connectCodeStatus.call({ id });
      if (status.status === 'connected' && status.connection !== undefined) { this.#put(status.connection); }
      return status;
    } catch {
      return undefined;
    }
  }

  /** Stop waiting for a code sign-in (best effort: the code runs out on its own anyway). */
  async cancelCode(id: ConnectionId): Promise<void> {
    try { await this.#api.cancelConnectCode.call({ id }); } catch { /* it ends on its own */ }
  }

  /**
   * The ways to sign in to a provider here, for these scopes: through fnloom.com, this hub's own app, and why fnloom.com
   * can't when it can't (through fnloom.com when the hub can't tell).
   */
  async signInWays(provider: ConnectProvider, scopes: readonly string[] = [], fnloomScopes?: readonly string[]): Promise<{ readonly fnloom: boolean; readonly hub: boolean; readonly why?: string | undefined }> {
    try {
      return await this.#api.signInWays.call({ provider, scopes: [...scopes], ...(fnloomScopes === undefined ? {} : { fnloomScopes: [...fnloomScopes] }) });
    } catch {
      return { fnloom: true, hub: false };
    }
  }

  /** Change a connection's settings, fn switches, sharing, name, or make it the default account. */
  async update(change: ConnectionChange): Promise<Outcome<ConnectionView>> {
    const done = await this.saving.run(() => this.#api.updateConnection.call(change), 'Couldn’t save the change.');
    if (done.ok) {
      this.#put(done.value);
      // a new default: the one before stopped being it, so the person's other accounts are read again
      if (change.isDefault === true) { await this.load(true); }
    }
    return done;
  }

  /**
   * The person's sources that sign in with an account (what disconnecting it would pause until they sign in again), to
   * warn first. None when the hub couldn't say: disconnecting then goes on as it did before the warning.
   */
  async sourcesUsing(connection: ConnectionId): Promise<readonly ConnectionSource[]> {
    try { return await this.#api.connectionSources.call({ connection }); } catch { return []; }
  }

  /** Disconnect: the system forgets the account and the hub deletes the credentials. The person's other accounts stay. */
  async disconnect(connection: ConnectionId): Promise<Outcome<boolean>> {
    const wasDefault = this.pages.value.value?.some((p) => p.connections.some((c) => c.id === connection && c.isDefault === true)) === true;
    const done = await this.saving.run(async () => (await this.#api.disconnect.call({ connection })).ok, 'Couldn’t disconnect.');
    if (done.ok) {
      this.#drop(connection);
      // the default went: another of the person's accounts became it
      if (wasDefault) { await this.load(true); }
    }
    return done;
  }

  /** Put a stored connection in its page, replacing the one held. */
  #put(connection: ConnectionView): void {
    this.#edit(connection.system, (list) => (list.some((c) => c.id === connection.id) ? list.map((c) => (c.id === connection.id ? connection : c)) : [connection, ...list]));
  }

  #drop(id: ConnectionId): void {
    const page = this.pages.value.value?.find((p) => p.connections.some((c) => c.id === id));
    if (page !== undefined) { this.#edit(page.system, (list) => list.filter((c) => c.id !== id)); }
  }

  #edit(system: SystemName, change: (list: readonly ConnectionView[]) => ConnectionView[]): void {
    const pages = this.pages.value.value;
    if (pages === undefined) { return; }
    this.pages.set(pages.map((p) => (p.system === system ? { ...p, connections: change(p.connections) } : p)));
  }
}
