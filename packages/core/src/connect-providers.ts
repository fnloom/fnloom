/**
 * Well-known sign-in providers the hub signs people in to itself (rather than a system's own connect flow): Google,
 * Microsoft, Dropbox, GitHub, GitLab and Zendesk (whose sign-in is always the company's own Zendesk app, at its
 * Zendesk address, or a pasted token). The hub keeps the tokens (a secret owned by the person) and refreshes them, and
 * hands a system only a fresh access token (`ProviderToken`), never the refresh token.
 *
 * A sign-in goes through one of:
 * - `fnloom`: fnloom Connect, the relay at fnloom.com (`FNLOOM_CONNECT_SERVICE`), so a hub with no public address and
 *   no OAuth app of its own can connect. The relay seals the tokens to a key the hub made for that one sign-in and keeps
 *   only the sealed blob, for minutes, until the hub claims it (`docs/connect.md`).
 * - `hub`: the hub's own OAuth client for the provider (`FNLOOM_OAUTH_<PROVIDER>_CLIENT_ID` and `_SECRET`), with the
 *   redirect to `<hub>/connect/callback`.
 * - `token`: a token a person pasted (GitHub Enterprise Server, GitLab self-managed, a personal access token).
 */
import { z } from 'zod';
import { SecretId, Timestamp } from './primitives.ts';
import { SecureBaseUrl } from './urls.ts';

/** The providers the hub signs people in to. */
export const CONNECT_PROVIDERS = ['google', 'microsoft', 'dropbox', 'github', 'gitlab', 'zendesk'] as const;
export const ConnectProvider = z.enum(CONNECT_PROVIDERS);
export type ConnectProvider = z.infer<typeof ConnectProvider>;

/** How a provider connection was made: through fnloom Connect, the hub's own OAuth client, or a pasted token. */
export const ConnectVia = z.enum(['fnloom', 'hub', 'token']);
export type ConnectVia = z.infer<typeof ConnectVia>;

/**
 * How a person's provider sign-in was made, as systems see it (`ProviderToken.via`, `RunAccount.via`): `connect`
 * through fnloom.com (fnloom Connect, whose apps allow only the scopes it lists: Google Drive's `drive.file`, no Gmail),
 * or `own` through anything else: the hub's own OAuth app for the provider (an admin's, or the hub's settings'), or a
 * token the person pasted. A system chooses its behaviour by it and by the scopes granted: Drive through `connect` works
 * on picked files; through `own` with `drive.readonly`, on the whole Drive; a system that `connect` can't serve at all
 * says to set up the hub's own app.
 */
export const SignInVia = z.enum(['connect', 'own']);
export type SignInVia = z.infer<typeof SignInVia>;

/** How a sign-in made one way (`ConnectVia`) shows to systems. */
export function signInVia(via: ConnectVia): SignInVia {
  return via === 'fnloom' ? 'connect' : 'own';
}

/** A provider's words, for buttons and pages. */
export const PROVIDER_LABELS: Readonly<Record<ConnectProvider, string>> = {
  google: 'Google', microsoft: 'Microsoft', dropbox: 'Dropbox', github: 'GitHub', gitlab: 'GitLab', zendesk: 'Zendesk',
};

/**
 * Providers whose sign-in is always at the company's own address (each Zendesk account is its own
 * `https://<company>.zendesk.com`): an own app needs it (`SignInApp.baseUrl`), and so does a pasted token.
 */
export const ADDRESSED_PROVIDERS: readonly ConnectProvider[] = ['zendesk'];

/**
 * A Zendesk API token as a person pastes it, `<email>/token:<api token>`: sent as HTTP Basic, where every other token
 * (an OAuth access token) is sent as a bearer.
 */
export function isZendeskApiToken(token: string): boolean {
  return /^[^\s/:]+@[^\s/:]+\/token:\S+$/.test(token);
}

/** The `Authorization` header for a provider's token: HTTP Basic for a pasted Zendesk API token, else a bearer. */
export function providerAuthorization(provider: ConnectProvider, token: string): string {
  return provider === 'zendesk' && isZendeskApiToken(token) ? `Basic ${btoa(token)}` : `Bearer ${token}`;
}

