/**
 * Signing people in to well-known providers (`connect-providers.ts` in core) from the hub itself: through fnloom
 * Connect (the relay at fnloom.com, `FNLOOM_CONNECT_SERVICE`) or the hub's own OAuth client for the provider
 * (`FNLOOM_OAUTH_<PROVIDER>_CLIENT_ID` and `_SECRET`), the account's name once signed in, and refreshing tokens.
 *
 * fnloom Connect: the hub makes a one-time X25519 key pair (`seal.ts`) and sends the browser to the relay's start with
 * the public half, its signed state and its own callback. The relay trades the code with its client secret, seals the
 * tokens to the hub's key, keeps only the sealed text for minutes under a one-time handle, and sends the browser back
 * with the handle. The hub claims the handle over its own connection to the relay and opens it. A refresh goes through
 * the relay too (the provider wants the client secret). The relay keeps nothing after the claim.
 *
 * Sign in with a code (fnloom Connect only): for a browser the relay can't send back to the hub (a phone on plain http
 * or a Tailscale address). The hub asks the relay for a user code (`beginCode`), the person enters it on fnloom.com
 * and signs in there, and the hub polls (`pollCode`) until the sealed answer is ready. Nothing redirects to the hub.
 *
 * The hub's own client: the usual code flow with PKCE, redirecting to `<hub>/connect/callback`.
 */
import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { ADDRESSED_PROVIDERS, CONNECT_PROVIDERS, ConnectionNeeded, PROVIDER_LABELS, providerAuthorization, restrictedScopes, type ConnectProvider, type ConnectVia, type ProviderCredentials, type SignInAppCheck } from '@fnloom/core';
import { checkSignInApp } from './app-check.ts';
import { open, sealKeys, type SealKeys } from './seal.ts';

/** Where a provider's OAuth and account endpoints are. */
export interface ProviderEndpoints {
  readonly auth: string;
  readonly token: string;
  /** Who signed in: a GET (POST for Dropbox) with the access token. */
  readonly account: string;
  /** Extra authorize parameters (offline access, the account chooser) for adding an account. */
  readonly extra: Readonly<Record<string, string>>;
  /** Renewing an account the person already has: parameters that replace `extra`'s (no account chooser). */
  readonly renew?: Readonly<Record<string, string>>;
  /** The authorize parameter that names the account to sign in as (its email), when the provider takes one. */
  readonly hint?: string;
  /** Scopes always asked for, so the account can be named and the token refreshed. */
  readonly always: readonly string[];
}

/** The providers' own addresses (the hub's own client; a self-managed GitLab replaces `https://gitlab.com`). */
export function providerEndpoints(provider: ConnectProvider, base?: string, tenant = 'common'): ProviderEndpoints {
  switch (provider) {
    case 'google': return {
      auth: 'https://accounts.google.com/o/oauth2/v2/auth', token: 'https://oauth2.googleapis.com/token', account: 'https://openidconnect.googleapis.com/v1/userinfo',
      // adding an account always shows Google's account chooser (the browser may be signed in to another); renewing one
      // names it instead
      extra: { access_type: 'offline', prompt: 'select_account consent', include_granted_scopes: 'true' }, renew: { prompt: 'consent' }, hint: 'login_hint',
      always: ['openid', 'email'],
    };
    case 'microsoft': return {
      auth: `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/authorize`, token: `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/token`, account: 'https://graph.microsoft.com/v1.0/me',
      extra: { prompt: 'select_account' }, hint: 'login_hint', always: ['openid', 'email', 'offline_access', 'User.Read'],
    };
    case 'dropbox': return {
      auth: 'https://www.dropbox.com/oauth2/authorize', token: 'https://api.dropboxapi.com/oauth2/token', account: 'https://api.dropboxapi.com/2/users/get_current_account',
      extra: { token_access_type: 'offline' }, always: ['account_info.read'],
    };
    case 'github': {
      const web = (base ?? 'https://github.com').replace(/\/+$/, '');
      const api = base === undefined ? 'https://api.github.com' : `${web}/api/v3`;
      return { auth: `${web}/login/oauth/authorize`, token: `${web}/login/oauth/access_token`, account: `${api}/user`, extra: {}, always: ['read:user'] };
    }
    case 'gitlab': {
      const web = (base ?? 'https://gitlab.com').replace(/\/+$/, '');
      return { auth: `${web}/oauth/authorize`, token: `${web}/oauth/token`, account: `${web}/api/v4/user`, extra: {}, always: ['read_user'] };
    }
    case 'zendesk': {
      // every Zendesk account is its own address (an own app and a pasted token always name it); `read` names the account
      const web = (base ?? 'https://www.zendesk.com').replace(/\/+$/, '');
      return { auth: `${web}/oauth/authorizations/new`, token: `${web}/oauth/tokens`, account: `${web}/api/v2/users/me.json`, extra: {}, always: ['read'] };
    }
  }
}

