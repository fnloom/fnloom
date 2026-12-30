/**
 * Per-person connections on the hub store. Connecting makes a `pending` row and asks the system where to send the
 * person, with a signed `state` naming the row; the redirect comes back to `/connect/callback`, the state is checked,
 * the system turns the provider's answer into an account and credentials, and the credentials become a secret owned
 * by the person. A connection's fns act as its owner, for them and for the people it is shared with.
 */
import { reject } from '@ayepi/core';
import { z } from 'zod';
import type { Logger } from '@ayepi/log';
import { ConnectKeyRecord, keyConnectOf } from '@fnloom/sdk';
import { ADDRESSED_PROVIDERS, CONNECT_PROVIDERS, ConnectionNeeded, type ConnectionProblem, PROVIDER_LABELS, connectScopes, missingGrantedScopes, restrictedScopes, ProviderCredentials, ProviderScope, SecureBaseUrl, signInVia, type ConnectionSource, type SourceSignIn, type SignInAppCheck, type SignInAppCheckInput, type SignInAppInput, type SignInAppView, type ConnectProvider, type ConnectVia, type ProviderConnect, type ProviderToken, type SourceKind } from '@fnloom/core';
import { SignInProblem, type PendingSignIn, type ProviderSignIns, type RenewSignIn, type SignInWays } from './providers.ts';
import type { OwnApps } from './own-apps.ts';
import { ConnectionId, ConnectKey, flow, type ConnectionAccount, InstanceConnect, Json, mapConcurrent, mintId, qualify, splitName, type ActorId, type ConnectDecl, type Filter, type FnConnectKey, type ConnectFlow, type ConnectionChange, type ConnectionFnOption, type ConnectionUpdate, type ConnectionView, type ConnectPage, type ConnectResult, type CodeSignIn, type CodeSignInStatus, type IdRandom, type InstanceName, type QualifiedName, type RunConnection, type SecretId, SystemName, type InstanceRecord, type UserConnection } from '@fnloom/core';
import { fnOwner } from '../catalog/catalog.ts';
import type { ConnectionGate, FnConnection, FnRef } from '../access/index.ts';
import { letsIn } from '../access/scope.ts';
import type { SecretVault } from '../api/index.ts';
import { randomSecret, sameText, sha256Url, SignedPayloads } from '../api/signed.ts';
import type { EventBus } from '../bus.ts';
import type { Catalog } from '../catalog/index.ts';
import { allRows } from '../store/rows.ts';
import type { LinkService, SystemConnection } from '../link/index.ts';
import type { HubStore } from '../store/index.ts';
import type { PeopleRules } from '../access/people.ts';
import type { ConnectionsEnv } from './env.ts';
import { fnloomReturnBase, knownOrigin, NO_SECURE_RETURN } from './return-address.ts';
import type { CallbackAnswer, ConnectBinding, ConnectionService, ConnectStart, UnconnectedKey } from './index.ts';
import { accountKey, accountOrder, chooseAccount, namedAccount, nextDefault, runAccount, sameGroup, type AccountChoice } from './accounts.ts';

/** Where providers send people back to, under the hub's public URL. */
export const CONNECT_CALLBACK_PATH = '/connect/callback';

/** What the connection service uses. */
export interface ConnectionDeps {
  readonly store: HubStore;
  /**
   * One person or several (`access/people.ts`): naming anyone but the owner, or a group, needs its capability. Absent
   * (a test), no such rule.
   */
  readonly people?: Pick<PeopleRules, 'onlyOwn' | 'severalPeople'>;

  readonly catalog: Pick<Catalog, 'manifest' | 'check' | 'fn'>;
  readonly link: Pick<LinkService, 'connection'>;
  readonly secrets: SecretVault;
  readonly bus: Pick<EventBus, 'publish'>;
  readonly log: Logger;
  readonly clock: () => number;
  readonly random?: IdRandom;
  readonly settings: ConnectionsEnv;
  /** The hub's public URL (`FNLOOM_URL`): the redirect is under it. */
  readonly hubUrl: string;
  /**
   * The hub's https addresses (empty while https is off): where fnloom.com sends a person back to when they started
   * on plain http on a network address, which it refuses (`return-address.ts`). Absent: none.
   */
  readonly httpsLinks?: () => readonly string[];
  /** Signs connect states; a new one each start (a person mid-sign-in across a restart connects again). */
  readonly stateKey?: Buffer;
  /** Sign-ins the hub makes itself (`ConnectFlow` `provider`, source kinds): fnloom Connect and the hub's own clients. Absent: none. */
  readonly signIns?: ProviderSignIns;
  /** The admins' own OAuth apps (Settings › Sign-in apps); absent: only the hub's settings' clients. */
  readonly ownApps?: OwnApps;
  /** The hub's display name, which fnloom.com's code page shows (the person checks it is their hub). Absent: "fnloom". */
  readonly hubName?: () => Promise<string>;
}

/** A code sign-in the hub is polling fnloom.com for (memory only: a restart means getting a new code). */
interface CodeRun {
  readonly row: UserConnection;
  readonly pending: PendingSignIn;
  readonly deviceCode: string;
  readonly expiresAt: number;
  /** Seconds between polls (fnloom.com's `interval`, raised by each `slow_down`). */
  interval: number;
  status: CodeSignInStatus['status'] | 'finishing';
  connection?: ConnectionView;
  problem?: string;
  timer?: ReturnType<typeof setTimeout>;
}

/** Whether a code sign-in still waits (a function, so a check after an await reads it afresh). */
const waiting = (run: CodeRun): boolean => run.status === 'waiting';

/** Where a code sign-in is for: a system's provider sign-in (its instance or key), or a source kind of a system. */
export interface CodeTarget {
  readonly system: SystemName;
  readonly instance?: InstanceName | undefined;
  readonly key?: ConnectKey | undefined;
  readonly kind?: SourceKind | undefined;
}

/** Where to make a provider's own app, and what to choose there, in a few words. */
const APP_INSTRUCTIONS: Readonly<Record<ConnectProvider, string>> = {
  google: 'In Google Cloud (console.cloud.google.com › Google Auth Platform › Clients), make a Web application client and add the redirect URL below. Turn on the APIs your systems use (Drive, Calendar).',
  microsoft: 'In Microsoft Entra (entra.microsoft.com › App registrations), register an app for the accounts you need, add a Web redirect URI (below), make a client secret, and add the Microsoft Graph delegated permissions your systems use.',
  dropbox: 'In the Dropbox App Console (dropbox.com/developers/apps), make a Scoped access app, add the redirect URI below, and tick the permissions your systems use.',
  github: 'In GitHub (Settings › Developer settings › OAuth Apps, or your organization\'s), make an OAuth App with the callback URL below. For GitHub Enterprise Server, give its address.',
  gitlab: 'In GitLab (your group or user › Applications), make a confidential application with the redirect URI below and the scopes your systems use. For a self-managed GitLab, give its address.',
  zendesk: 'In Zendesk (Admin Center › Apps and integrations › APIs › OAuth clients), add a confidential client with the redirect URL below; give its unique identifier, its secret and your Zendesk address (https://yourcompany.zendesk.com).',
};

/** How a provider sign-in is started: through fnloom Connect or the hub's own client (absent: the hub's when it has one), and the app page to come back to. */
export interface SignInOptions {
  readonly via?: Exclude<ConnectVia, 'token'> | undefined;
  /** A path in the web app (`/context?…`) to send the person back to; absent: the system's connect page. */
  readonly returnTo?: string | undefined;
  /** The hub's address as the browser that starts the sign-in sees it (its request's origin). */
  readonly origin?: string | undefined;
  /**
   * Signing in to one of the person's own accounts again (it expired): the provider is pointed at that account (its
   * email) instead of showing its account chooser. Absent: adding an account, where the chooser is always shown.
   */
  readonly renew?: ConnectionId | undefined;
}

/** An access token this close to running out is refreshed before it is handed over. */
const REFRESH_SKEW = 5 * 60_000;

/** The view of a connection a page shows (no credentials). */
export function connectionView(row: UserConnection): ConnectionView {
  const { credentials: _credentials, ...view } = row;
  return view;
}

/**
 * The account line of a sign-in made through fnloom.com that still holds a restricted scope fnloom.com no longer asks
 * for: it keeps working until it is made again, which then gets only what fnloom.com allows (or the hub's own app).
 */
export function oldAccessNotice(provider: ConnectProvider, scopes: readonly string[]): string {
  const label = PROVIDER_LABELS[provider];
  const what = [...new Set(scopes.map((scope) => (/gmail|mail\.google\.com/i.test(scope) ? 'Gmail' : /\/auth\/drive/i.test(scope) ? `all of ${label} Drive` : scope)))].join(' and ');
  return `Signed in through fnloom.com with access to ${what}, which fnloom.com no longer gives. It keeps working until you sign in again; after that, through fnloom.com you pick the files it may read, or an admin sets up the hub's own ${label} app for full access.`;
}

/** The switches of a fn of an instance-scoped system that neither the connection nor the declaration names. */
const ON_WITHOUT_ASKING: ConnectionFnOption = { on: true, ask: false };

/** How one connection is made: the flow, the instance or key it is to, and whether one admin connection serves everyone. */
interface ConnectHow {
  readonly flow: ConnectFlow;
  readonly instance?: InstanceName | undefined;
  readonly key?: ConnectKey | undefined;
  readonly share: boolean;
}

/** One key of a key-scoped system, as its page shows it. */
type KeyEntry = NonNullable<ConnectPage['keys']>[number];

/** The key of an instance (or of a connection key) in the gate's map. */
function instanceKey(system: string, instance: string): string {
  return `${system}/${instance}`;
}

/** The records of a key type read per query page (`ConnectDecl.keys`). */
const KEY_PAGE = 200;

/** The key a fn of a key-scoped system acts through: fixed, or read from the call's args; undefined without one. */
function fnKey(connectKey: FnConnectKey | undefined, args: Json | undefined): ConnectKey | undefined {
  if (connectKey === undefined) return undefined;
  if (typeof connectKey === 'string') return connectKey;
  const value = args !== null && typeof args === 'object' && !Array.isArray(args) ? args[connectKey.arg] : undefined;
  const key = ConnectKey.safeParse(value);
  return key.success ? key.data : undefined;
}

/** The instances a page lists: those not removed whose connect has a flow. */
function instancePages(rows: readonly InstanceRecord[]): NonNullable<ConnectPage['instances']> {
  return rows.flatMap((row) => (row.status === 'removed' || row.connect?.flow === undefined ? []
    : [{ instance: row.instance, label: row.description === '' ? row.instance : row.description, connect: row.connect }]));
}

