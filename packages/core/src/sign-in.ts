/**
 * Signing in: the password sign-in's limits and proxy trust (the admin's settings), the other ways to sign in that
 * identity providers offer (`SignInOption`, buttons on the sign-in page), the hand-off that finishes a provider's
 * sign-in in the browser that started it, and a person's account as Settings › Account shows it.
 *
 * The public build signs its one person in with a password. Identity providers (OpenID Connect, SAML) are an
 * extension's (`HubExtension.identityProviders`, `docs/extending.md`); what the store keeps for them is here, so a
 * hub keeps its rows whichever extensions it runs with: an `ExternalIdentity` per (issuer, subject) a person signed
 * in with, and the first-sign-in policy (`SignInPolicy`) an extension's admin page sets.
 */
import { z } from 'zod';
import { ActorId, AuthSessionId, Timestamp } from './primitives.ts';
import { UserView } from './records/actors.ts';

/** An identity provider's id: the word in its URLs (lower case letters, digits and dashes). */
export const SignInProviderId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/, 'lower case letters, digits and dashes, starting with a letter or digit');
export type SignInProviderId = z.infer<typeof SignInProviderId>;

/** An email domain: `example.com`. */
export const EmailDomain = z.string().trim().toLowerCase().regex(/^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/, 'a domain such as example.com');

/**
 * Who may make an account by signing in through a provider for the first time. Kept by the hub (a hub option) for the
 * extension whose admin page sets it; the public build makes no accounts this way.
 */
export const SignInPolicy = z.discriminatedUnion('mode', [
  /** Only people an admin added (by email) can sign in. */
  z.object({ mode: z.literal('invite') }),
  /** Also anyone whose verified email is at one of these domains. */
  z.object({ mode: z.literal('domains'), domains: z.array(EmailDomain).min(1).max(50) }),
  /** Anyone the provider signs in with a verified email. */
  z.object({ mode: z.literal('anyone') }),
]);
export type SignInPolicy = z.infer<typeof SignInPolicy>;

/** The policy until an admin sets one. */
export const DEFAULT_SIGN_IN_POLICY: SignInPolicy = { mode: 'invite' };

/** The hub option the policy is kept under. */
export const SIGN_IN_POLICY_OPTION = 'signInPolicy';

/** At most `limit` tries in any `window` ms. */
export const TryLimit = z.object({
  limit: z.number().int().min(1).max(100_000),
  window: z.number().int().min(1_000).max(86_400_000),
});
export type TryLimit = z.infer<typeof TryLimit>;

/**
 * How many password sign-ins the hub takes (the admin's setting; `@ayepi/rate` counts them in the hub's database).
 * `account` counts one email's tries from one address, so someone guessing a password elsewhere never locks its owner
 * out; `address` counts every try from one address, whatever the email, so one address can't guess at many accounts.
 */
export const SignInLimits = z.object({ account: TryLimit, address: TryLimit });
export type SignInLimits = z.infer<typeof SignInLimits>;

/** The limits until an admin sets them: 10 tries for one email, and 100 tries in all, per address per 15 minutes. */
export const DEFAULT_SIGN_IN_LIMITS: SignInLimits = { account: { limit: 10, window: 15 * 60_000 }, address: { limit: 100, window: 15 * 60_000 } };

/** The hub option the sign-in limits are kept under. */
export const SIGN_IN_LIMITS_OPTION = 'signInLimits';

/**
 * Which address a request comes from (the admin's setting): with no proxy in front of the hub (`proxies: 0`, the
 * default) the socket's address, and `X-Forwarded-For` is ignored, since anyone can send it. Behind `proxies`
 * proxies that each add the address they saw, the entry that many places from the end of `X-Forwarded-For`.
 */
export const ProxyTrust = z.object({ proxies: z.number().int().min(0).max(5) });
export type ProxyTrust = z.infer<typeof ProxyTrust>;

/** No proxy is trusted until an admin says one is in front of the hub. */
export const DEFAULT_PROXY_TRUST: ProxyTrust = { proxies: 0 };

/** The hub option the proxy setting is kept under. */
export const PROXY_TRUST_OPTION = 'proxyTrust';