/** An OAuth scope as a provider names it (`https://www.googleapis.com/auth/drive.readonly`, `Files.Read.All`, `repo`). */
export const ProviderScope = z.string().min(1).max(300).regex(/^[\w.:/\-+]+$/, 'a scope is letters, digits and . : / - + _');

/**
 * How a system's sign-in is made by the hub: the provider and the scopes it asks for. `tokenPaste`: a person may paste a
 * token instead (with `baseUrl`, for a self-hosted GitHub or GitLab).
 *
 * `fnloomScopes`: the scopes asked for instead when the sign-in goes through fnloom Connect, for a system that works
 * with less there (fnloom.com never asks Google for a restricted scope, so Google Drive asks for `drive.file`, the files
 * a person picks, through fnloom.com, and `drive.readonly` through the hub's own Google app). Absent: `scopes` both ways.
 */
export const ProviderConnect = z.object({
  provider: ConnectProvider,
  scopes: z.array(ProviderScope).max(40),
  fnloomScopes: z.array(ProviderScope).max(40).optional(),
  tokenPaste: z.boolean().optional(),
});
export type ProviderConnect = z.infer<typeof ProviderConnect>;

/** The scopes a sign-in asks for, by the way it is made (`fnloomScopes` through fnloom Connect, when given). */
export function connectScopes(connect: Pick<ProviderConnect, 'scopes' | 'fnloomScopes'>, via: ConnectVia): readonly string[] {
  return via === 'fnloom' && connect.fnloomScopes !== undefined ? connect.fnloomScopes : connect.scopes;
}

/**
 * Google's restricted scopes (Google's OAuth scope list, "Restricted"): `https://mail.google.com/` and Drive's broad
 * scopes here, and every Gmail scope by its prefix. An app that asks for one needs Google's restricted-scope
 * verification and a yearly CASA security assessment, which fnloom.com's Google app doesn't have: fnloom Connect never
 * asks Google for one (fnloom.com refuses too). Gmail and full Drive sign in only through a hub's own Google app
 * (docs/install.md, "Use your own Google app").
 */
export const RESTRICTED_GOOGLE_SCOPES: readonly string[] = [
  'https://mail.google.com/',
  'https://www.googleapis.com/auth/drive',
  'https://www.googleapis.com/auth/drive.readonly',
  'https://www.googleapis.com/auth/drive.metadata',
  'https://www.googleapis.com/auth/drive.metadata.readonly',
  'https://www.googleapis.com/auth/drive.activity',
  'https://www.googleapis.com/auth/drive.activity.readonly',
  'https://www.googleapis.com/auth/drive.photos.readonly',
  'https://www.googleapis.com/auth/drive.scripts',
];

/** The scopes of a list fnloom Connect never asks a provider for (Google's restricted ones; the other providers have none). */
export function restrictedScopes(provider: ConnectProvider, scopes: readonly string[]): string[] {
  if (provider !== 'google') return [];
  return scopes.filter((scope) => {
    const s = scope.trim().toLowerCase().replace(/^http:/, 'https:');
    return RESTRICTED_GOOGLE_SCOPES.includes(s) || /^https:\/\/www\.googleapis\.com\/auth\/gmail(\.|$)/.test(s) || /^https:\/\/mail\.google\.com\/?$/.test(s);
  });
}

/** The guide to setting up a hub's own Google app (docs/connect.md, "Use your own Google app"). */
export const OWN_GOOGLE_APP_GUIDE = 'https://github.com/fnloom/fnloom/blob/main/docs/connect.md#use-your-own-google-app';

/**
 * The guide a connect page links when a system's sign-in can only go through the hub's own app because it needs a
 * restricted scope (Gmail, all of Drive); undefined otherwise.
 */
export function ownAppGuide(provider: ConnectProvider, scopes: readonly string[]): string | undefined {
  return provider === 'google' && restrictedScopes(provider, scopes).length > 0 ? OWN_GOOGLE_APP_GUIDE : undefined;
}

/** Scopes a provider adds to (or leaves out of) what it says it granted that give no access of their own: never counted as missing. */
const SIGN_IN_ONLY_SCOPES: ReadonlySet<string> = new Set(['offline_access', 'openid', 'profile', 'email']);