/** Connections over the store. */
export class StoreConnectionService implements ConnectionService {
  readonly #deps: ConnectionDeps;
  readonly #states: SignedPayloads;
  /** Sign-ins whose callback is being finished now. */
  readonly #claimed = new Set<ConnectionId>();
  /** The last refresh queued for each connection. */
  readonly #refreshing = new Map<ConnectionId, Promise<void>>();
  /** Provider sign-ins started and not back yet (their PKCE verifier or one-time key), in memory only. */
  readonly #pending = new Map<ConnectionId, PendingSignIn>();
  /** Code sign-ins, by their connection: polled until done, then kept a while for the page to read how they ended. */
  readonly #codes = new Map<ConnectionId, CodeRun>();
  /** A provider connection's token refresh going on now, so two callers share one. */
  readonly #tokens = new Map<ConnectionId, Promise<ProviderToken>>();
  /**
   * Source sign-ins started to sign in to one of the person's source sign-ins again (`connectSource`'s `renew`), by
   * the pending row: the one it renews, in place, when the same account signs in (a connect page's accounts are
   * renewed in place anyway). Memory only, like the sign-ins themselves.
   */
  readonly #renews = new Map<ConnectionId, ConnectionId>();

  constructor(deps: ConnectionDeps) {
    this.#deps = deps;
    this.#states = new SignedPayloads(() => deps.clock(), deps.stateKey);
  }

  get #redirect(): string {
    return new URL(CONNECT_CALLBACK_PATH, this.#deps.hubUrl).toString();
  }