/** The extra authorize parameters for adding an account, or for renewing one (with its email as the provider's hint). */
export function authorizeExtra(endpoints: ProviderEndpoints, renew?: RenewSignIn): Record<string, string> {
  if (renew === undefined) return { ...endpoints.extra };
  const hint = renew.hint !== undefined && endpoints.hint !== undefined ? { [endpoints.hint]: renew.hint } : {};
  return { ...endpoints.extra, ...endpoints.renew, ...hint };
}

/** The hub's own OAuth client for a provider. */
export interface OwnClient {
  readonly clientId: string;
  readonly clientSecret: string;
  /** A self-managed GitLab or GitHub Enterprise Server address; absent: the provider's own. */
  readonly baseUrl?: string | undefined;
  /** Microsoft: who may sign in through the app (`common`, `organizations`, `consumers`, a tenant id); absent: common. */
  readonly tenant?: string | undefined;
}

/** How the hub signs people in. */
export interface ProviderSettings {
  /** fnloom Connect's address (`https://fnloom.com/api/connect`), or undefined when it is off. */
  readonly service: string | undefined;
  /** The hub's own clients, by provider. */
  readonly clients: Readonly<Partial<Record<ConnectProvider, OwnClient>>>;
}

/** Signing in to an account the person already has again (it expired): the account's name, to point the provider at it. */
export interface RenewSignIn {
  /** The account's email address (its label), when it is one. */
  readonly hint?: string | undefined;
}

/** A sign-in started and not yet back: kept in memory only (a restart means connecting again). */
export interface PendingSignIn {
  readonly provider: ConnectProvider;
  readonly via: Exclude<ConnectVia, 'token'>;
  readonly scopes: readonly string[];
  /** fnloom Connect: the one-time key pair the tokens are sealed to. */
  readonly keys?: SealKeys;
  /** The hub's own client: the PKCE verifier. */
  readonly verifier?: string;
  readonly baseUrl?: string | undefined;
}

/** fnloom Connect's answer to asking for a code (`POST <service>/device`). */
const DeviceAnswer = z.object({
  device_code: z.string().min(1).max(200),
  user_code: z.string().min(1).max(20),
  verification_uri: z.url(),
  verification_uri_complete: z.url(),
  expires_in: z.coerce.number().int().positive(),
  interval: z.coerce.number().int().positive().max(120).default(5),
});

/** A code sign-in fnloom Connect gave: what to show the person, and the device code the hub polls with (kept in memory only). */
export interface CodeGrant {
  readonly deviceCode: string;
  readonly userCode: string;
  readonly verificationUri: string;
  readonly verificationUriComplete: string;
  /** Seconds from now. */
  readonly expiresIn: number;
  /** Seconds between polls. */
  readonly interval: number;
}

/** What the hub tells fnloom.com about itself for the code page (the person checks it is their hub). */
export interface CodeHub {
  readonly name: string;
  readonly address?: string | undefined;
}

/** A poll's answer: still waiting, wait longer, expired, or the tokens. A refusal (denied, failed) throws `SignInProblem`. */
export type CodePoll = { readonly state: 'pending' } | { readonly state: 'slow_down'; readonly interval: number } | { readonly state: 'expired' } | { readonly state: 'done'; readonly credentials: ProviderCredentials };

/** A token endpoint's answer. */
const TokenAnswer = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  expires_in: z.coerce.number().optional(),
  scope: z.string().optional(),
});