/**
 * The hub option the hub's owner is kept under: the first account made, written when it is made (or, on a hub from
 * before, the first time the owner is read: the first account given a password, else the first person made).
 */
export const HUB_OWNER_OPTION = 'hubOwner';

/** A person's account at an outside identity provider, linked to their hub user. */
export const ExternalIdentity = z.object({
  /** The provider's issuer, as it names itself. */
  issuer: z.string(),
  /** The subject: the person's id at the issuer. */
  sub: z.string(),
  provider: SignInProviderId,
  user: ActorId,
  /** The email the provider last gave. */
  email: z.string().optional(),
  linkedAt: Timestamp,
  lastSignInAt: Timestamp,
});
export type ExternalIdentity = z.infer<typeof ExternalIdentity>;

/**
 * Another way to sign in, as the sign-in page shows it: a "Continue with <label>" button that is a plain link to
 * `href` (a path on the hub, where the identity provider starts its sign-in; `?next=` is added for where to go after).
 */
export const SignInOption = z.object({
  id: SignInProviderId,
  label: z.string().min(1).max(60),
  href: z.string().regex(/^\/(?![/\\])/, 'a path on the hub'),
});
export type SignInOption = z.infer<typeof SignInOption>;

/**
 * The fragment key a provider's sign-in hands the sign-in page a one-time code under (`/sign-in#signin=...`). The code
 * works once, for a short while, and only with the cookie (`SIGN_IN_HANDOFF_COOKIE`) set in the same browser.
 */
export const SIGN_IN_HANDOFF_KEY = 'signin';

/** The httpOnly cookie that binds a sign-in hand-off code to the browser the sign-in finished in. */
export const SIGN_IN_HANDOFF_COOKIE = 'harness_sign_in_handoff';

/** One way a person signs in, for their account page. */
export const PersonSignIn = z.object({
  provider: SignInProviderId,
  /** The provider's label (its id when no provider offers it now). */
  label: z.string(),
  email: z.string().optional(),
  lastSignInAt: Timestamp,
});
export type PersonSignIn = z.infer<typeof PersonSignIn>;

/** A person with how they sign in and the groups they are in (Settings › Account; an extension's People list). */
export const PersonView = UserView.extend({
  disabled: z.boolean(),
  createdAt: Timestamp,
  /** The hub's first account: keeps a password whatever providers take over sign-in (break-glass). */
  breakGlass: z.boolean(),
  /** Can sign in with a password now. */
  password: z.boolean(),
  identities: z.array(PersonSignIn),
  groups: z.array(z.object({ id: ActorId, name: z.string(), synced: z.boolean() })),
});
export type PersonView = z.infer<typeof PersonView>;

/** The shortest password the hub takes (the setup page's rule too). */
export const PASSWORD_MIN = 8;

/** The longest: hashing a password costs the same whatever it is, but a body this size is plenty. */
export const PASSWORD_MAX = 1_000;

/** A new password, as the hub takes one. */
export const NewPassword = z.string().min(PASSWORD_MIN, `at least ${String(PASSWORD_MIN)} characters`).max(PASSWORD_MAX);

/** Change your own password: the one you sign in with now, and the new one. */
export const PasswordChange = z.object({ current: z.string().min(1).max(PASSWORD_MAX), password: NewPassword });
export type PasswordChange = z.infer<typeof PasswordChange>;

/** What changing your password did: how many of your other devices it signed out. */
export const PasswordChanged = z.object({ signedOut: z.number().int().min(0) });
export type PasswordChanged = z.infer<typeof PasswordChanged>;

/**
 * One device signed in to your account (a browser, the phone you signed in with a link, the command line): what it
 * said it was (its user agent, as it signed in), when it signed in and when it was last seen (its last token refresh,
 * every quarter hour or so while it is open), and whether it is the device asking.
 */
export const SignedInDevice = z.object({
  id: AuthSessionId,
  device: z.string(),
  signedInAt: Timestamp,
  lastSeenAt: Timestamp,
  current: z.boolean(),
});
export type SignedInDevice = z.infer<typeof SignedInDevice>;

/** What signing devices out did: how many it signed out. */
export const DevicesSignedOut = z.object({ signedOut: z.number().int().min(0) });
export type DevicesSignedOut = z.infer<typeof DevicesSignedOut>;