/**
 * The scopes a sign-in is asked for (a source kind's `connect`) that one of the person's existing sign-ins wasn't
 * granted, so reusing an account they already have (one sign-in for their connect page and their sources) can ask to
 * sign in to that account again with the extra access instead of failing later. What is needed depends on how the
 * existing sign-in was made: through fnloom.com (`via` `connect`) the kind's `fnloomScopes` when it has them, else its
 * `scopes`. Scopes are compared without case by their last part (Graph's `https://graph.microsoft.com/Files.Read.All`
 * and `Files.Read.All` match), and a Google scope covers its narrower ones (`drive` covers `drive.readonly` and
 * `drive.file`). None when the sign-in names no scopes: a pasted token (the provider checks it when it is used) or a
 * row from before scopes were kept.
 */
export function missingGrantedScopes(
  connect: Pick<ProviderConnect, 'provider' | 'scopes' | 'fnloomScopes'>,
  signIn: { readonly via?: SignInVia | undefined; readonly scopes?: readonly string[] | undefined },
): string[] {
  const granted = signIn.scopes ?? [];
  if (granted.length === 0) return [];
  const tail = (scope: string): string => scope.trim().slice(scope.trim().lastIndexOf('/') + 1).toLowerCase();
  const have = granted.map(tail);
  const wanted = signIn.via === 'connect' && connect.fnloomScopes !== undefined ? connect.fnloomScopes : connect.scopes;
  return wanted.filter((scope) => {
    const want = tail(scope);
    if (SIGN_IN_ONLY_SCOPES.has(want)) return false;
    return !have.some((one) => one === want || (connect.provider === 'google' && want.startsWith(`${one}.`)));
  });
}

/** What the hub keeps (as the connection's secret) for a provider connection. Never sent to a system as is. */
export const ProviderCredentials = z.object({
  kind: z.literal('provider'),
  provider: ConnectProvider,
  via: ConnectVia,
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1).optional(),
  /** When the access token runs out; absent: it doesn't (a GitHub OAuth App token, most pasted tokens). */
  expiresAt: Timestamp.optional(),
  /** The scopes granted (as the provider said, else as asked). */
  scopes: z.array(z.string()).default([]),
  /** A self-hosted GitHub or GitLab's address (`https://git.example.com`), or a Zendesk account's; absent: the provider's own. */
  baseUrl: z.url().optional(),
});
export type ProviderCredentials = z.infer<typeof ProviderCredentials>;

/**
 * What a system is given for a provider connection: a fresh access token (valid for a few minutes at least), whose
 * provider it is, the account's name, and a self-hosted service's address. Its `RunConnection.credentials` for a fn of a
 * system that connects with `flow: 'provider'`, and every source call's `connection`.
 */
export const ProviderToken = z.object({
  token: z.string().min(1),
  provider: ConnectProvider,
  account: z.string().optional(),
  baseUrl: z.url().optional(),
  expiresAt: Timestamp.optional(),
  /** How the sign-in was made (`SignInVia`): a system chooses what it can do by it. Absent from an older hub. */
  via: SignInVia.optional(),
  /** The scopes the provider granted (as it said, else as asked). Absent from an older hub. */
  scopes: z.array(z.string()).optional(),
});
export type ProviderToken = z.infer<typeof ProviderToken>;

/** The error code a system answers with when it needs the person to sign in again (`ConnectionNeeded`). */
export const CONNECTION_NEEDED = 'CONNECTION_NEEDED';

/**
 * The person must sign in again: the provider refused the token, the refresh failed, or there is no connection. A
 * source pauses with why `connection` (its owner is told), and a fn fails asking them to reconnect. A system throws it
 * from a source call (the SDK answers `CONNECTION_NEEDED`); the hub throws it from its own token lookups.
 */
export class ConnectionNeeded extends Error {
  override readonly name = 'ConnectionNeeded';
  readonly code = CONNECTION_NEEDED;
}

/** Whether an error is a `ConnectionNeeded`, or a link error that carries its code. */
export function isConnectionNeeded(error: unknown): boolean {
  if (error instanceof ConnectionNeeded) return true;
  if (typeof error !== 'object' || error === null) return false;
  const code: unknown = Reflect.get(error, 'code');
  return code === CONNECTION_NEEDED;
}