/** What fnloom Connect seals for the hub. */
const SealedTokens = z.object({
  provider: z.string(),
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1).optional(),
  expiresIn: z.coerce.number().optional(),
  scope: z.string().optional(),
});

/** fnloom Connect's answer to a refresh. */
const RelayRefresh = z.object({
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1).optional(),
  expiresIn: z.coerce.number().optional(),
  scope: z.string().optional(),
});

/** fnloom Connect's list of providers it is set up for. */
/** fnloom Connect's discovery answer (`GET <service>/providers`): the providers set up there and the scopes each allows. */
const RelayListing = z.object({ providers: z.record(z.string(), z.object({ scopes: z.array(z.string()) })) });
export type RelayListing = z.infer<typeof RelayListing>['providers'];

/** How long fnloom Connect's list of providers is kept before it is asked again. */
export const LISTING_TTL = 60 * 60_000;

/** Whether a provider can be signed in to now, each way, and why fnloom.com can't when it can't. */
export interface SignInWays {
  readonly fnloom: boolean;
  readonly hub: boolean;
  readonly why?: string;
}

/** A failed sign-in step, in words a person can act on. */
export class SignInProblem extends Error {
  override readonly name = 'SignInProblem';
}

/** Sign-ins to providers: start, finish, refresh, the account's name, and which ways are open. */
export class ProviderSignIns {
  readonly #settings: ProviderSettings;
  readonly #fetch: typeof fetch;
  readonly #clock: () => number;
  readonly #timeout: number;
  readonly #ownApps: () => Promise<Readonly<Partial<Record<ConnectProvider, OwnClient>>>>;
  /** fnloom Connect's list, when it was last read (`providers` undefined: it has never answered). */
  #listing: { at: number; providers: RelayListing | undefined } | undefined;

  constructor(settings: ProviderSettings, options: { fetch?: typeof fetch; clock?: () => number; timeout?: number; ownApps?: () => Promise<Readonly<Partial<Record<ConnectProvider, OwnClient>>>> } = {}) {
    this.#settings = settings;
    this.#ownApps = options.ownApps ?? (() => Promise.resolve({}));
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
    this.#clock = options.clock ?? (() => Date.now());
    this.#timeout = options.timeout ?? 20_000;
  }

