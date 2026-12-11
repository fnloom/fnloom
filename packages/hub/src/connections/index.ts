/**
 * The connections module (build 4): per-person systems. A system that declares `connect` gets a page for every
 * person once an admin has configured it; each person connects their own account (OAuth through the hub's
 * `/connect/callback`, or a form), and that system's per-person fns then act as them. Credentials are a secret owned
 * by the person, sent only on the runs that act as that connection, and replaced when the system refreshes them.
 *
 * Owner: the hub lane. `StoreConnectionService` (`connections/service.ts`) implements `ConnectionService`.
 */
import type {
  ActorId, CodeSignIn, CodeSignInStatus, ConnectionChange, ConnectionId, ConnectionUpdate, ConnectionView, ConnectKey, ConnectPage, InstanceName, Json, RunConnection, SystemName, UserConnection,
} from '@fnloom/core';
import type { ConnectionSource, ConnectProvider, ProviderToken, SignInAppCheck, SignInAppCheckInput, SignInAppInput, SignInAppView, SourceKind, SourceSignIn } from '@fnloom/core';
import type { SignInWays } from './providers.ts';
import type { ConnectionGate, FnRef } from '../access/index.ts';
import type { CodeTarget, SignInOptions } from './service.ts';

/** Where the redirect sends the person back to (`/connect/<system>`), with the problem when it failed. */
export interface CallbackAnswer {
  readonly system: SystemName | undefined;
  readonly problem?: string | undefined;
  /** The binding cookie to clear, once the sign-in it tied is used up. */
  readonly clear?: string | undefined;
  /** The app page to go back to (a provider sign-in started from another page, the add-source wizard); absent: the system's connect page. */
  readonly returnTo?: string | undefined;
  /**
   * The address the sign-in started from, when fnloom.com sent the person back to another one (the hub's https
   * address, for a browser on plain http): the app page afterwards opens there, where the person is signed in.
   */
  readonly back?: string | undefined;
}

/**
 * The cookie that ties a provider sign-in to the browser that started it. The `connect` answer sets it (httpOnly, on
 * the callback path only) and the signed state carries its hash, so the callback finishes only in that browser: a
 * consent link handed to someone else can't link their account to the starter's connection.
 */
export interface ConnectBinding {
  readonly cookie: string;
  readonly value: string;
  /** Seconds the cookie lives: the connect window. */
  readonly maxAge: number;
  /** Send it over HTTPS only (the hub's public URL is https). */
  readonly secure: boolean;
}

/**
 * A key a fn's call acts through that signs in (its record's auth) and that the caller has no connection to: the call
 * can't run (the system would fail it `not-connected`), so the hub refuses it before anyone is asked to approve it.
 */
export interface UnconnectedKey {
  readonly system: SystemName;
  readonly key: ConnectKey;
  /** The key's own words (the service's label). */
  readonly label: string;
  /** Whether an admin connects it once, for everyone (rather than each person their own). */
  readonly shared: boolean;
  /** The system's connect page, under the hub's public URL (`/connect/<system>`). */
  readonly link: string;
}

/** How connecting began: the provider's URL and the browser binding (OAuth), or the finished connection (a form). */
export type ConnectStart = { readonly url: string; readonly binding: ConnectBinding } | { readonly connection: ConnectionView };