  async pages(asker: ActorId): Promise<ConnectPage[]> {
    // the asker's connections and the systems' instances in one query each (not one per system), the keys alongside
    const { decls, connections, instances, keys } = await flow()
      .step('decls', () => this.#decls())
      .step('connections', ['decls'], ({ decls: all }) => (all.length === 0 ? [] : allRows(this.#table(), { where: { owner: asker, system: { in: all.map((entry) => entry.system) } } })))
      .step('instances', ['decls'], ({ decls: all }) => this.#instanceRows(all.filter((entry) => entry.decl.scope === 'instance').map((entry) => entry.system)))
      .step('keys', ['decls'], ({ decls: all }) => mapConcurrent(all, ({ decl }) => (decl.scope === 'key' ? this.#keyEntries(decl, asker) : undefined)))
      .run();
    // provider sign-ins made while their system was away get their choices now
    const filled = await this.#fillChoices(connections.filter((row) => row.provider !== undefined && decls.some((entry) => entry.system === row.system && entry.decl.how.flow === 'provider')));
    const rows = connections.map((row) => filled.find((one) => one.id === row.id) ?? row);
    return decls.map(({ system, decl, ready }, index): ConnectPage => {
      const own = rows.filter((row) => row.system === system);
      const shown = decl.scope === 'instance' ? instancePages(instances.filter((row) => row.system === system)) : undefined;
      const entries = keys[index];
      return {
        system, decl, ready, redirect: this.#redirect, connections: own.sort((a, b) => b.createdAt - a.createdAt).map(connectionView),
        ...(shown === undefined ? {} : { instances: shown }), ...(entries === undefined ? {} : { keys: entries }),
      };
    });
  }

  async connect(asker: ActorId, system: SystemName, form?: Json, instance?: InstanceName, key?: ConnectKey, options: SignInOptions = {}): Promise<ConnectStart> {
    const how = await this.#how(asker, system, await this.#decl(system), instance, key);
    const now = this.#deps.clock();
    const row: UserConnection = {
      id: mintId('connection', this.#deps.random), system, ...(how.instance === undefined ? {} : { instance: how.instance }), ...(how.key === undefined ? {} : { key: how.key }),
      owner: asker, status: 'pending', settings: {}, fns: {},
      // a shared instance connection (an admin's sign-in) serves everyone
      share: how.share ? { visibility: 'public', with: [] } : { visibility: 'private', with: [] }, createdAt: now, updatedAt: now,
    };
    const at = { ...(how.instance === undefined ? {} : { instance: how.instance }), ...(how.key === undefined ? {} : { key: how.key }) };
    if (how.flow.flow === 'form') {
      if (form === undefined) { throw reject(422, 'FORM_NEEDED', `connecting to ${system} needs its form filled in`); }
      const problems = await this.#deps.catalog.check(system, how.flow.form, form);
      if (problems.length > 0) { throw reject(422, 'INVALID_FORM', problems.join('; ')); }
      await this.#begin(row);
      try {
        const result = await this.#call(system, how.instance, (c, signal) => c.peer.call('connectFinish', { connection: row.id, owner: asker, ...at, redirect: this.#redirect, answer: { form } }, { signal }));
        return { connection: connectionView(await this.#finish(row, result)) };
      } catch (error) {
        await this.#table().remove(row.id);
        throw error;
      }
    }
    if (how.flow.flow === 'provider') return this.#startProvider({ ...row, provider: how.flow.provider }, how.flow, options);
    await this.#begin(row);
    const window = this.#deps.settings.FNLOOM_CONNECT_WINDOW;
    const browser = randomSecret();
    const state = this.#states.sign({ c: row.id, b: sha256Url(browser) }, now + window);
    try {
      const { url } = await this.#call(system, how.instance, (c, signal) => c.peer.call('connectStart', { connection: row.id, owner: asker, ...at, redirect: this.#redirect, state }, { signal }));
      const binding: ConnectBinding = { cookie: bindingCookie(row.id), value: browser, maxAge: Math.ceil(window / 1000), secure: this.#redirect.startsWith('https:') };
      return { url, binding };
    } catch (error) {
      await this.#table().remove(row.id);
      throw error;
    }
  }

  async callback(params: Readonly<Record<string, string>>, cookies: Readonly<Record<string, string>>): Promise<CallbackAnswer> {
    const signed = this.#states.read(StatePayload, params['state']);
    const state = signed === undefined ? undefined : { connection: signed.c, browser: signed.b };
    const row = state === undefined ? undefined : await this.#table().get(state.connection);
    if (state === undefined || row?.status !== 'pending' || this.#claimed.has(row.id)) {
      return { system: row?.system, problem: 'This sign-in link has expired or was already used. Connect again.' };
    }
    const cookie = bindingCookie(row.id);
    const browser = cookies[cookie];
    if (browser === undefined || !sameText(sha256Url(browser), state.browser)) {
      // another browser came back with this state (a consent link passed on): the starter's sign-in stays open
      this.#deps.log.warn('connection.wrong-browser', { connection: row.id, system: row.system });
      return { system: row.system, problem: 'This sign-in was started in another browser. Connect again from this one.' };
    }
    // claimed before any wait, so a replayed callback can't finish (or fail) the same sign-in twice
    this.#claimed.add(row.id);
    try {
      const problem = row.provider === undefined ? await this.#complete(row, params) : await this.#completeProvider(row, params);
      return { system: row.system, problem, clear: cookie, ...(signed?.r === undefined ? {} : { returnTo: signed.r }), ...(signed?.o === undefined ? {} : { back: signed.o }) };
    } finally {
      this.#claimed.delete(row.id);
    }
  }

  async connectSource(asker: ActorId, system: SystemName, kind: SourceKind, options: SignInOptions = {}): Promise<ConnectStart> {
    const { row, connect } = await this.#sourceSignIn(asker, system, kind, options.renew);
    return this.#startProvider(row, connect, options);
  }

  /**
   * The pending row of a sign-in for a source kind, and the scopes it asks for. Adding an account ("Add another
   * account"; one account everywhere): an account on the provider's connect page (`#providerPage`) asking for the
   * page's scopes and the kind's, so it shows there and in Settings › Connections like any other; a sign-in of the
   * kind's own system for the kind's scopes only when no page signs in to the provider. Signing in again to one of the person's accounts with the kind's provider
   * (`renew`: a connect page's account, or another source's sign-in; one sign-in for both): a sign-in of that account's
   * own system, asking for what it was granted and what the kind needs too, so the account keeps working wherever it
   * is used and now covers the source as well. When the same account signs in, a connect page's account is renewed in
   * place (several accounts), and a source's sign-in too (`#renews`); another account is added beside them.
   */
  async #sourceSignIn(asker: ActorId, system: SystemName, kind: SourceKind, renew: ConnectionId | undefined): Promise<{ row: UserConnection; connect: ProviderConnect }> {
    const connect = await this.#sourceConnect(system, kind);
    const now = this.#deps.clock();
    const base = {
      id: mintId('connection', this.#deps.random), provider: connect.provider, owner: asker, status: 'pending' as const, settings: {}, fns: {},
      share: { visibility: 'private' as const, with: [] }, createdAt: now, updatedAt: now,
    };
    if (renew === undefined) {
      // one account everywhere: a new account is made on the provider's connect page (several accounts), asking for
      // the page's access and the kind's together; a provider no connect page signs in to keeps a sign-in of its own
      const page = await this.#providerPage(asker, system, connect.provider);
      if (page === undefined) return { row: { ...base, system }, connect };
      const pageFnloom = page.how.fnloomScopes ?? page.how.scopes;
      const kindFnloom = connect.fnloomScopes ?? connect.scopes;
      const gone = new Set(restrictedScopes(connect.provider, pageFnloom));
      return {
        row: { ...base, system: page.system },
        connect: {
          ...connect, scopes: [...new Set([...page.how.scopes, ...connect.scopes])],
          // through fnloom.com never a restricted scope (a page that needs one signs in through the hub's own app)
          fnloomScopes: [...new Set([...pageFnloom.filter((scope) => !gone.has(scope)), ...kindFnloom])],
        },
      };
    }
    const known = await this.#table().get(renew);
    if (known === undefined || known.owner !== asker || known.provider !== connect.provider || known.status === 'pending') {
      throw reject(404, 'NOT_FOUND', 'No such account of yours to sign in to again.');
    }
    const row: UserConnection = { ...base, system: known.system, ...(known.instance === undefined ? {} : { instance: known.instance }), ...(known.key === undefined ? {} : { key: known.key }) };
    if (!(await this.#isAccount(row))) {
      this.#renews.set(row.id, known.id);
      setTimeout(() => { this.#renews.delete(row.id); }, this.#deps.settings.FNLOOM_CONNECT_WINDOW).unref();
    }
    // what it has (as the provider named it) and what the kind needs; through fnloom.com never a restricted scope
    const had = (known.scopes ?? []).filter((scope) => ProviderScope.safeParse(scope).success);
    const restricted = new Set(restrictedScopes(connect.provider, had));
    const both = (more: readonly string[]): string[] => [...new Set([...had, ...more])];
    return {
      row,
      connect: { ...connect, scopes: both(connect.scopes), fnloomScopes: [...new Set([...had.filter((scope) => !restricted.has(scope)), ...(connect.fnloomScopes ?? connect.scopes)])] },
    };
  }

  /**
   * The connect page a provider's new account goes on (one account everywhere): the kind's own system's page when it
   * signs in to that provider, else another page that does (one person connects per system, not per instance or key),
   * the one the person already has accounts with that provider on first, then a page that can take connections now,
   * then by title. None when no page signs in to the provider (GitHub, GitLab): the source keeps a sign-in of its own.
   */
  async #providerPage(asker: ActorId, system: SystemName, provider: ConnectProvider): Promise<{ system: SystemName; how: Extract<ConnectFlow, { flow: 'provider' }> } | undefined> {
    const pages = (await this.#decls()).flatMap(({ system: one, decl, ready }) => (
      decl.how.flow === 'provider' && decl.how.provider === provider && (decl.scope === undefined || decl.scope === 'system') ? [{ system: one, how: decl.how, ready }] : []));
    const own = pages.find((page) => page.system === system);
    if (own !== undefined) return { system: own.system, how: own.how };
    if (pages.length === 0) return undefined;
    const used = new Set((await allRows(this.#table(), { where: { owner: asker, provider, status: { in: ['connected', 'expired'] } } })).map((row) => row.system));
    const [best] = [...pages].sort((a, b) => (used.has(b.system) ? 1 : 0) - (used.has(a.system) ? 1 : 0) || (b.ready ? 1 : 0) - (a.ready ? 1 : 0));
    return best === undefined ? undefined : { system: best.system, how: best.how };
  }

  async connectToken(asker: ActorId, system: SystemName, kind: SourceKind, token: string, baseUrl?: string): Promise<ConnectionView> {
    const connect = await this.#sourceConnect(system, kind);
    if (connect.tokenPaste !== true) { throw reject(422, 'NO_TOKEN_PASTE', `${kind} sources sign in through ${PROVIDER_LABELS[connect.provider]}'s page, not a pasted token`); }
    // the token goes to this address: never in the clear across a network
    if (baseUrl !== undefined && !SecureBaseUrl.safeParse(baseUrl).success) { throw reject(400, 'INSECURE_ADDRESS', 'Use an https address for the server (http only on this computer).'); }
    if (baseUrl === undefined && ADDRESSED_PROVIDERS.includes(connect.provider)) { throw reject(400, 'ADDRESS_NEEDED', `Give your ${PROVIDER_LABELS[connect.provider]} address with the token (https://yourcompany.zendesk.com).`); }
    const signIns = this.#signIns();
    let account: string | undefined;
    try {
      account = await signIns.account(connect.provider, token, baseUrl);
    } catch (error) {
      if (error instanceof ConnectionNeeded) { throw reject(422, 'TOKEN_REFUSED', `${PROVIDER_LABELS[connect.provider]} refused that token; check it and its scopes.`); }
      throw error;
    }
    const now = this.#deps.clock();
    const row: UserConnection = {
      id: mintId('connection', this.#deps.random), system, provider: connect.provider, owner: asker, status: 'pending', settings: {}, fns: {},
      share: { visibility: 'private', with: [] }, createdAt: now, updatedAt: now,
    };
    await this.#table().insert(row);
    const credentials: ProviderCredentials = { kind: 'provider', provider: connect.provider, via: 'token', accessToken: token, scopes: [], ...(baseUrl === undefined ? {} : { baseUrl }) };
    const label = account ?? (baseUrl === undefined ? PROVIDER_LABELS[connect.provider] : new URL(baseUrl).host);
    return connectionView(await this.#finish(row, { account: { label, detail: 'A pasted token' }, credentials: Json.parse(credentials) }));
  }

  /**
   * Provider sign-ins stored before their way and scopes were kept in plain (`UserConnection.via`, `scopes`): each
   * filled from its sealed tokens (fnloom.com's are `connect`, the hub's own app's and pasted tokens `own`). Run once
   * at start; idempotent. The number of rows filled.
   */
  async fillSignInWays(): Promise<number> {
    let filled = 0;
    for (const row of await allRows(this.#table(), { where: { status: { in: ['connected', 'expired'] } } })) {
      if (row.provider === undefined || row.via !== undefined) continue;
      const read = ProviderCredentials.safeParse(await this.#credentials(row).catch(() => undefined));
      if (!read.success) continue;
      await this.#table().update(row.id, { via: signInVia(read.data.via), scopes: [...read.data.scopes] });
      filled += 1;
    }
    if (filled > 0) this.#deps.log.info('connection.ways-filled', { filled });
    return filled;
  }

  async signInWays(provider: ConnectProvider, scopes: readonly string[] = [], fnloomScopes: readonly string[] = scopes): Promise<SignInWays> {
    return this.#deps.signIns === undefined ? { fnloom: false, hub: false, why: 'This hub signs in to no providers.' } : this.#deps.signIns.ways(provider, scopes, fnloomScopes);
  }

  async signInApps(): Promise<SignInAppView[]> {
    const needs = await this.#providerNeeds();
    const out: SignInAppView[] = [];
    for (const provider of CONNECT_PROVIDERS) {
      const wanted = needs.filter((need) => need.provider === provider);
      const signIns = this.#deps.signIns;
      const own = await signIns?.ownApp(provider);
      // through fnloom.com each asks for its fnloomScopes when it has them (Google Drive: drive.file)
      const fnloomScopes = [...new Set(wanted.flatMap((need) => need.fnloomScopes ?? need.scopes))];
      const whyNot = signIns === undefined ? 'This hub signs in to no providers.' : await signIns.fnloomWhyNot(provider, fnloomScopes);
      out.push({
        provider, label: PROVIDER_LABELS[provider], use: own !== undefined ? 'own' : whyNot === undefined ? 'fnloom' : 'none',
        ...(own === undefined ? {} : { own: { clientId: own.clientId, ...(own.baseUrl === undefined ? {} : { baseUrl: own.baseUrl }), ...(own.tenant === undefined ? {} : { tenant: own.tenant }), from: own.from } }),
        fnloom: whyNot === undefined ? { available: true } : { available: false, why: whyNot },
        redirect: this.#redirect, instructions: APP_INSTRUCTIONS[provider],
        needs: wanted.map((need) => ({ what: need.what, scopes: need.scopes })),
        connections: (await this.#madeWith(provider)).length,
      });
    }
    return out;
  }

  async setSignInApp(input: SignInAppInput, by: ActorId): Promise<SignInAppView[]> {
    if (this.#deps.ownApps === undefined) { throw reject(503, 'NO_SIGN_IN_APPS', 'This hub keeps no sign-in apps.'); }
    // the client secret and people's tokens go to this address: never in the clear across a network
    if (input.baseUrl !== undefined && !SecureBaseUrl.safeParse(input.baseUrl).success) { throw reject(400, 'INSECURE_ADDRESS', 'Use an https address for the server (http only on this computer).'); }
    if (input.baseUrl === undefined && ADDRESSED_PROVIDERS.includes(input.provider)) { throw reject(400, 'ADDRESS_NEEDED', `Give your ${PROVIDER_LABELS[input.provider]} address (https://yourcompany.zendesk.com).`); }
    await this.#deps.ownApps.set(input.provider, input, by);
    await this.#switched(input.provider, 'its own app');
    return this.signInApps();
  }

  async checkSignInApp(input: SignInAppCheckInput): Promise<SignInAppCheck> {
    const signIns = this.#deps.signIns;
    if (signIns === undefined) { throw reject(503, 'NO_SIGN_IN_APPS', 'This hub signs in to no providers.'); }
    const saved = await signIns.ownApp(input.provider);
    // the app as typed (before it is saved), its id or server falling back to the saved app's; else the saved app
    const client = input.clientSecret !== undefined
      ? { clientId: input.clientId ?? saved?.clientId ?? '', clientSecret: input.clientSecret, ...(input.baseUrl === undefined ? {} : { baseUrl: input.baseUrl }), ...(input.tenant === undefined ? {} : { tenant: input.tenant }) }
      : saved;
    if (client === undefined || client.clientId === '') { throw reject(400, 'NO_APP_TO_CHECK', `Enter the ${PROVIDER_LABELS[input.provider]} app's client id and secret to check it.`); }
    const checked = await signIns.checkApp(input.provider, client, this.#redirect);
    this.#deps.log.info('connection.sign-in-app.checked', { provider: input.provider, result: checked.result });
    return checked;
  }

  async clearSignInApp(provider: ConnectProvider, by: ActorId): Promise<SignInAppView[]> {
    if (this.#deps.ownApps === undefined) { throw reject(503, 'NO_SIGN_IN_APPS', 'This hub keeps no sign-in apps.'); }
    if (await this.#deps.ownApps.clear(provider, by)) await this.#switched(provider, 'fnloom.com');
    return this.signInApps();
  }

  /** The way a provider's sign-ins are made changed: every sign-in made through the provider's page asks to connect again. */
  async #switched(provider: ConnectProvider, now: string): Promise<void> {
    const rows = await this.#madeWith(provider);
    for (const row of rows) {
      await this.#table().update(row.id, { status: 'expired', problem: `An admin changed how this hub signs in to ${PROVIDER_LABELS[provider]} (now ${now}). Connect again.`, updatedAt: this.#deps.clock() });
    }
    if (rows.length > 0) this.#changed();
    this.#deps.log.info('connection.sign-in-app.changed', { provider, expired: rows.length });
  }

  /** The connected sign-ins to a provider made through its page (not pasted tokens). */
  async #madeWith(provider: ConnectProvider): Promise<UserConnection[]> {
    const rows = await allRows(this.#table(), { where: { provider, status: 'connected' } });
    const out: UserConnection[] = [];
    for (const row of rows) {
      const credentials = ProviderCredentials.safeParse(await this.#credentials(row).catch(() => undefined));
      if (!credentials.success || credentials.data.via !== 'token') out.push(row);
    }
    return out;
  }

  /** What signs in to each provider on this hub: systems that connect through the hub, and the source kinds systems offer. */
  async #providerNeeds(): Promise<Array<{ provider: ConnectProvider; what: string; scopes: string[]; fnloomScopes?: string[] }>> {
    const records = (await allRows(this.#deps.store.table('systems'))).filter((record) => record.status !== 'removed');
    const manifests = await mapConcurrent(records, (record) => this.#deps.catalog.manifest(record.name));
    return manifests.flatMap((manifest) => {
      if (manifest === undefined) return [];
      const how = manifest.connect?.how;
      const fnloomOf = (connect: ProviderConnect) => (connect.fnloomScopes === undefined ? {} : { fnloomScopes: [...connect.fnloomScopes] });
      const own = how?.flow === 'provider' ? [{ provider: how.provider, what: manifest.connect?.title ?? manifest.name, scopes: [...how.scopes], ...fnloomOf(how) }] : [];
      const kinds = Object.values(manifest.sources ?? {}).flatMap((decl) => (decl.connect === undefined ? [] : [{ provider: decl.connect.provider, what: decl.label, scopes: [...decl.connect.scopes], ...fnloomOf(decl.connect) }]));
      return [...own, ...kinds];
    });
  }

  async providerConnections(asker: ActorId, system: SystemName): Promise<ConnectionView[]> {
    const rows = await allRows(this.#table(), { where: { owner: asker, system, status: 'connected' } });
    return rows.filter((row) => row.provider !== undefined).sort((a, b) => b.createdAt - a.createdAt).map(connectionView);
  }

  async sourceAccounts(asker: ActorId, system: SystemName, kind: SourceKind): Promise<SourceSignIn[]> {
    const connect = await this.#sourceConnect(system, kind);
    const rows = await allRows(this.#table(), { where: { owner: asker, provider: connect.provider, status: { in: ['connected', 'expired'] } } });
    const accounts = new Set<SystemName>();
    for (const one of new Set(rows.map((row) => row.system))) {
      if (await this.#isAccount({ system: one, provider: connect.provider })) accounts.add(one);
    }
    const listed = rows.map((row) => ({ row, missing: missingGrantedScopes(connect, row), account: accounts.has(row.system) }));
    // one entry per account (the same email on a calendar's page and a source's sign-in): the one that works for the
    // kind as it is, else a connect page's account (so signing in again widens the one the person sees), the default, the newest
    const rank = (one: (typeof listed)[number]): number[] => [one.row.status === 'connected' ? 0 : 1, one.missing.length === 0 ? 0 : 1, one.account ? 0 : 1, one.row.isDefault === true ? 0 : 1, -one.row.createdAt];
    const better = (a: (typeof listed)[number], b: (typeof listed)[number]): number => {
      const ra = rank(a);
      const rb = rank(b);
      return ra.reduce((found, value, at) => (found !== 0 ? found : value - (rb[at] ?? 0)), 0);
    };
    const chosen = new Map<string, (typeof listed)[number]>();
    for (const one of listed) {
      const key = accountKey(one.row) ?? one.row.id;
      const kept = chosen.get(key);
      if (kept === undefined || better(one, kept) < 0) chosen.set(key, one);
    }
    return [...chosen.values()].sort((a, b) => accountOrder(a.row, b.row)).map(({ row, missing }) => ({
      ...connectionView(row), ...(missing.length === 0 ? {} : { missingScopes: missing }),
    }));
  }

  /**
   * One sign-in for the connect page and the sources: a source that signed in on its own (its sign-in is a row of the
   * kind's system) to an account the person also has on a connect page (the same email, the same provider) is pointed
   * at that account, so it uses that account's tokens and its refresh from then on, but only when that account is
   * connected and was granted everything the kind needs: a source is never moved to a sign-in that would stop it. The
   * source's own sign-in stays while a source names it, and is folded into the account once none does
   * (`#foldSourceSignIns`). Run at every start; a source already on an account is left alone, so it can run again.
   * The number of sources moved.
   */
  async linkSourceSignIns(): Promise<number> {
    const sources = this.#deps.store.table('contextSources');
    const accountSystems = new Map<string, boolean>();
    const isAccount = async (row: Pick<UserConnection, 'system' | 'provider'>): Promise<boolean> => {
      const key = `${row.system}\u0000${row.provider ?? ''}`;
      const known = accountSystems.get(key);
      if (known !== undefined) return known;
      const found = await this.#isAccount(row);
      accountSystems.set(key, found);
      return found;
    };
    let moved = 0;
    for (const source of await allRows(sources)) {
      if (source.connection === undefined) continue;
      const id = ConnectionId.safeParse(source.connection);
      const own = id.success ? await this.#table().get(id.data) : undefined;
      if (own?.provider === undefined || own.owner !== source.owner || (own.status !== 'connected' && own.status !== 'expired') || (await isAccount(own))) continue;
      const key = accountKey(own);
      if (key === undefined) continue;
      const connect = await this.#sourceConnect(own.system, source.kind).catch(() => undefined);
      if (connect?.provider !== own.provider) continue;
      const same: UserConnection[] = [];
      for (const row of await allRows(this.#table(), { where: { owner: source.owner, provider: own.provider, status: 'connected' } })) {
        if (row.id !== own.id && accountKey(row) === key && (await isAccount(row)) && missingGrantedScopes(connect, row).length === 0) same.push(row);
      }
      const [target] = same.sort((a, b) => (b.isDefault === true ? 1 : 0) - (a.isDefault === true ? 1 : 0) || b.createdAt - a.createdAt);
      if (target === undefined) continue;
      await sources.update(source.id, { connection: target.id });
      moved += 1;
      this.#deps.log.info('connection.source-linked', { source: source.id, from: own.id, to: target.id });
    }
    await this.#foldSourceSignIns(isAccount);
    return moved;
  }

  /**
   * One account everywhere: a source's own sign-in that no source names any more is folded into the person's
   * connect-page account for it (the same owner, provider and email, connected, and granted what every source kind of
   * its system that signs in to that provider needs), so the account is the only one left: the sign-in and its secret
   * are removed. One a source still names, or with no such account, stays as it is and keeps working.
   */
  async #foldSourceSignIns(isAccount: (row: Pick<UserConnection, 'system' | 'provider'>) => Promise<boolean>): Promise<number> {
    const named = new Set((await allRows(this.#deps.store.table('contextSources'))).flatMap((source) => (source.connection === undefined ? [] : [source.connection])));
    const rows = await allRows(this.#table());
    let folded = 0;
    for (const own of rows) {
      if (own.provider === undefined || named.has(own.id) || (own.status !== 'connected' && own.status !== 'expired') || (await isAccount(own))) continue;
      const key = accountKey(own);
      if (key === undefined) continue;
      const provider = own.provider;
      const kinds = Object.values((await this.#deps.catalog.manifest(own.system))?.sources ?? {}).flatMap((kind) => (kind.connect?.provider === provider ? [kind.connect] : []));
      if (kinds.length === 0) continue;
      let into: UserConnection | undefined;
      for (const row of rows) {
        if (row.id === own.id || row.owner !== own.owner || row.provider !== provider || row.status !== 'connected' || accountKey(row) !== key) continue;
        if (!(await isAccount(row)) || kinds.some((kind) => missingGrantedScopes(kind, row).length > 0)) continue;
        into = row;
        break;
      }
      if (into === undefined) continue;
      if (own.credentials !== undefined) await this.#deps.secrets.remove(own.credentials);
      await this.#table().remove(own.id);
      folded += 1;
      this.#deps.log.info('connection.source-sign-in-folded', { connection: own.id, into: into.id });
    }
    if (folded > 0) this.#changed();
    return folded;
  }

  async providerToken(connection: ConnectionId, owner: ActorId): Promise<ProviderToken> {
    const row = await this.#table().get(connection);
    if (row?.provider === undefined || row.owner !== owner) throw new ConnectionNeeded('The source\'s sign-in is gone; connect it again.');
    if (row.status !== 'connected') throw new ConnectionNeeded(row.problem ?? `The ${PROVIDER_LABELS[row.provider]} sign-in needs connecting again.`);
    const going = this.#tokens.get(row.id);
    if (going !== undefined) return going;
    const fresh = this.#freshToken(row).finally(() => { this.#tokens.delete(row.id); });
    this.#tokens.set(row.id, fresh);
    return fresh;
  }

  /** A provider connection's token, refreshed (and stored) first when it is about to run out; `ConnectionNeeded` marks the connection expired. */
  async #freshToken(row: UserConnection): Promise<ProviderToken> {
    const stored = await this.#credentials(row);
    const read = ProviderCredentials.safeParse(stored);
    if (!read.success) throw new ConnectionNeeded('The sign-in\'s tokens can\'t be read; connect again.');
    let credentials = read.data;
    if (credentials.expiresAt !== undefined && credentials.expiresAt - this.#deps.clock() < REFRESH_SKEW) {
      try {
        credentials = await this.#signIns().refresh(credentials);
      } catch (error) {
        if (error instanceof ConnectionNeeded) {
          await this.#table().update(row.id, { status: 'expired', problem: error.message, updatedAt: this.#deps.clock() });
          this.#needsReconnect(row, error.message);
          this.#deps.log.info('connection.expired', { connection: row.id, provider: row.provider });
          this.#changed();
        }
        throw error;
      }
      const secret = await this.#store(row, Json.parse(credentials));
      await this.#table().update(row.id, { credentials: secret, updatedAt: this.#deps.clock(), via: signInVia(credentials.via), scopes: [...credentials.scopes], ...(credentials.expiresAt === undefined ? {} : { expiresAt: credentials.expiresAt }) });
      if (row.credentials !== undefined) await this.#deps.secrets.remove(row.credentials);
      this.#deps.log.info('connection.refreshed', { connection: row.id, provider: row.provider });
    } else if (row.via === undefined) {
      // a sign-in stored before the way was kept in plain: filled the first time its token is used
      await this.#table().update(row.id, { via: signInVia(credentials.via), scopes: [...credentials.scopes] });
    }
    await this.#noticeOldAccess(row, credentials);
    return {
      token: credentials.accessToken, provider: credentials.provider, ...(row.account === undefined ? {} : { account: row.account.label }),
      ...(credentials.baseUrl === undefined ? {} : { baseUrl: credentials.baseUrl }), ...(credentials.expiresAt === undefined ? {} : { expiresAt: credentials.expiresAt }),
      via: signInVia(credentials.via), scopes: [...credentials.scopes],
    };
  }

  /**
   * A sign-in made through fnloom.com before it stopped giving a restricted scope (Google Drive's drive.readonly, before
   * 2026-12-10) keeps it, and keeps working, until it is made again. Its account line says so, once.
   */
  async #noticeOldAccess(row: UserConnection, credentials: ProviderCredentials): Promise<void> {
    if (credentials.via !== 'fnloom' || row.account === undefined) return;
    const kept = restrictedScopes(credentials.provider, credentials.scopes);
    if (kept.length === 0) return;
    const detail = oldAccessNotice(credentials.provider, kept);
    if (row.account.detail === detail) return;
    await this.#table().update(row.id, { account: { ...row.account, detail }, updatedAt: this.#deps.clock() });
    this.#changed();
  }

  /** A source kind's sign-in, from the system that offers it. */
  async #sourceConnect(system: SystemName, kind: SourceKind): Promise<ProviderConnect> {
    const connect = (await this.#deps.catalog.manifest(system))?.sources?.[kind]?.connect;
    if (connect === undefined) { throw reject(404, 'NOT_FOUND', `${system} offers no ${kind} sources that sign in`); }
    return connect;
  }

  #signIns(): ProviderSignIns {
    if (this.#deps.signIns === undefined) { throw reject(503, 'NO_SIGN_INS', 'This hub signs in to no providers.'); }
    return this.#deps.signIns;
  }

  /** Begin a provider sign-in the hub makes itself: the pending row, the one-time secrets in memory, and where to send the person. */
  async #startProvider(row: UserConnection, connect: Pick<ProviderConnect, 'scopes' | 'fnloomScopes'>, options: SignInOptions): Promise<ConnectStart> {
    const provider = row.provider;
    if (provider === undefined) { throw reject(500, 'NO_PROVIDER', 'a provider sign-in without a provider'); }
    const returnTo = options.returnTo;
    if (returnTo !== undefined && !/^\/(?!\/)[^\s\\]*$/.test(returnTo)) { throw reject(422, 'BAD_RETURN', 'returnTo is a path in the app, like /context'); }
    const signIns = this.#signIns();
    let via: Exclude<ConnectVia, 'token'>;
    try {
      via = options.via ?? await signIns.defaultWay(provider, connect.scopes, connect.fnloomScopes ?? connect.scopes);
    } catch (error) {
      if (error instanceof SignInProblem) { throw reject(503, 'NO_SIGN_IN', error.message); }
      throw error;
    }
    const now = this.#deps.clock();
    const window = this.#deps.settings.FNLOOM_CONNECT_WINDOW;
    const browser = randomSecret();
    // fnloom.com takes only https or this computer: a browser on plain http on the network comes back over https
    let redirect = this.#redirect;
    let back: string | undefined;
    if (via === 'fnloom') {
      const base = fnloomReturnBase(this.#deps.hubUrl, options.origin, this.#deps.httpsLinks?.() ?? []);
      if (base === undefined) { throw reject(409, 'NO_SECURE_RETURN', NO_SECURE_RETURN); }
      redirect = new URL(CONNECT_CALLBACK_PATH, base).toString();
      // the app page afterwards is on the address the person started from (its sign-in is kept per address)
      const from = knownOrigin(options.origin, this.#deps.hubUrl, this.#deps.httpsLinks?.() ?? []);
      if (from !== undefined && from !== base) { back = from; }
    }
    const state = this.#states.sign({ c: row.id, b: sha256Url(browser), ...(returnTo === undefined ? {} : { r: returnTo }), ...(back === undefined ? {} : { o: back }) }, now + window);
    const renew = await this.#renewing(row, options.renew);
    let started: { url: string; pending: PendingSignIn };
    try {
      started = await signIns.begin(provider, via, connectScopes(connect, via), redirect, state, renew);
    } catch (error) {
      if (error instanceof SignInProblem) { throw reject(503, 'NO_SIGN_IN', error.message); }
      throw error;
    }
    await this.#begin(row);
    this.#pending.set(row.id, started.pending);
    const timer = setTimeout(() => { this.#pending.delete(row.id); }, window);
    timer.unref();
    // Secure only when the page that sets it is https: a browser drops a Secure cookie set over plain http
    const binding: ConnectBinding = { cookie: bindingCookie(row.id), value: browser, maxAge: Math.ceil(window / 1000), secure: (knownOrigin(options.origin, this.#deps.hubUrl, this.#deps.httpsLinks?.() ?? []) ?? redirect).startsWith('https:') };
    return { url: started.url, binding };
  }

  /**
   * The account a sign-in renews: one of the asker's own connections to the same system and provider (any other is
   * refused, so nobody learns another person's account name), with its label as the hint when it is an email address.
   */
  async #renewing(row: UserConnection, id: ConnectionId | undefined): Promise<RenewSignIn | undefined> {
    if (id === undefined) return undefined;
    const known = await this.#table().get(id);
    if (known === undefined || known.owner !== row.owner || known.system !== row.system || known.provider !== row.provider) {
      throw reject(404, 'NOT_FOUND', 'No such account of yours to sign in to again.');
    }
    const label = known.account?.label;
    return { hint: label !== undefined && /^[^\s@]+@[^\s@]+$/.test(label) ? label : undefined };
  }

  /** Finish a provider sign-in the hub made: the tokens (claimed from fnloom Connect, or traded for the code), the account's name. */
  async #completeProvider(row: UserConnection, params: Readonly<Record<string, string>>): Promise<string | undefined> {
    const pending = this.#pending.get(row.id);
    this.#pending.delete(row.id);
    let result: ConnectResult;
    if (pending === undefined) {
      result = { problem: 'This sign-in started before the hub restarted. Connect again.' };
    } else {
      try {
        result = await this.#providerResult(row, await this.#signIns().finish(pending, params, this.#redirect));
      } catch (error) {
        if (!(error instanceof SignInProblem)) this.#deps.log.warn('connection.sign-in-failed', { connection: row.id, provider: pending.provider, error: error instanceof Error ? error.name : 'unknown' });
        result = { problem: error instanceof SignInProblem ? error.message : 'The sign-in couldn\'t be finished; connect again.' };
      }
    }
    return (await this.#finish(row, result)).problem;
  }

  /** A provider sign-in's tokens as a connection: the account's name (and a provider-flow system's choices), the credentials. */
  async #providerResult(row: UserConnection, credentials: ProviderCredentials): Promise<ConnectResult> {
    const account = await this.#signIns().account(credentials.provider, credentials.accessToken, credentials.baseUrl).catch(() => undefined);
    const label = account ?? PROVIDER_LABELS[credentials.provider];
    const detail = credentials.via === 'fnloom' ? 'Signed in through fnloom.com' : 'Signed in through this hub';
    // a system that signs in this way names the account's choices (its calendars) from the fresh token
    const told = await this.#systemAccount(row, { token: credentials.accessToken, provider: credentials.provider, account: label, via: signInVia(credentials.via), scopes: [...credentials.scopes], ...(credentials.baseUrl === undefined ? {} : { baseUrl: credentials.baseUrl }) });
    return {
      account: { label, detail, ...(told?.choices === undefined ? {} : { choices: told.choices }) },
      credentials: Json.parse(credentials), ...(credentials.expiresAt === undefined ? {} : { expiresAt: credentials.expiresAt }),
    };
  }

  async connectCode(asker: ActorId, target: CodeTarget, options: Pick<SignInOptions, 'renew' | 'origin'> = {}): Promise<CodeSignIn> {
    const now = this.#deps.clock();
    const base = { id: mintId('connection', this.#deps.random), system: target.system, owner: asker, status: 'pending' as const, settings: {}, fns: {}, createdAt: now, updatedAt: now };
    let row: UserConnection;
    let connect: Pick<ProviderConnect, 'scopes' | 'fnloomScopes'>;
    if (target.kind !== undefined) {
      // a source's sign-in: a new account, or one of the person's accounts again with the kind's access too
      ({ row, connect } = await this.#sourceSignIn(asker, target.system, target.kind, options.renew));
    } else {
      const how = await this.#how(asker, target.system, await this.#decl(target.system), target.instance, target.key);
      if (how.flow.flow !== 'provider') { throw reject(422, 'NO_CODE', `${target.system} doesn't sign in through Google, Microsoft or another provider, so there's no code to sign in with.`); }
      row = {
        ...base, provider: how.flow.provider, ...(how.instance === undefined ? {} : { instance: how.instance }), ...(how.key === undefined ? {} : { key: how.key }),
        share: how.share ? { visibility: 'public', with: [] } : { visibility: 'private', with: [] },
      };
      connect = how.flow;
    }
    const provider = row.provider;
    if (provider === undefined) { throw reject(500, 'NO_PROVIDER', 'a provider sign-in without a provider'); }
    const signIns = this.#signIns();
    // a code goes through fnloom.com only: a hub with its own app for the provider signs in with that instead
    const ways = await signIns.ways(provider, connect.scopes, connect.fnloomScopes ?? connect.scopes);
    if (!ways.fnloom) {
      const label = PROVIDER_LABELS[provider];
      throw reject(409, 'NO_CODE', ways.hub
        ? `This hub signs in to ${label} with its own app, and signing in with a code works only through fnloom.com. Use “Sign in” instead.`
        : `Signing in with a code goes through fnloom.com, which can't sign in to ${label} here: ${ways.why ?? 'it is off.'}`);
    }
    const renew = await this.#renewing(row, options.renew);
    const links = this.#deps.httpsLinks?.() ?? [];
    const hub = { name: (await this.#deps.hubName?.().catch(() => undefined)) ?? 'fnloom', address: knownOrigin(options.origin, this.#deps.hubUrl, links) ?? this.#deps.hubUrl };
    let started: Awaited<ReturnType<ProviderSignIns['beginCode']>>;
    try {
      started = await signIns.beginCode(provider, connectScopes(connect, 'fnloom'), hub, renew);
    } catch (error) {
      if (error instanceof SignInProblem) { throw reject(503, 'NO_SIGN_IN', error.message); }
      throw error;
    }
    await this.#begin(row);
    const { grant } = started;
    const run: CodeRun = { row, pending: started.pending, deviceCode: grant.deviceCode, expiresAt: now + grant.expiresIn * 1000, interval: grant.interval, status: 'waiting' };
    this.#codes.set(row.id, run);
    this.#nextPoll(run);
    this.#deps.log.info('connection.code-started', { connection: row.id, system: row.system, provider });
    return { id: row.id, userCode: grant.userCode, verificationUri: grant.verificationUri, verificationUriComplete: grant.verificationUriComplete, expiresAt: run.expiresAt };
  }

  async codeStatus(asker: ActorId, id: ConnectionId): Promise<CodeSignInStatus> {
    const run = this.#codes.get(id);
    if (run !== undefined) {
      if (run.row.owner !== asker) { throw reject(404, 'NOT_FOUND', 'No such sign-in of yours.'); }
      return {
        status: run.status === 'finishing' ? 'waiting' : run.status, expiresAt: run.expiresAt,
        ...(run.connection === undefined ? {} : { connection: run.connection }), ...(run.problem === undefined ? {} : { problem: run.problem }),
      };
    }
    // not in memory: the hub restarted, or it ended long ago
    const row = await this.#table().get(id);
    if (row?.owner !== asker) { throw reject(404, 'NOT_FOUND', 'No such sign-in of yours.'); }
    if (row.status === 'connected') return { status: 'connected', connection: connectionView(row) };
    return { status: 'failed', problem: row.status === 'pending' ? 'This sign-in started before the hub restarted. Get a new code.' : row.problem ?? 'The sign-in didn’t finish. Get a new code.' };
  }

  async cancelCode(asker: ActorId, id: ConnectionId): Promise<boolean> {
    const run = this.#codes.get(id);
    if (run?.row.owner !== asker) { throw reject(404, 'NOT_FOUND', 'No such sign-in of yours.'); }
    if (run.status !== 'waiting') return false;
    run.status = 'cancelled';
    clearTimeout(run.timer);
    const row = await this.#table().get(id);
    if (row?.status === 'pending') { await this.#table().remove(id); this.#changed(); }
    this.#forgetCode(run);
    this.#deps.log.info('connection.code-cancelled', { connection: id, system: run.row.system });
    return true;
  }

  /** Poll again after the interval. */
  #nextPoll(run: CodeRun): void {
    run.timer = setTimeout(() => { void this.#pollCode(run); }, run.interval * 1000);
    run.timer.unref();
  }

  /** Forget an ended code sign-in after the connect window (its page has read how it ended by then). */
  #forgetCode(run: CodeRun): void {
    const timer = setTimeout(() => { if (this.#codes.get(run.row.id) === run) this.#codes.delete(run.row.id); }, this.#deps.settings.FNLOOM_CONNECT_WINDOW);
    timer.unref();
  }

  /** Ask fnloom.com once how a code sign-in stands, and act on it. */
  async #pollCode(run: CodeRun): Promise<void> {
    if (run.status !== 'waiting') return;
    if (this.#deps.clock() >= run.expiresAt) { await this.#endCode(run, 'expired', 'The code expired before anyone signed in with it. Get a new code.'); return; }
    let answer: Awaited<ReturnType<ProviderSignIns['pollCode']>>;
    try {
      answer = await this.#signIns().pollCode(run.pending, run.deviceCode);
    } catch (error) {
      if (!(error instanceof SignInProblem)) this.#deps.log.warn('connection.code-failed', { connection: run.row.id, error: error instanceof Error ? error.name : 'unknown' });
      await this.#endCode(run, 'failed', error instanceof SignInProblem ? error.message : 'The sign-in couldn’t be finished. Get a new code.');
      return;
    }
    // cancelled while fnloom.com answered (read again: the await may have changed it)
    if (!waiting(run)) return;
    if (answer.state === 'pending') { this.#nextPoll(run); return; }
    if (answer.state === 'slow_down') { run.interval = Math.max(run.interval, answer.interval); this.#nextPoll(run); return; }
    if (answer.state === 'expired') { await this.#endCode(run, 'expired', 'The code expired before anyone signed in with it. Get a new code.'); return; }
    run.status = 'finishing';
    const row = await this.#table().get(run.row.id);
    if (row?.status !== 'pending') {
      // another sign-in to the same place replaced this one meanwhile
      run.status = 'failed';
      run.problem = 'Another sign-in replaced this one.';
      this.#forgetCode(run);
      return;
    }
    let finished: UserConnection;
    try {
      finished = await this.#finish(row, await this.#providerResult(row, answer.credentials));
    } catch (error) {
      this.#deps.log.warn('connection.code-failed', { connection: row.id, error: error instanceof Error ? error.name : 'unknown' });
      finished = await this.#finish(row, { problem: 'The sign-in couldn’t be saved. Get a new code.' }).catch(() => row);
    }
    run.status = finished.status === 'connected' ? 'connected' : 'failed';
    run.connection = connectionView(finished);
    if (finished.problem !== undefined) run.problem = finished.problem;
    this.#forgetCode(run);
  }

  /** A code sign-in ended without an account: its pending row fails with why. */
  async #endCode(run: CodeRun, status: 'failed' | 'expired', problem: string): Promise<void> {
    run.status = status;
    run.problem = problem;
    const row = await this.#table().get(run.row.id);
    if (row?.status === 'pending') await this.#finish(row, { problem }).catch(() => undefined);
    this.#forgetCode(run);
  }

  /**
   * The account as a provider-flow system names it (`connectAccount`): its settings' choices. Best effort: undefined
   * for a source sign-in, a system that isn't connected, or one that fails (the page then asks again).
   */
  async #systemAccount(row: UserConnection, token: ProviderToken): Promise<ConnectionAccount | undefined> {
    const decl = (await this.#deps.catalog.manifest(row.system))?.connect;
    if (decl?.how.flow !== 'provider' || this.#deps.link.connection(row.system, row.instance) === undefined) return undefined;
    try {
      return await this.#call(row.system, row.instance, (c, signal) => c.peer.call('connectAccount', { connection: row.id, owner: row.owner, token }, { signal }));
    } catch (error) {
      this.#deps.log.info('connection.account-unread', { connection: row.id, system: row.system, error: error instanceof Error ? error.message : String(error) });
      return undefined;
    }
  }

  /** Provider-flow connections whose page opened with no choices yet: asked once each (per hub start) to fill them. */
  readonly #choicesAsked = new Set<ConnectionId>();

  /** Fill the choices of the asker's provider sign-ins to `system` that have none (the system was away when they connected). */
  async #fillChoices(rows: readonly UserConnection[]): Promise<UserConnection[]> {
    return mapConcurrent(rows, async (row) => {
      if (row.provider === undefined || row.status !== 'connected' || row.account?.choices !== undefined || this.#choicesAsked.has(row.id)) return row;
      this.#choicesAsked.add(row.id);
      const token = await this.providerToken(row.id, row.owner).catch(() => undefined);
      const told = token === undefined ? undefined : await this.#systemAccount(row, token);
      if (told?.choices === undefined) return row;
      return this.#table().update(row.id, { account: { ...(row.account ?? { label: told.label }), choices: told.choices }, updatedAt: this.#deps.clock() });
    });
  }

  /** Finish a claimed sign-in: the provider's error, or the system's answer to its code. The problem, if any. */
  async #complete(row: UserConnection, params: Readonly<Record<string, string>>): Promise<string | undefined> {
    const refused = params['error'];
    if (refused !== undefined) {
      const problem = params['error_description'] ?? refused;
      await this.#finish(row, { problem });
      return problem;
    }
    let result: ConnectResult;
    try {
      result = await this.#call(row.system, row.instance, (c, signal) => c.peer.call('connectFinish', {
        connection: row.id, owner: row.owner, ...(row.instance === undefined ? {} : { instance: row.instance }), ...(row.key === undefined ? {} : { key: row.key }),
        redirect: this.#redirect, answer: { params: { ...params } },
      }, { signal }));
    } catch (error) {
      result = { problem: error instanceof Error ? error.message : String(error) };
    }
    return (await this.#finish(row, result)).problem;
  }

  async update(asker: ActorId, change: ConnectionChange): Promise<ConnectionView> {
    const row = await this.#own(asker, change.connection);
    const decl = await this.#decl(row.system);
    if (change.settings !== undefined) {
      const problems = await this.#deps.catalog.check(row.system, decl.settings, change.settings);
      if (problems.length > 0) { throw reject(422, 'INVALID_SETTINGS', problems.join('; ')); }
    }
    if (change.share?.visibility === 'shared') await this.#deps.people?.onlyOwn(change.share.with, { sharing: true });
    const unknown = await this.#unknownFns(row, decl, Object.keys(change.fns ?? {}));
    if (unknown.length > 0) { throw reject(422, 'UNKNOWN_FN', `${row.system} has no per-person fn ${unknown.join(', ')}`); }
    if (change.isDefault === true && row.status !== 'connected') { throw reject(409, 'NOT_CONNECTED', 'Only a connected account can be the default; connect it again first.'); }
    const group = change.name === undefined && change.isDefault === undefined ? [] : await this.#group(row);
    if (typeof change.name === 'string') {
      // a name tells the person's accounts apart, so two of them can't share one
      const name = change.name.trim().toLocaleLowerCase();
      const taken = group.find((other) => other.id !== row.id && (other.name?.trim().toLocaleLowerCase() === name || other.account?.label.trim().toLocaleLowerCase() === name));
      if (taken !== undefined) { throw reject(409, 'NAME_TAKEN', `Another of your accounts is already called "${change.name}".`); }
    }
    if (change.isDefault === true) {
      // one default per person per system (instance or key): the one before stops being it
      for (const other of group) { if (other.id !== row.id && other.isDefault === true) await this.#table().update(other.id, { isDefault: false, updatedAt: this.#deps.clock() }); }
    }
    const updated = await this.#table().update(row.id, {
      ...(change.settings === undefined ? {} : { settings: change.settings }),
      ...(change.fns === undefined ? {} : { fns: { ...row.fns, ...change.fns } }),
      ...(change.share === undefined ? {} : { share: { visibility: change.share.visibility, with: change.share.visibility === 'shared' ? [...new Set(change.share.with)] : [] } }),
      ...(change.name === undefined ? {} : { name: change.name === null ? undefined : change.name.trim() }),
      ...(change.isDefault === true ? { isDefault: true } : {}),
      updatedAt: this.#deps.clock(),
    });
    this.#changed();
    return connectionView(updated);
  }

  async connectionSources(asker: ActorId, connection: ConnectionId): Promise<ConnectionSource[]> {
    const row = await this.#own(asker, connection);
    const named = await allRows(this.#deps.store.table('contextSources'), { where: { owner: asker } });
    return named.filter((source) => source.connection === row.id).sort((a, b) => a.name.localeCompare(b.name)).map((source) => ({ id: source.id, name: source.name, kind: source.kind }));
  }

  async disconnect(asker: ActorId, connection: ConnectionId): Promise<boolean> {
    const row = await this.#own(asker, connection);
    // a provider sign-in the hub made is the hub's to forget; the system never had its tokens
    const credentials = row.provider === undefined ? await this.#credentials(row) : undefined;
    if (credentials !== undefined && this.#deps.link.connection(row.system, row.instance) !== undefined) {
      // the provider revokes what it can; the hub forgets the connection whether or not it could
      await this.#call(row.system, row.instance, (c, signal) => c.peer.call('disconnect', { id: row.id, owner: row.owner, credentials }, { signal }))
        .catch((error: unknown) => { this.#deps.log.warn('connection.revoke-failed', { connection: row.id, system: row.system, error: error instanceof Error ? error.message : String(error) }); });
    }
    if (row.credentials !== undefined) await this.#deps.secrets.remove(row.credentials);
    const removed = await this.#table().remove(row.id);
    // the person's other accounts stay; when this one was the default, the newest connected one left becomes it
    if (row.isDefault === true) {
      const next = nextDefault(await this.#group(row), row.id);
      if (next !== undefined) await this.#table().update(next.id, { isDefault: true, updatedAt: this.#deps.clock() });
    }
    this.#changed();
    return removed;
  }

  refreshed(system: SystemName, update: ConnectionUpdate, instance?: InstanceName): Promise<void> {
    // one at a time per connection: each reads the secret the one before stored, so every replaced secret is removed
    const before = this.#refreshing.get(update.connection) ?? Promise.resolve();
    const next = before.catch(() => undefined).then(() => this.#refresh(system, update, instance));
    const tail = next.catch(() => undefined);
    this.#refreshing.set(update.connection, tail);
    void tail.then(() => { if (this.#refreshing.get(update.connection) === tail) this.#refreshing.delete(update.connection); });
    return next;
  }

  async #refresh(system: SystemName, update: ConnectionUpdate, instance: InstanceName | undefined): Promise<void> {
    const row = await this.#table().get(update.connection);
    // an instance-scoped connection is refreshed only by its own instance
    if (row?.system !== system || (row.instance !== undefined && row.instance !== instance)) { throw reject(404, 'NOT_FOUND', `${system} has no connection ${update.connection}`); }
    if ('expired' in update.update) {
      await this.#table().update(row.id, { status: 'expired', problem: update.update.expired, updatedAt: this.#deps.clock() });
      this.#needsReconnect(row, update.update.expired);
    } else {
      const secret = await this.#store(row, update.update.credentials);
      await this.#table().update(row.id, {
        status: 'connected', credentials: secret, problem: undefined, updatedAt: this.#deps.clock(),
        ...(update.update.expiresAt === undefined ? {} : { expiresAt: update.update.expiresAt }),
      });
      if (row.credentials !== undefined) await this.#deps.secrets.remove(row.credentials);
    }
    this.#deps.log.info('connection.refreshed', { connection: row.id, system, expired: 'expired' in update.update });
    this.#changed();
  }

  /**
   * A system says a person's connection failed even after a refresh (`connectionProblem`): it needs connecting again.
   * Refused (404) unless the connection is the system's (and its instance's, for an instance-scoped one).
   */
  async problem(system: SystemName, problem: ConnectionProblem, instance?: InstanceName): Promise<void> {
    const row = await this.#table().get(problem.connection);
    if (row?.system !== system || (row.instance !== undefined && row.instance !== instance)) { throw reject(404, 'NOT_FOUND', `${system} has no connection ${problem.connection}`); }
    if (row.status !== 'connected') return;
    await this.#table().update(row.id, { status: 'expired', problem: problem.problem, updatedAt: this.#deps.clock() });
    this.#needsReconnect(row, problem.problem);
    this.#deps.log.info('connection.problem', { connection: row.id, system });
    this.#changed();
  }

  /** A connection that was working needs connecting again: `hub/connection.needs_reconnect`, once until it is. */
  #needsReconnect(row: UserConnection, problem: string): void {
    if (row.status !== 'connected') return;
    this.#deps.bus.publish('connection.problem', { connection: row.id, system: row.system, person: row.owner, account: row.name ?? row.account?.label ?? row.system, problem });
  }

  async gate(actor: ActorId, groups: ReadonlySet<ActorId>): Promise<ConnectionGate> {
    const decls = new Map<string, { system: SystemName; decl: ConnectDecl }>((await this.#decls()).map((entry) => [entry.system, entry]));
    const systems = [...decls.values()].map((entry) => entry.system);
    // the database keeps to connected rows of systems that connect; who may use each (its JSON sharing) is checked here.
    // The person's default accounts are read whatever their state: an expired default is not swapped for another account
    const { usable, defaults } = await flow()
      .step('usable', async () => (await allRows(this.#table(), { where: { status: 'connected', system: { in: systems } } }))
        .filter((row) => letsIn({ owner: row.owner, ...row.share }, actor, groups))
        .sort((a, b) => (a.owner === actor ? 0 : 1) - (b.owner === actor ? 0 : 1) || b.createdAt - a.createdAt))
      .step('defaults', () => allRows(this.#table(), { where: { owner: actor, isDefault: true, system: { in: systems } } }))
      .run();
    const connects = await this.#instanceConnects([...decls.values()].filter((entry) => entry.decl.scope === 'instance').map((entry) => entry.system));
    /** The connection a call acts as among the usable ones to a system's instance or key: the account it names, else the default. */
    const choose = (record: FnRef, args: Json | undefined, at: { instance?: InstanceName | undefined; key?: ConnectKey | undefined }): AccountChoice => {
      const group = { owner: actor, system: record.system, instance: at.instance, key: at.key };
      const rows = usable.filter((row) => row.system === record.system && row.instance === at.instance && row.key === at.key);
      return chooseAccount(rows, actor, namedAccount(record.decl?.connectAccount?.arg, args), defaults.find((row) => sameGroup(row, group)));
    };
    return {
      fn: (record: FnRef, args?: Json): FnConnection | undefined => {
        const entry = decls.get(record.system);
        const local = splitName(record.name).local;
        if (entry?.decl.scope === 'key') {
          // a fn acts as the person through its key: its own (an api fn's service), or the one its call names. The
          // key's record is not read here (the gate is built for every scope, and the keys are a system's records,
          // unbounded): without a connection to the key the fn acts as no one. A run start then reads the one key's
          // record (`unconnected`) and refuses a call to a key that signs in before any approval is asked
          const key = fnKey(record.decl?.connectKey, args);
          const chosen = key === undefined ? undefined : choose(record, args, { key });
          if (chosen?.found === undefined) {
            // no connection to the key acts as no one; one it names that the person hasn't is refused, naming theirs
            const gate = chosen === undefined ? undefined : missingGate(entry.decl, chosen);
            return gate?.state === 'no-account' ? gate : undefined;
          }
          const connection = chosen.found;
          const option = connection.fns[local] ?? entry.decl.fns[local] ?? entry.decl.defaults ?? ON_WITHOUT_ASKING;
          return option.on ? { state: 'ready', connection, option } : { state: 'off' };
        }
        if (entry?.decl.scope === 'instance') {
          // every fn that runs on an instance people connect to acts as the person
          const instance = record.decl?.routing?.to === 'instance' ? record.decl.routing.instance : undefined;
          if (instance === undefined || connects.get(instanceKey(record.system, instance))?.flow === undefined) return undefined;
          const chosen = choose(record, args, { instance });
          if (chosen.found === undefined) return missingGate(entry.decl, chosen);
          const connection = chosen.found;
          const option = connection.fns[local] ?? entry.decl.fns[local] ?? entry.decl.defaults ?? ON_WITHOUT_ASKING;
          return option.on ? { state: 'ready', connection, option } : { state: 'off' };
        }
        const declared = entry?.decl.fns[local];
        if (entry === undefined || declared === undefined) return undefined;
        const chosen = choose(record, args, {});
        if (chosen.found === undefined) return missingGate(entry.decl, chosen);
        const connection = chosen.found;
        const option = connection.fns[local] ?? declared;
        return option.on ? { state: 'ready', connection, option } : { state: 'off' };
      },
    };
  }

  async unconnected(record: FnRef, args?: Json): Promise<UnconnectedKey | undefined> {
    const key = fnKey(record.decl?.connectKey, args);
    if (key === undefined) return undefined;
    const system = SystemName.parse(record.system);
    const decl = (await this.#deps.catalog.manifest(system))?.connect;
    if (decl?.scope !== 'key') return undefined;
    // the one record by its name, in the database: a key with no way to connect (no auth) needs no connection
    const entry = await this.#keyEntry(decl, key);
    if (entry?.connect.flow === undefined) return undefined;
    return { system, key, label: entry.label, shared: entry.connect.share, link: new URL(`/connect/${system}`, this.#deps.hubUrl).toString() };
  }

  async forRun(connection: UserConnection, actor?: ActorId): Promise<RunConnection> {
    const accounts = await this.#runAccounts(connection, actor);
    if (connection.provider !== undefined) {
      // a sign-in the hub made: the system gets a fresh access token, never the refresh token
      try {
        const token = await this.providerToken(connection.id, connection.owner);
        return { id: connection.id, owner: connection.owner, credentials: Json.parse(token), settings: connection.settings, ...accounts };
      } catch (error) {
        if (error instanceof ConnectionNeeded || error instanceof SignInProblem) { throw reject(409, 'NOT_CONNECTED', error.message); }
        throw error;
      }
    }
    const credentials = await this.#credentials(connection);
    if (credentials === undefined) { throw reject(409, 'NOT_CONNECTED', `the ${connection.system} connection has no credentials; connect again`); }
    return { id: connection.id, owner: connection.owner, credentials, settings: connection.settings, ...accounts };
  }

  /**
   * The accounts a run acting as a connection names (`RunConnection.account`, `accounts`): the one it is, and the run's
   * person's own accounts to the same system, instance or key, the default first. A run acting as someone else's shared
   * connection (or for no one named) lists only that one: a person's other accounts are theirs to see.
   */
  async #runAccounts(connection: UserConnection, actor: ActorId | undefined): Promise<Pick<RunConnection, 'account' | 'accounts'>> {
    const account = runAccount(connection);
    if (actor === undefined || actor !== connection.owner) return { account, accounts: [account] };
    const group = (await this.#group(connection)).filter((row) => row.status !== 'pending').sort(accountOrder);
    return { account, accounts: group.map(runAccount) };
  }

  /** Every connection of a person's to the same system, instance and key as this one (this one included). */
  async #group(row: UserConnection): Promise<UserConnection[]> {
    return (await allRows(this.#table(), { where: { owner: row.owner, system: row.system } })).filter((other) => sameGroup(other, row));
  }

  /** Whether a connection is one of a person's accounts to a system's page (not a source's sign-in, which a source names itself). */
  async #isAccount(row: Pick<UserConnection, 'system' | 'provider'>): Promise<boolean> {
    const decl = (await this.#deps.catalog.manifest(row.system))?.connect;
    if (decl === undefined) return false;
    return row.provider === undefined || decl.scope === 'instance' || decl.scope === 'key' || (decl.how.flow === 'provider' && decl.how.provider === row.provider);
  }

  #table() {
    return this.#deps.store.table('connections');
  }

  /** Store a new pending row, dropping the person's earlier sign-ins to the same system that never came back. */
  async #begin(row: UserConnection): Promise<void> {
    for (const stale of await allRows(this.#table(), { where: { owner: row.owner, system: row.system, status: 'pending' } })) {
      if (stale.instance !== row.instance || stale.key !== row.key) continue;
      await this.#table().remove(stale.id);
    }
    await this.#table().insert(row);
  }

  #changed(): void {
    this.#deps.bus.publish('capabilities.changed', {});
  }

  /** Every system with a `connect` declaration, and whether it can take connections now. */
  async #decls(): Promise<Array<{ system: SystemName; decl: ConnectDecl; ready: boolean }>> {
    const records = (await allRows(this.#deps.store.table('systems'))).filter((record) => record.status !== 'removed');
    const manifests = await mapConcurrent(records, (record) => this.#deps.catalog.manifest(record.name));
    const out = records.flatMap((record, index) => {
      const decl = manifests[index]?.connect;
      return decl === undefined ? [] : [{ system: record.name, decl, ready: record.status === 'connected' }];
    });
    return out.sort((a, b) => a.decl.title.localeCompare(b.decl.title));
  }

  async #decl(system: SystemName): Promise<ConnectDecl> {
    const decl = (await this.#deps.catalog.manifest(system))?.connect;
    if (decl === undefined) { throw reject(404, 'NOT_FOUND', `${system} has no per-person connections`); }
    return decl;
  }

  /**
   * How a connection to a system is made: its declared flow, or for an instance-scoped system the named instance's own
   * (`InstanceConnect`). Refused when the instance is missing, needs no connection, or is shared and the asker is no admin.
   */
  async #how(asker: ActorId, system: SystemName, decl: ConnectDecl, instance: InstanceName | undefined, key: ConnectKey | undefined): Promise<ConnectHow> {
    if (key !== undefined && decl.scope !== 'key') { throw reject(422, 'NOT_PER_KEY', `${system} does not connect per key`); }
    if (decl.scope === 'key') {
      if (instance !== undefined) { throw reject(422, 'NOT_PER_INSTANCE', `${system} connects per key, not per instance`); }
      if (key === undefined) { throw reject(422, 'KEY_NEEDED', `say which ${system} key to connect to`); }
      const entry = await this.#keyEntry(decl, key);
      // a key only one person sees (a service their agent added, until an admin shares it) is not there for anyone else
      if (entry === undefined || (entry.privateTo !== undefined && entry.privateTo !== asker)) { throw reject(404, 'NOT_FOUND', `${system} has no ${key} to connect to`); }
      return { ...await this.#flowOf(asker, `${system}/${key}`, entry.connect), key };
    }
    if (decl.scope !== 'instance') {
      if (instance !== undefined) { throw reject(422, 'NOT_PER_INSTANCE', `${system} connects once for the whole system, not per instance`); }
      return { flow: decl.how, share: false };
    }
    if (instance === undefined) { throw reject(422, 'INSTANCE_NEEDED', `say which ${system} instance to connect to`); }
    const record = await this.#deps.store.table('instances').get({ system, instance });
    if (record === undefined || record.status === 'removed') { throw reject(404, 'NOT_FOUND', `${system} has no instance ${instance}`); }
    return { ...await this.#flowOf(asker, `${system}/${instance}`, record.connect), instance };
  }

  /** The flow an instance or key connects by; refused when it needs none, or is shared and the asker is no admin. */
  async #flowOf(asker: ActorId, what: string, connect: InstanceConnect | undefined): Promise<{ flow: ConnectFlow; share: boolean }> {
    const flow = connect?.flow;
    if (flow === undefined) { throw reject(422, 'NO_CONNECTION_NEEDED', `${what} needs no connection`); }
    const share = connect?.share === true;
    const actor = share ? await this.#deps.store.table('actors').get(asker) : undefined;
    if (share && (actor?.kind !== 'user' || actor.role !== 'admin')) {
      throw reject(403, 'ADMIN_CONNECTS', `an admin connects ${what} once, for everyone`);
    }
    return { flow, share };
  }

  /**
   * A key-scoped system's keys the asker connects to (`ConnectDecl.keys`): its key type's records everyone sees and the
   * asker's own (`privateTo`), each filter in the database, read a page at a time, each with how people connect
   * (`keyConnectOf` over its auth). A record that isn't a `ConnectKeyRecord` is left out.
   */
  async #keyEntries(decl: ConnectDecl, asker: ActorId): Promise<KeyEntry[]> {
    const type = decl.keys?.type;
    if (type === undefined) return [];
    const out: KeyEntry[] = [];
    const audiences: Filter[][] = [[{ field: 'privateTo', op: 'empty' }], [{ field: 'privateTo', op: 'is', value: asker }]];
    for (const filters of audiences) {
      for (let offset = 0; ; offset += KEY_PAGE) {
        const page = await this.#keyRecords(type, filters, offset, KEY_PAGE);
        out.push(...page.items.flatMap((value) => { const entry = keyEntryOf(value); return entry === undefined ? [] : [keyView(entry)]; }));
        if (page.items.length === 0 || (!page.more && offset + page.items.length >= page.total)) break;
      }
    }
    return out;
  }

  /** One key of a key-scoped system, found by its name in the database, with who it is private to. */
  async #keyEntry(decl: ConnectDecl, key: ConnectKey): Promise<(KeyEntry & { readonly privateTo?: ActorId | undefined }) | undefined> {
    const type = decl.keys?.type;
    if (type === undefined) return undefined;
    const page = await this.#keyRecords(type, [{ field: 'name', op: 'is', value: key }], 0, 1);
    const value = page.items[0];
    return value === undefined ? undefined : keyEntryOf(value);
  }

  /** A page of a key type's record values, by name. */
  async #keyRecords(type: QualifiedName, filters: readonly Filter[], offset: number, limit: number): Promise<{ items: Json[]; total: number; more: boolean }> {
    const found = await this.#deps.store.recordQueries.find({ type, filters, sort: [{ field: 'name', dir: 'asc' }], offset, limit });
    // the total is counted to the end of this page: capped, more follow
    return { items: found.items.map((record) => record.value), total: found.total, more: found.capped === true };
  }

  /** The instances of an instance-scoped system people connect to (those that said how), for its page. */
  /** The instance rows of these systems, in one query. */
  async #instanceRows(systems: readonly SystemName[]): Promise<InstanceRecord[]> {
    return systems.length === 0 ? [] : allRows(this.#deps.store.table('instances'), { where: { system: { in: [...systems] } } });
  }

  /** How people connect to each instance of these systems (`system/instance` to its `InstanceConnect`). */
  async #instanceConnects(systems: readonly SystemName[]): Promise<Map<string, InstanceConnect>> {
    const out = new Map<string, InstanceConnect>();
    for (const row of await this.#instanceRows(systems)) {
      if (row.status !== 'removed' && row.connect !== undefined) out.set(instanceKey(row.system, row.instance), row.connect);
    }
    return out;
  }

  /** The fn names a connection's switches may not name: not per-person fns of its system (per instance: not its instance's fns). */
  async #unknownFns(row: UserConnection, decl: ConnectDecl, names: readonly string[]): Promise<string[]> {
    if (decl.scope === 'key') {
      // any fn of a key-scoped system may act through a key (its own, or the one its call names)
      const unknown: string[] = [];
      for (const name of names) { if (await this.#deps.catalog.fn(qualify(row.system, name)) === undefined) unknown.push(name); }
      return unknown;
    }
    if (decl.scope !== 'instance') return names.filter((fn) => !(fn in decl.fns));
    const unknown: string[] = [];
    for (const name of names) {
      const record = await this.#deps.catalog.fn(qualify(row.system, name));
      if (record === undefined || fnOwner(record.decl) !== row.instance) unknown.push(name);
    }
    return unknown;
  }

  async #own(asker: ActorId, id: ConnectionId): Promise<UserConnection> {
    const row = await this.#table().get(id);
    if (row?.owner !== asker) { throw reject(404, 'NOT_FOUND', `you have no connection ${id}`); }
    return row;
  }

  async #call<T>(system: SystemName, instance: InstanceName | undefined, call: (connection: SystemConnection, signal: AbortSignal) => Promise<T>): Promise<T> {
    const connection = this.#deps.link.connection(system, instance);
    const which = instance === undefined ? `the ${system} system` : `${system}/${instance}`;
    if (connection === undefined) { throw reject(503, 'SYSTEM_OFFLINE', `${which} is not connected; try again when it is`); }
    return call(connection, AbortSignal.any([connection.signal, AbortSignal.timeout(this.#deps.settings.FNLOOM_CONNECT_TIMEOUT)]));
  }

  /** Record what the system answered: the account and credentials as a secret, or the problem. */
  async #finish(row: UserConnection, result: ConnectResult): Promise<UserConnection> {
    const now = this.#deps.clock();
    if ('problem' in result) {
      this.#deps.log.info('connection.failed', { connection: row.id, system: row.system });
      const failed = await this.#table().update(row.id, { status: 'failed', problem: result.problem, updatedAt: now });
      this.#changed();
      return failed;
    }
    // several accounts per person: signing in to an account the person already has (connecting it again, after it
    // expired) renews that one, keeping its settings, switches, sharing, name and the sources that name it; another
    // account is added beside the others, the default when the person has none yet
    const account = await this.#isAccount(row);
    // a source's sign-in made again to the same account (`connectSource`'s `renew`) renews that one, in place too
    const renewing = this.#renews.get(row.id);
    this.#renews.delete(row.id);
    const renewed = account || renewing === undefined ? undefined : await this.#table().get(renewing);
    const group = account
      ? (await this.#group(row)).filter((other) => other.id !== row.id && other.status !== 'pending')
      : renewed !== undefined && renewed.owner === row.owner && renewed.provider === row.provider && renewed.status !== 'pending' ? [renewed] : [];
    const key = accountKey({ account: result.account, provider: row.provider });
    const same = key === undefined ? undefined : group.find((other) => accountKey(other) === key);
    const target = same ?? row;
    const secret = await this.#store(target, result.credentials);
    // a self-hosted server's host, kept plain so the system's process may be let reach it (`CONNECTION_SERVERS`)
    const provider = ProviderCredentials.safeParse(result.credentials);
    const server = provider.success && provider.data.baseUrl !== undefined ? new URL(provider.data.baseUrl).hostname : undefined;
    const connected = await this.#table().update(target.id, {
      status: 'connected', account: result.account, credentials: secret, problem: undefined, updatedAt: now, server,
      ...(result.expiresAt === undefined ? {} : { expiresAt: result.expiresAt }),
      // how a provider sign-in was made and what it was granted, in plain for systems to choose by
      ...(provider.success ? { via: signInVia(provider.data.via), scopes: [...provider.data.scopes] } : {}),
      ...(same === undefined && account && !group.some((other) => other.isDefault === true) ? { isDefault: true } : {}),
    }).catch(async (error: unknown) => {
      // the row went (a new sign-in replaced it): its secret must not outlive it
      await this.#deps.secrets.remove(secret);
      throw error;
    });
    if (same !== undefined) {
      // the renewed account's old secret, and the sign-in's own row, go
      if (same.credentials !== undefined) await this.#deps.secrets.remove(same.credentials);
      await this.#table().remove(row.id);
      this.#deps.log.info('connection.renewed', { connection: same.id, system: row.system });
    } else {
      this.#deps.log.info('connection.connected', { connection: row.id, system: row.system });
    }
    this.#changed();
    return connected;
  }

  #store(row: UserConnection, credentials: Json): Promise<SecretId> {
    return this.#deps.secrets.store({ name: `connection:${row.id}`, owner: row.owner, value: JSON.stringify(credentials) });
  }

  async #credentials(row: UserConnection): Promise<Json | undefined> {
    if (row.credentials === undefined) return undefined;
    const text = await this.#deps.secrets.reveal(row.credentials);
    return text === undefined ? undefined : Json.parse(JSON.parse(text));
  }
}

/** A call found no connection to act as: it named an account the person has none of (with theirs), else none at all. */
function missingGate(decl: ConnectDecl, chosen: AccountChoice): FnConnection {
  return 'named' in chosen && chosen.named !== undefined && chosen.accounts.length > 0
    ? { state: 'no-account', page: decl.title, named: chosen.named, accounts: chosen.accounts }
    : { state: 'missing', page: decl.title };
}

/** A key record as its page shows it, with how people connect; undefined when the record isn't a `ConnectKeyRecord`. */
function keyEntryOf(value: Json): (KeyEntry & { readonly privateTo?: ActorId | undefined }) | undefined {
  const read = ConnectKeyRecord.safeParse(value);
  if (!read.success) return undefined;
  const { name, label, auth, baseUrl, privateTo } = read.data;
  return {
    key: name, label, connect: InstanceConnect.parse(keyConnectOf(label, auth)),
    ...(baseUrl === undefined ? {} : { host: new URL(baseUrl).host }), ...(privateTo === undefined ? {} : { privateTo }),
  };
}

/** A key as the page shows it (who it is private to stays on the hub). */
function keyView(entry: KeyEntry & { readonly privateTo?: ActorId | undefined }): KeyEntry {
  return { key: entry.key, label: entry.label, connect: entry.connect, ...(entry.host === undefined ? {} : { host: entry.host }) };
}

/** A connect state's signed payload. */
const StatePayload = z.object({ c: ConnectionId, b: z.string(), r: z.string().optional(), o: z.string().optional() });

/** The binding cookie's name for a sign-in. */
function bindingCookie(connection: ConnectionId): string {
  return `harness_connect_${connection}`;
}