  /** "Check this app": whether the provider knows a client id and secret (`app-check.ts`); nothing is kept. */
  checkApp(provider: ConnectProvider, client: OwnClient, redirect: string): Promise<SignInAppCheck> {
    return checkSignInApp({ provider, client, redirect, fetch: this.#fetch, timeout: Math.min(this.#timeout, 15_000) });
  }

  /** The hub's own app for a provider: the one an admin entered, else the hub's settings'; undefined: none. */
  async ownApp(provider: ConnectProvider): Promise<(OwnClient & { readonly from: 'admin' | 'env' }) | undefined> {
    const entered = (await this.#ownApps())[provider];
    if (entered !== undefined) return { ...entered, from: 'admin' };
    const set = this.#settings.clients[provider];
    return set === undefined ? undefined : { ...set, from: 'env' };
  }

  /**
   * The ways a person can sign in to a provider on this hub now, for these scopes. A provider with its own app uses
   * only that (fnloom Connect is never asked); otherwise fnloom.com, when it lists the provider with every scope it
   * would be asked for (`fnloomScopes`: what a system asks for through fnloom.com instead, `ProviderConnect.fnloomScopes`).
   */
  async ways(provider: ConnectProvider, scopes: readonly string[] = [], fnloomScopes: readonly string[] = scopes): Promise<SignInWays> {
    if (await this.ownApp(provider) !== undefined) return { fnloom: false, hub: true };
    const why = await this.fnloomWhyNot(provider, fnloomScopes);
    return why === undefined ? { fnloom: true, hub: false } : { fnloom: false, hub: false, why };
  }

  /** Why fnloom.com can't sign in to a provider with these scopes now, or undefined when it can. */
  async fnloomWhyNot(provider: ConnectProvider, scopes: readonly string[]): Promise<string | undefined> {
    const label = PROVIDER_LABELS[provider];
    // never a restricted scope through fnloom.com (Gmail, full Drive), whatever its list says
    const restricted = restrictedScopes(provider, scopes);
    if (restricted.length > 0) return `fnloom.com never signs in to ${label} with ${restricted.join(', ')} (a restricted scope); it needs the hub's own ${label} app.`;
    // each company's Zendesk is its own address, with its own OAuth clients: fnloom.com has none there
    if (ADDRESSED_PROVIDERS.includes(provider)) return `${label} sign-in goes through your company's own ${label} app (an OAuth client made in ${label}'s Admin Center), or a pasted token.`;
    if (this.#settings.service === undefined) return 'fnloom Connect is turned off on this hub (FNLOOM_CONNECT_SERVICE=off).';
    const listing = await this.listing();
    if (listing === undefined) return 'fnloom.com can\'t be reached right now to check; try again later.';
    const listed = listing[provider];
    if (listed === undefined) return `fnloom.com doesn't sign in to ${label} yet.`;
    const allowed = new Set(listed.scopes);
    const missing = [...providerEndpoints(provider).always, ...scopes].filter((scope) => !allowed.has(scope));
    return missing.length === 0 ? undefined : `fnloom.com doesn't allow ${missing.join(', ')} for ${label} yet.`;
  }

  /** The way to use when the person didn't choose: the hub's own app when it has one, else fnloom Connect when it can. */
  async defaultWay(provider: ConnectProvider, scopes: readonly string[] = [], fnloomScopes: readonly string[] = scopes): Promise<Exclude<ConnectVia, 'token'>> {
    const ways = await this.ways(provider, scopes, fnloomScopes);
    if (ways.hub) return 'hub';
    if (ways.fnloom) return 'fnloom';
    throw new SignInProblem(`This hub can't sign in to ${PROVIDER_LABELS[provider]}: ${ways.why ?? ''} An admin can add the hub's own ${PROVIDER_LABELS[provider]} app in Settings › Sign-in apps.`.replace(/\s+/g, ' '));
  }

  /**
   * fnloom Connect's list of providers and the scopes each allows (`GET <service>/providers`), read at most once an
   * hour; when fnloom.com can't be reached the last answer is kept. Undefined: off, or it never answered.
   */
  async listing(): Promise<RelayListing | undefined> {
    const service = this.#settings.service;
    if (service === undefined) return undefined;
    const now = this.#clock();
    const kept = this.#listing;
    // a good answer is kept an hour; a failure is tried again after a minute
    if (kept !== undefined && now - kept.at < (kept.providers === undefined ? 60_000 : LISTING_TTL)) return kept.providers;
    try {
      const response = await this.#fetch(`${service.replace(/\/+$/, '')}/providers`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(5_000) });
      if (!response.ok) throw new Error(String(response.status));
      this.#listing = { at: now, providers: RelayListing.parse(await response.json()).providers };
    } catch {
      this.#listing = { at: now, providers: kept?.providers };
    }
    return this.#listing.providers;
  }

  /**
   * Where to send the person, and what to keep until they come back. `redirect` is the hub's `/connect/callback`.
   * `renew`: signing in to an account the person already has again (its email names it to the provider: the hub's
   * own app adds it as the provider's hint, fnloom Connect gets it as `login_hint` and passes it on, as for a code).
   */
  async begin(provider: ConnectProvider, via: Exclude<ConnectVia, 'token'>, scopes: readonly string[], redirect: string, state: string, renew?: RenewSignIn): Promise<{ url: string; pending: PendingSignIn }> {
    if (via === 'fnloom') {
      const service = this.#settings.service;
      if (service === undefined) throw new SignInProblem('fnloom Connect is turned off on this hub.');
      // an admin chose the hub's own app for this provider: fnloom.com is never asked
      if (await this.ownApp(provider) !== undefined) throw new SignInProblem(`This hub signs in to ${PROVIDER_LABELS[provider]} with its own app.`);
      const restricted = restrictedScopes(provider, scopes);
      if (restricted.length > 0) throw new SignInProblem(`fnloom.com never signs in to ${PROVIDER_LABELS[provider]} with ${restricted.join(', ')} (a restricted scope). An admin can add the hub's own ${PROVIDER_LABELS[provider]} app in Settings › Sign-in apps.`);
      const keys = sealKeys();
      const url = new URL(`${service.replace(/\/+$/, '')}/${provider}/start`);
      url.searchParams.set('return', redirect);
      url.searchParams.set('state', state);
      url.searchParams.set('key', keys.publicKey);
      url.searchParams.set('scopes', [...new Set([...providerEndpoints(provider).always, ...scopes])].join(' '));
      if (renew?.hint !== undefined) url.searchParams.set('login_hint', renew.hint);
      return { url: url.href, pending: { provider, via, scopes, keys } };
    }
    const client = await this.#client(provider);
    const endpoints = providerEndpoints(provider, client.baseUrl, client.tenant);
    const verifier = randomBytes(32).toString('base64url');
    const url = new URL(endpoints.auth);
    const params: Record<string, string> = {
      client_id: client.clientId, redirect_uri: redirect, response_type: 'code', state,
      scope: [...new Set([...endpoints.always, ...scopes])].join(' '),
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', ...authorizeExtra(endpoints, renew),
    };
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    return { url: url.href, pending: { provider, via, scopes, verifier, baseUrl: client.baseUrl } };
  }

  /** The person came back (the callback's query): the tokens, or a `SignInProblem`. */
  async finish(pending: PendingSignIn, params: Readonly<Record<string, string>>, redirect: string): Promise<ProviderCredentials> {
    const refused = params['error'];
    if (refused !== undefined) {
      throw new SignInProblem(refused === 'access_denied' ? `You didn't allow access at ${PROVIDER_LABELS[pending.provider]}.` : `${PROVIDER_LABELS[pending.provider]} said: ${params['error_description'] ?? refused}.`);
    }
    if (pending.via === 'fnloom') {
      const handle = params['handle'];
      if (handle === undefined || pending.keys === undefined) throw new SignInProblem('fnloom Connect sent nothing back; connect again.');
      const sealed = await this.#relayCall<{ sealed: string }>(`${pending.provider}/claim`, { handle, key: pending.keys.publicKey });
      return this.#opened(pending, sealed.sealed);
    }
    const code = params['code'];
    if (code === undefined || code === '' || pending.verifier === undefined) throw new SignInProblem(`${PROVIDER_LABELS[pending.provider]} sent no code back; connect again.`);
    const client = await this.#client(pending.provider);
    const answer = await this.#tokenCall(pending.provider, client, {
      grant_type: 'authorization_code', code, redirect_uri: redirect, code_verifier: pending.verifier, client_id: client.clientId, client_secret: client.clientSecret,
    });
    return this.#credentials(pending, 'hub', answer.access_token, answer.refresh_token, answer.expires_in, answer.scope);
  }

  /**
   * Ask fnloom Connect for a code sign-in: the code to show and what to keep until it is done. `renew`: signing in to
   * an account the person already has again (its email goes to fnloom.com as the provider's login hint).
   */
  async beginCode(provider: ConnectProvider, scopes: readonly string[], hub: CodeHub, renew?: RenewSignIn): Promise<{ grant: CodeGrant; pending: PendingSignIn }> {
    const service = this.#settings.service;
    if (service === undefined) throw new SignInProblem('fnloom Connect is turned off on this hub, so there is no code to sign in with.');
    if (await this.ownApp(provider) !== undefined) throw new SignInProblem(`This hub signs in to ${PROVIDER_LABELS[provider]} with its own app; signing in with a code works only through fnloom.com.`);
    const restricted = restrictedScopes(provider, scopes);
    if (restricted.length > 0) throw new SignInProblem(`fnloom.com never signs in to ${PROVIDER_LABELS[provider]} with ${restricted.join(', ')} (a restricted scope). An admin can add the hub's own ${PROVIDER_LABELS[provider]} app in Settings › Sign-in apps.`);
    const keys = sealKeys();
    const body = {
      provider, scopes: [...new Set([...providerEndpoints(provider).always, ...scopes])].join(' '), key: keys.publicKey,
      hub: { name: hub.name, ...(hub.address === undefined ? {} : { address: hub.address }) }, ...(renew?.hint === undefined ? {} : { login_hint: renew.hint }),
    };
    const answer = await this.#relayCall<unknown>('device', body);
    const read = DeviceAnswer.safeParse(answer);
    if (!read.success) throw new SignInProblem('fnloom Connect gave no code; try again.');
    const d = read.data;
    return {
      grant: { deviceCode: d.device_code, userCode: d.user_code, verificationUri: d.verification_uri, verificationUriComplete: d.verification_uri_complete, expiresIn: d.expires_in, interval: d.interval },
      pending: { provider, via: 'fnloom', scopes, keys },
    };
  }

  /** Ask fnloom Connect once whether a code sign-in is done. Throws `SignInProblem` when it was refused, expired or failed. */
  async pollCode(pending: PendingSignIn, deviceCode: string): Promise<CodePoll> {
    const service = this.#settings.service;
    if (service === undefined || pending.keys === undefined) throw new SignInProblem('fnloom Connect is turned off on this hub.');
    let response: Response;
    try {
      response = await this.#fetch(`${service.replace(/\/+$/, '')}/device/token`, {
        method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ device_code: deviceCode, key: pending.keys.publicKey }), signal: AbortSignal.timeout(this.#timeout),
      });
    } catch {
      // fnloom.com didn't answer this time: the next poll tries again
      return { state: 'pending' };
    }
    const answer = safeJson(await response.text());
    const field = (name: string): unknown => (typeof answer === 'object' && answer !== null ? Reflect.get(answer, name) : undefined);
    if (response.ok) {
      const sealed = field('sealed');
      if (typeof sealed !== 'string') throw new SignInProblem('fnloom Connect sent nothing back; connect again.');
      return { state: 'done', credentials: this.#opened(pending, sealed) };
    }
    const error = field('error');
    const label = PROVIDER_LABELS[pending.provider];
    switch (error) {
      case 'authorization_pending': return { state: 'pending' };
      case 'slow_down': {
        const interval = field('interval');
        return { state: 'slow_down', interval: typeof interval === 'number' && Number.isFinite(interval) && interval > 0 ? Math.min(interval, 120) : 10 };
      }
      case 'access_denied': throw new SignInProblem(`The sign-in was cancelled, at fnloom.com or at ${label}.`);
      case 'expired_token': return { state: 'expired' };
      case 'exchange_failed': throw new SignInProblem(`${label} didn't finish the sign-in. Get a new code and try again.`);
      default:
        // fnloom.com is busy or restarting (429, 5xx): keep waiting; anything else ends it
        if (response.status === 429 || response.status >= 500) return { state: 'pending' };
        throw new SignInProblem(`fnloom Connect refused (${String(response.status)}); get a new code.`);
    }
  }