/** Per-person connections. */
export interface ConnectionService {
  /** Every `connect` system's page, with the asker's own connections to it. */
  pages(asker: ActorId): Promise<ConnectPage[]>;
  /**
   * Begin connecting: the provider's URL to send the person to (OAuth), or the finished connection (a form). Build 9:
   * an instance-scoped system (`ConnectDecl.scope`) connects to one `instance`, the way that instance said
   * (`InstanceConnect`); a shared one is connected by an admin, for everyone. A key-scoped system connects to one `key`
   * (an API service), the way its record says.
   */
  connect(asker: ActorId, system: SystemName, form?: Json, instance?: InstanceName, key?: ConnectKey, options?: SignInOptions): Promise<ConnectStart>;
  /**
   * Sign the person in to the provider a source kind of `system` names (manifest `sources[kind].connect`), for their
   * own sources: through fnloom Connect or the hub's own client. The connection is theirs only.
   */
  connectSource(asker: ActorId, system: SystemName, kind: SourceKind, options?: SignInOptions): Promise<ConnectStart>;
  /**
   * Sign in with a code through fnloom.com (for a browser fnloom.com can't send back to the hub: a phone on plain http,
   * a Tailscale address): the code to show and where to enter it. The hub polls fnloom.com itself and stores the
   * connection as the redirect flow does (several accounts: a new account is added, a known one renewed).
   */
  connectCode(asker: ActorId, target: CodeTarget, options?: Pick<SignInOptions, 'renew' | 'origin'>): Promise<CodeSignIn>;
  /** How the asker's own code sign-in stands. */
  codeStatus(asker: ActorId, id: ConnectionId): Promise<CodeSignInStatus>;
  /** Stop the asker's own code sign-in that is still waiting (false: it had already ended). */
  cancelCode(asker: ActorId, id: ConnectionId): Promise<boolean>;
  /** A pasted token for a source kind that takes one (`tokenPaste`), checked with the provider (at `baseUrl` for a self-hosted one). */
  connectToken(asker: ActorId, system: SystemName, kind: SourceKind, token: string, baseUrl?: string): Promise<ConnectionView>;
  /**
   * Which ways a person can sign in to a provider on this hub now (for these scopes), and why fnloom.com can't when it
   * can't. `fnloomScopes`: what is asked for through fnloom.com instead (`ProviderConnect.fnloomScopes`; default `scopes`).
   */
  signInWays(provider: ConnectProvider, scopes?: readonly string[], fnloomScopes?: readonly string[]): Promise<SignInWays>;
  /** Admins: how each provider's sign-ins are made (fnloom.com or the hub's own app), what needs them, the redirect to register. */
  signInApps(): Promise<SignInAppView[]>;
  /** Admins: use the hub's own app for a provider from now on (fnloom.com is never asked for it); its sign-ins connect again. */
  setSignInApp(input: SignInAppInput, by: ActorId): Promise<SignInAppView[]>;
  /** Admins: go back to fnloom.com for a provider; its sign-ins made with the own app connect again. */
  clearSignInApp(provider: ConnectProvider, by: ActorId): Promise<SignInAppView[]>;
  /**
   * "Check this app": ask the provider whether it knows a client id and secret, with no one signing in
   * (`connections/app-check.ts`): the one typed (with a secret), else the provider's saved app.
   */
  checkSignInApp(input: SignInAppCheckInput): Promise<SignInAppCheck>;
  /** The asker's connected provider sign-ins to a system (for picking one for a source). */
  providerConnections(asker: ActorId, system: SystemName): Promise<ConnectionView[]>;
  /**
   * One sign-in for the connect page and the sources: the asker's accounts with the provider a source kind of `system`
   * signs in to, to pick one for a source. Their accounts on connect pages (a calendar's, its default marked) and the
   * sign-ins other sources made, connected or needing a new sign-in, each account (email) once, the default first;
   * each with the scopes the kind needs that it wasn't granted (`missingScopes`), so the wizard can offer to sign in to
   * it again with that access (`connectSource`'s `renew`) instead of a second sign-in.
   */
  sourceAccounts(asker: ActorId, system: SystemName, kind: SourceKind): Promise<SourceSignIn[]>;
  /**
   * Point each source that signed in on its own at the owner's connect-page account for the same email and provider,
   * when that account is connected and covers the kind's scopes; then a source's own sign-in no source names any more
   * is folded into that account (removed) when the account covers its system's kinds. Idempotent; run at start. The
   * number of sources moved.
   */
  linkSourceSignIns(): Promise<number>;
  /**
   * The asker's own context sources that sign in with one of their connections (by name), so disconnecting it can
   * list what would pause first. Someone else's connection: refused as missing.
   */
  connectionSources(asker: ActorId, connection: ConnectionId): Promise<ConnectionSource[]>;
  /**
   * A fresh access token for a provider connection `owner` owns, refreshed first when it is about to run out. Throws
   * `ConnectionNeeded` (and marks the connection expired) when the person must sign in again.
   */
  providerToken(connection: ConnectionId, owner: ActorId): Promise<ProviderToken>;
  /**
   * The provider sent the person back to `/connect/callback` with these query params; `cookies` are the browser's and
   * must hold the binding `connect` set. Each sign-in finishes once: a replay changes nothing.
   */
  callback(params: Readonly<Record<string, string>>, cookies: Readonly<Record<string, string>>): Promise<CallbackAnswer>;
  /** Change the asker's own connection's settings, fn switches or sharing. */
  update(asker: ActorId, change: ConnectionChange): Promise<ConnectionView>;
  /** End the asker's own connection: the system revokes it where it can, then its secret and row go. */
  disconnect(asker: ActorId, connection: ConnectionId): Promise<boolean>;
  /** An instance sent refreshed credentials, or said they can't be refreshed (`connectionUpdate`); only for its own connections. */
  refreshed(system: SystemName, update: ConnectionUpdate, instance?: InstanceName): Promise<void>;
  /** How a person's per-person fns stand: their own connection, else the newest one shared with them. */
  gate(actor: ActorId, groups: ReadonlySet<ActorId>): Promise<ConnectionGate>;
  /**
   * For a call the person's gate found no connection for (`ConnectionGate.fn` undefined): the key-scoped fn's key it
   * would act through, when that key signs in. Read from the one key record in the database; undefined for a fn of no
   * key (or of no key-scoped system), a key that needs no connection, or a key with no record.
   */
  unconnected(record: FnRef, args?: Json): Promise<UnconnectedKey | undefined>;
  /** What a run acting as a connection carries: its credentials revealed. */
  /**
   * `actor`: whom the run is for; when they own the connection the run also names their other accounts to the system
   * (`RunConnection.accounts`), else only this one.
   */
  forRun(connection: UserConnection, actor?: ActorId): Promise<RunConnection>;
}