/** The hub option holding the admins' own OAuth apps, by provider (`hubOptions` key). */
export const SIGN_IN_APPS_OPTION = 'signInApps';

/** An admin's own OAuth app for a provider: its client id, its secret (a vault secret), a self-hosted address. */
/** Microsoft: who may sign in through an app: `common`, `organizations`, `consumers`, a tenant id or a domain. */
export const MicrosoftTenant = z.string().trim().min(1).max(200).regex(/^[\w.-]+$/, 'a tenant is common, organizations, consumers, a tenant id or a domain');

export const SignInApp = z.object({ clientId: z.string().min(1).max(500), secret: SecretId, baseUrl: SecureBaseUrl.optional(), tenant: MicrosoftTenant.optional() });
export type SignInApp = z.infer<typeof SignInApp>;

/** The admins' own apps, by provider: one set here is used for that provider and fnloom Connect is never asked. */
export const SignInApps = z.partialRecord(ConnectProvider, SignInApp);
export type SignInApps = z.infer<typeof SignInApps>;

/** How a provider's sign-ins are made on this hub, as Settings shows it to an admin. */
export const SignInAppView = z.object({
  provider: ConnectProvider,
  label: z.string(),
  /** What sign-ins use now: fnloom.com, the admin's own app, or nothing (neither is possible). */
  use: z.enum(['fnloom', 'own', 'none']),
  /** The own app: its client id (never the secret), whether an admin entered it here or it comes from the hub's settings. */
  own: z.object({ clientId: z.string(), baseUrl: z.string().optional(), tenant: z.string().optional(), from: z.enum(['admin', 'env']) }).optional(),
  /** Whether fnloom.com signs in to it with every scope needed here, and why not. */
  fnloom: z.object({ available: z.boolean(), why: z.string().optional() }),
  /** The redirect URL to register with an own app (the hub's `/connect/callback`). */
  redirect: z.string(),
  /** Where to make an own app and what to choose, in a few words. */
  instructions: z.string(),
  /** The systems and source kinds that sign in to it, with the scopes each asks for. */
  needs: z.array(z.object({ what: z.string(), scopes: z.array(z.string()) })),
  /** Connections made the other way that switching would ask people to sign in again. */
  connections: z.number().int().min(0),
});
export type SignInAppView = z.infer<typeof SignInAppView>;

/** What setting an own app takes. */
export const SignInAppInput = z.object({
  provider: ConnectProvider, clientId: z.string().trim().min(1).max(500), clientSecret: z.string().trim().min(1).max(2000), baseUrl: SecureBaseUrl.optional(),
  /** Microsoft only: who may sign in through the app (absent: `common`). */
  tenant: MicrosoftTenant.optional(),
});
export type SignInAppInput = z.infer<typeof SignInAppInput>;

/**
 * "Check this app": the app to check. With a secret, the app as typed (before it is saved); without one, the provider's
 * app as saved (or set in the hub's settings).
 */
export const SignInAppCheckInput = z.object({
  provider: ConnectProvider, clientId: z.string().trim().min(1).max(500).optional(), clientSecret: z.string().trim().min(1).max(2000).optional(),
  baseUrl: SecureBaseUrl.optional(), tenant: MicrosoftTenant.optional(),
});
export type SignInAppCheckInput = z.infer<typeof SignInAppCheckInput>;

/**
 * What the provider said of an app, asked without anyone signing in (a token exchange with a code that can't be right):
 * `ok`, it knows the client and its secret (it only refused the made-up code); `bad-client`, it doesn't know the client
 * id or the secret is wrong; `redirect`, it knows the client but the redirect URL isn't registered with it;
 * `unreachable`, it couldn't be reached; `unknown`, it answered something else (`detail` has its words).
 */
export const SignInAppCheck = z.object({
  provider: ConnectProvider,
  result: z.enum(['ok', 'bad-client', 'redirect', 'unreachable', 'unknown']),
  /** In words, for the admin. */
  message: z.string(),
  /** The provider's own error code and words, when it gave them. */
  detail: z.string().optional(),
});
export type SignInAppCheck = z.infer<typeof SignInAppCheck>;