  /** Fresh tokens for stored ones (through the way they were made). Throws `ConnectionNeeded` when the provider refuses. */
  async refresh(credentials: ProviderCredentials): Promise<ProviderCredentials> {
    const refreshToken = credentials.refreshToken;
    if (credentials.via === 'token' || refreshToken === undefined) throw new ConnectionNeeded(`The ${PROVIDER_LABELS[credentials.provider]} sign-in ran out; connect again.`);
    const now = this.#clock();
    if (credentials.via === 'fnloom') {
      // the admin switched to the hub's own app: what fnloom.com made can't be refreshed without asking it
      if (await this.ownApp(credentials.provider) !== undefined) throw new ConnectionNeeded(`This hub now signs in to ${PROVIDER_LABELS[credentials.provider]} with its own app; connect again.`);
      const answer = RelayRefresh.parse(await this.#relayCall(`${credentials.provider}/refresh`, { refreshToken }));
      return { ...credentials, accessToken: answer.accessToken, refreshToken: answer.refreshToken ?? refreshToken, ...expiry(now, answer.expiresIn), ...(answer.scope === undefined ? {} : { scopes: answer.scope.split(/[\s,]+/).filter(Boolean) }) };
    }
    const client = await this.#client(credentials.provider).catch(() => undefined);
    if (client === undefined) throw new ConnectionNeeded(`This hub no longer has its own ${PROVIDER_LABELS[credentials.provider]} app; connect again.`);
    const answer = await this.#tokenCall(credentials.provider, client, { grant_type: 'refresh_token', refresh_token: refreshToken, client_id: client.clientId, client_secret: client.clientSecret });
    return { ...credentials, accessToken: answer.access_token, refreshToken: answer.refresh_token ?? refreshToken, ...expiry(now, answer.expires_in), ...(answer.scope === undefined ? {} : { scopes: answer.scope.split(/[\s,]+/).filter(Boolean) }) };
  }

  /** The signed-in account's name (an email address, a user name), best effort: undefined when the provider won't say. */
  async account(provider: ConnectProvider, token: string, baseUrl?: string): Promise<string | undefined> {
    const endpoints = providerEndpoints(provider, baseUrl);
    try {
      const response = await this.#fetch(endpoints.account, {
        method: provider === 'dropbox' ? 'POST' : 'GET',
        headers: { authorization: providerAuthorization(provider, token), accept: 'application/json', 'user-agent': 'fnloom-hub' },
        signal: AbortSignal.timeout(this.#timeout),
      });
      if (response.status === 401) throw new ConnectionNeeded(`${PROVIDER_LABELS[provider]} refused the token.`);
      if (!response.ok) return undefined;
      const body: unknown = await response.json();
      return accountName(provider, body);
    } catch (error) {
      if (error instanceof ConnectionNeeded) throw error;
      return undefined;
    }
  }

  async #client(provider: ConnectProvider): Promise<OwnClient> {
    const client = await this.ownApp(provider);
    if (client === undefined) throw new SignInProblem(`This hub has no ${PROVIDER_LABELS[provider]} client of its own.`);
    return client;
  }

  /** fnloom Connect's sealed answer, opened with the sign-in's one-time key. */
  #opened(pending: PendingSignIn, sealed: string): ProviderCredentials {
    if (pending.keys === undefined) throw new SignInProblem('fnloom Connect sent nothing back; connect again.');
    let tokens: z.infer<typeof SealedTokens>;
    try {
      tokens = SealedTokens.parse(JSON.parse(open(sealed, pending.keys, pending.provider)));
    } catch {
      throw new SignInProblem('The answer from fnloom Connect couldn\'t be opened; connect again.');
    }
    if (tokens.provider !== pending.provider) throw new SignInProblem('fnloom Connect answered for another provider; connect again.');
    return this.#credentials(pending, 'fnloom', tokens.accessToken, tokens.refreshToken, tokens.expiresIn, tokens.scope);
  }

  #credentials(pending: PendingSignIn, via: Exclude<ConnectVia, 'token'>, accessToken: string, refreshToken: string | undefined, expiresIn: number | undefined, scope: string | undefined): ProviderCredentials {
    return {
      kind: 'provider', provider: pending.provider, via, accessToken, ...(refreshToken === undefined ? {} : { refreshToken }), ...expiry(this.#clock(), expiresIn),
      scopes: scope === undefined ? [...pending.scopes] : scope.split(/[\s,]+/).filter(Boolean), ...(pending.baseUrl === undefined ? {} : { baseUrl: pending.baseUrl }),
    };
  }

  async #tokenCall(provider: ConnectProvider, client: OwnClient, fields: Record<string, string>): Promise<z.infer<typeof TokenAnswer>> {
    let response: Response;
    try {
      response = await this.#fetch(providerEndpoints(provider, client.baseUrl, client.tenant).token, {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body: new URLSearchParams(fields).toString(), signal: AbortSignal.timeout(this.#timeout),
      });
    } catch {
      throw new SignInProblem(`Couldn't reach ${PROVIDER_LABELS[provider]}; try again.`);
    }
    const text = await response.text();
    if (response.status === 400 || response.status === 401) {
      if (fields['grant_type'] === 'refresh_token') throw new ConnectionNeeded(`${PROVIDER_LABELS[provider]} no longer accepts this sign-in; connect again.`);
      throw new SignInProblem(`${PROVIDER_LABELS[provider]} refused the sign-in (${String(response.status)}); connect again.`);
    }
    if (!response.ok) throw new SignInProblem(`${PROVIDER_LABELS[provider]} is busy (${String(response.status)}); try again.`);
    const parsed = TokenAnswer.safeParse(safeJson(text));
    // GitHub answers a refused code with 200 and an `error` field
    if (!parsed.success) {
      if (fields['grant_type'] === 'refresh_token') throw new ConnectionNeeded(`${PROVIDER_LABELS[provider]} no longer accepts this sign-in; connect again.`);
      throw new SignInProblem(`${PROVIDER_LABELS[provider]} refused the sign-in; connect again.`);
    }
    return parsed.data;
  }

  /** A POST to fnloom Connect: its JSON, `ConnectionNeeded` when a refresh is refused, a `SignInProblem` otherwise. */
  async #relayCall<T>(path: string, body: Record<string, unknown>): Promise<T> {
    const service = this.#settings.service;
    if (service === undefined) throw new SignInProblem('fnloom Connect is turned off on this hub.');
    let response: Response;
    try {
      response = await this.#fetch(`${service.replace(/\/+$/, '')}/${path}`, {
        method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(this.#timeout),
      });
    } catch {
      throw new SignInProblem('Couldn\'t reach fnloom Connect; try again.');
    }
    const answer = safeJson(await response.text());
    const error: unknown = typeof answer === 'object' && answer !== null ? Reflect.get(answer, 'error') : undefined;
    if (path.endsWith('/refresh') && response.status === 400 && error === 'expired') throw new ConnectionNeeded('The sign-in ran out at the provider; connect again.');
    if (!response.ok) {
      const said: unknown = typeof answer === 'object' && answer !== null ? Reflect.get(answer, 'message') ?? Reflect.get(answer, 'error_description') : undefined;
      const message = said ?? error;
      throw new SignInProblem(typeof message === 'string' ? message : `fnloom Connect refused (${String(response.status)}); connect again.`);
    }
    return answer as T; // eslint-disable-line @typescript-eslint/consistent-type-assertions -- each caller parses or reads the one field it needs
  }
}

/** When an access token runs out, from its lifetime in seconds. */
function expiry(now: number, expiresIn: number | undefined): { expiresAt?: number } {
  return expiresIn === undefined || !Number.isFinite(expiresIn) || expiresIn <= 0 ? {} : { expiresAt: now + expiresIn * 1000 };
}

function safeJson(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
}

/** The account's name in a provider's answer. */
function accountName(provider: ConnectProvider, body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const read = (key: string): string | undefined => { const value: unknown = Reflect.get(body, key); return typeof value === 'string' && value !== '' ? value : undefined; };
  switch (provider) {
    case 'google': return read('email') ?? read('name');
    case 'microsoft': return read('mail') ?? read('userPrincipalName') ?? read('displayName');
    case 'dropbox': return read('email');
    case 'github': return read('login');
    case 'gitlab': return read('username') ?? read('email');
    case 'zendesk': {
      // Zendesk answers `{ user: { email, name } }`
      const user: unknown = Reflect.get(body, 'user');
      return typeof user === 'object' && user !== null ? accountName('google', user) : undefined;
    }
  }
}

/** The settings from the connections env (`FNLOOM_CONNECT_SERVICE`, `FNLOOM_OAUTH_*`). */
export function providerSettings(env: {
  readonly FNLOOM_CONNECT_SERVICE: string;
  readonly [key: string]: unknown;
}): ProviderSettings {
  const service = env.FNLOOM_CONNECT_SERVICE.trim();
  const clients: Partial<Record<ConnectProvider, OwnClient>> = {};
  for (const provider of CONNECT_PROVIDERS) {
    const upper = provider.toUpperCase();
    const id = env[`FNLOOM_OAUTH_${upper}_CLIENT_ID`];
    const secret = env[`FNLOOM_OAUTH_${upper}_CLIENT_SECRET`];
    const base = env[`FNLOOM_OAUTH_${upper}_URL`];
    const tenant = env[`FNLOOM_OAUTH_${upper}_TENANT`];
    // a Zendesk app is always at the company's Zendesk address: none set, no app
    if (ADDRESSED_PROVIDERS.includes(provider) && (typeof base !== 'string' || base === '')) continue;
    if (typeof id === 'string' && id !== '' && typeof secret === 'string' && secret !== '') {
      clients[provider] = {
        clientId: id, clientSecret: secret, ...(typeof base === 'string' && base !== '' ? { baseUrl: base } : {}), ...(typeof tenant === 'string' && tenant !== '' ? { tenant } : {}),
      };
    }
  }
  return { service: service === '' || service.toLowerCase() === 'off' ? undefined : service, clients };
}
