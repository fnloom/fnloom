/**
 * The sign-in slice, and the plugin that binds the web API's shared middleware: request telemetry (`tel`, with
 * `@ayepi/otel`) and the signed-in user (`hubAuth`, a bearer JWT checked against its sign-in session on every call).
 * Password sign-ins are rate limited with `@ayepi/rate` on the hub's database, by the admin's limits (`SignInLimits`):
 * one email's tries from one address, and every try from one address. The email alone is never a key, so someone
 * guessing at an account from elsewhere can't lock its owner out; an address is where the request came from
 * (`clientAddress`: the socket's, or a trusted proxy's word; an IPv6 one counts by its /64, `limitKey`). The first admin needs the setup code (`announceSetup`),
 * and a sign-in through an identity provider finishes by redeeming its hand-off code with this browser's hand-off
 * cookie. Without `people.manage` only the hub's owner signs in: anyone else whose password is right is told so.
 */
import { bearerAuth } from '@ayepi/auth/server';
import { reject } from '@ayepi/core';
import { telemetry } from '@ayepi/otel/server';
import { plugin } from '@ayepi/plugin';
import { limiter, type RateLimitResult } from '@ayepi/rate';
import { authSlice, AccessClaims, AuthSessionId, hubAuth, SIGN_IN_HANDOFF_COOKIE, tel, UserView, type TryLimit } from '@fnloom/core';
import { PeopleRules } from '../../access/people.ts';
import type { HubServices } from '../../boot/index.ts';
import { ACCESS_TOKEN } from '../auth.ts';
import type { PasswordChangeOutcome } from '../index.ts';
import { followSavedAdmin } from '../saved-admin.ts';
import { namedCalls } from '../../metrics/loop.ts';
import { clientAddress, limitKey } from '../client-address.ts';
import { normalEmail, signInLimits } from '../identities.ts';
import { changePlace, deviceOf, type FullHandlers } from './access.ts';
import { personViews } from './person-views.ts';
import { inScopes, NO_KEY_SIGN_INS, type KeySignIns } from '../key-sign-ins.ts';

/** What the sign-in plugin needs besides the services. */
export interface AuthPluginOptions {
  /** The JWT secret. */
  readonly secret: string;
  /** Extensions' key sign-ins (`api/key-sign-ins.ts`): a bearer token with one's prefix is a key, never a JWT. None when absent. */
  readonly keySignIns?: KeySignIns;
}

/** What a phone is told when its sign-in link can't be used. */
const PHONE_LINK_GONE = 'This sign-in link has expired or was used already. Make a new one on the computer: Settings › App › Use it on your phone.';

/** What a refused password change (or device sign-out) answers, by why. Never 401: the browser would take that as signed out. */
const PASSWORD_REFUSED: Record<Exclude<PasswordChangeOutcome, { signedOut: number }>['refused'], () => Error> = {
  'wrong': () => reject(403, 'WRONG_PASSWORD', 'That isn’t your current password.'),
  'no-password': () => reject(409, 'NO_PASSWORD', 'Your account doesn’t sign in with a password here, so it has none to change.'),
  'acting': () => reject(409, 'ACTING_AS', 'You are acting as this person: only they can change their password or sign their devices out.'),
  'signed-out': () => reject(409, 'SIGNED_OUT', 'This sign-in has ended. Sign in again.'),
};

/** The sign-in slice's endpoints: none of them takes a key. */
const AUTH_ENDPOINTS: ReadonlySet<string> = new Set(Object.keys(authSlice.endpoints));

/** The bound `hubAuth` middleware. */
type BoundAuth = ReturnType<typeof bearerAuth.server<typeof hubAuth>>;

/**
 * The bearer middleware, taking extensions' keys too (`api/key-sign-ins.ts`): a bearer token with a key sign-in's
 * prefix (in the `Authorization` header only) goes to that key sign-in, never to the JWT check; the call runs as the
 * account it names, refused (401) when it names none or its capability is off, and refused (403) when the endpoint
 * isn't in the key's scopes. Any other token is a JWT, checked as before.
 */
function withKeys(hub: HubServices, jwt: BoundAuth, keys: KeySignIns): BoundAuth {
  if (keys.size === 0) return jwt;
  const impl: BoundAuth['impl'] = async (io) => {
    const header = io.req.headers.get('authorization');
    const token = header?.startsWith('Bearer ') === true ? header.slice(7).trim() : undefined;
    const one = token === undefined ? undefined : keys.for(token);
    if (one === undefined || token === undefined) return jwt.impl(io);
    if (!keys.on(one)) throw reject(401, 'KEY_OFF', 'This hub can’t take that kind of key right now: its license doesn’t include it.');
    const endpoint = io.route.name;
    // the sign-in slice is about sign-in sessions: never for a key, whatever its scopes (its public calls, signing in
    // and refreshing, never read a bearer token at all)
    if (AUTH_ENDPOINTS.has(endpoint)) throw reject(403, 'KEY_NOT_FOR_SIGN_IN', 'A key can’t be used to sign in or for a sign-in’s own calls.');
    const from = await clientAddress(io.req, hub.store).catch(() => undefined);
    const credential = await one.verify(token, { endpoint, ...(from === undefined ? {} : { from }) });
    if (credential === undefined) throw reject(401, 'KEY_REFUSED', 'That key isn’t valid: it may be revoked, expired or mistyped.');
    if (!inScopes(credential.scopes, endpoint)) throw reject(403, 'KEY_SCOPE', `This key may not call ${endpoint}.`);
    // the account as the hub's own records have it now, as a sign-in's is read on every call
    const actor = await hub.store.table('actors').get(credential.user.id);
    if (actor?.kind !== 'user' || actor.disabled || !(await new PeopleRules({ store: hub.store, capabilities: hub.capabilities }).maySignIn(actor.id))) {
      throw reject(401, 'KEY_REFUSED', 'That key\u2019s account can\u2019t use the hub now.');
    }
    const user = UserView.parse(actor);
    const now = Math.floor(hub.clock() / 1000);
    // a key's calls carry no sign-in session: the claims name one no sign-in has, so session reads find nothing
    const claims = { actor: user.id, session: AuthSessionId.parse(`aus_key_${credential.key}`), version: 1 };
    return io.next({
      user, jwt: { ...claims, iat: now, exp: now + 60 },
      signToken: () => { throw reject(403, 'KEY_NO_TOKENS', 'A key can’t make sign-in tokens.'); },
    });
  };
  return { ...jwt, impl };
}

/** The sign-in plugin. Install it first: it binds `tel` and `hubAuth` for every other slice. */
export function authPlugin(hub: HubServices, options: AuthPluginOptions) {
  const { authEnv } = hub.settings;
  /** A limiter for one of the admin's limits (made per try, so a changed limit applies at once; they share the store). */
  const tries = (prefix: string, rule: TryLimit) => limiter({ ...rule, algorithm: 'sliding-window', store: hub.store.ports.rate, prefix });
  /** Count a phone sign-in try from this address (the admin's address limit), refusing past it; the address. */
  const phoneTries = async (req: Request): Promise<string | undefined> => {
    const [limits, from] = await Promise.all([signInLimits(hub.store), clientAddress(req, hub.store)]);
    const checked = await tries('phone-sign-in:address', limits.address).check(limitKey(from), { now: hub.clock() });
    if (!checked.allowed) {
      hub.log.warn('auth.phone-sign-in.limited', { from });
      throw reject(429, 'TOO_MANY_SIGN_INS', `Too many tries. Try again in ${Math.ceil(checked.retryAfter / 1000)} s.`);
    }
    return from;
  };
  return plugin({ name: 'web.auth', spec: authSlice })
    .middleware(telemetry.server(tel, {
      logger: hub.log, logWith: namedCalls('web', (add, inner) => hub.log.logWith(add, inner)), echoRequestId: true, now: hub.clock,
      response: { status: true, duration: true, error: true },
      overrides: { presence: { request: false, response: false } },
    }))
    .middleware(withKeys(hub, bearerAuth.server(hubAuth, {
      secret: options.secret, claims: AccessClaims, expiresIn: Math.floor(authEnv.FNLOOM_ACCESS_TTL / 1000), ...ACCESS_TOKEN,
      toUser: (claims) => hub.api.auth.user(claims),
    }), options.keySignIns ?? NO_KEY_SIGN_INS))
    .handlers((): FullHandlers<typeof authSlice> => ({
      setup: () => hub.api.auth.setup(),
      createAdmin: async ({ data, req }) => {
        if (!hub.api.auth.setupMatches(data.setup)) {
          if ((await hub.api.auth.setup()).needsAdmin) {
            hub.log.warn('auth.setup.refused', { from: await clientAddress(req, hub.store) });
            throw reject(403, 'SETUP_CODE', 'That setup code isn’t right. Find it in the hub’s log.');
          }
          throw reject(409, 'ADMIN_EXISTS', 'the admin account already exists');
        }
        const tokens = await hub.api.auth.createAdmin({ ...data, device: deviceOf(req) });
        if (tokens === undefined) { throw reject(409, 'ADMIN_EXISTS', 'the admin account already exists'); }
        hub.log.info('auth.admin.created', { user: tokens.user.id });
        return tokens;
      },
      signIn: async ({ data, req, fail }) => {
        const [limits, from] = await Promise.all([signInLimits(hub.store), clientAddress(req, hub.store)]);
        const account = tries('sign-in:account', limits.account);
        const network = limitKey(from);
        const accountKey = JSON.stringify([normalEmail(data.email), network]);
        const now = hub.clock();
        // every try counts, before the password is checked, so tries sent at once can't all slip under the limit
        const checks: RateLimitResult[] = [await tries('sign-in:address', limits.address).check(network, { now }), await account.check(accountKey, { now })];
        const refused = checks.find((check) => !check.allowed);
        if (refused !== undefined) {
          hub.log.warn('auth.sign-in.limited', { from });
          throw reject(429, 'TOO_MANY_SIGN_INS', `Too many tries. Try again in ${Math.ceil(refused.retryAfter / 1000)} s.`);
        }
        const tokens = await hub.api.auth.signIn({ ...data, device: deviceOf(req), from });
        if (tokens === undefined) {
          hub.log.warn('auth.sign-in.refused', { from, remaining: Math.min(...checks.map((check) => check.remaining)) });
          return fail(401, { reason: 'That email and password don’t match.' });
        }
        if ('refused' in tokens) {
          await account.reset(accountKey);
          hub.log.warn('auth.sign-in.refused', { from, reason: 'one person' });
          return fail(401, { reason: tokens.refused });
        }
        await account.reset(accountKey);
        hub.log.info('auth.signed-in', { user: tokens.user.id });
        return tokens;
      },
      refresh: async ({ data }) => {
        const tokens = await hub.api.auth.refresh(data.refresh);
        if (tokens === undefined) { throw reject(401, 'REFRESH_REFUSED', 'sign in again'); }
        return tokens;
      },
      redeemSignIn: ({ data, cookies }) => {
        const tokens = hub.api.handoffs.redeem(data.code, cookies[SIGN_IN_HANDOFF_COOKIE]);
        if (tokens === undefined) { throw reject(401, 'SIGN_IN_HANDOFF_REFUSED', 'That sign-in didn’t finish here. Sign in again.'); }
        return tokens;
      },
      phoneSignInWho: async ({ data, req, fail }) => {
        await phoneTries(req);
        const id = hub.api.phoneSignIns.peek(data.token);
        const actor = id === undefined ? undefined : await hub.store.table('actors').get(id);
        if (actor?.kind !== 'user') { return fail(401, { reason: PHONE_LINK_GONE }); }
        return { name: actor.name, email: actor.email };
      },
      redeemPhoneSignIn: async ({ data, req, fail }) => {
        const from = await phoneTries(req);
        const user = hub.api.phoneSignIns.take(data.token);
        if (user === undefined) {
          hub.log.warn('auth.phone-sign-in.refused', { from });
          return fail(401, { reason: PHONE_LINK_GONE });
        }
        const signedIn = await hub.api.auth.signInAs(user, deviceOf(req), from);
        if ('refused' in signedIn) { return fail(401, { reason: signedIn.refused }); }
        hub.log.info('auth.signed-in', { user: signedIn.tokens.user.id, method: 'link' });
        return signedIn.tokens;
      },
      signOut: async ({ jwt, user }) => {
        await hub.api.auth.signOut(jwt);
        hub.log.info('auth.signed-out', { user: user.id });
      },
      me: ({ user }) => user,
      setPlace: async ({ data, user, jwt }) => {
        // an admin acting as someone doesn't move them to the admin's own zone
        const actingAs = (await hub.store.table('authSessions').get(jwt.session))?.actingAs !== undefined;
        return UserView.parse(await changePlace(hub, user.id, data, actingAs));
      },
      hubClock: () => ({ now: hub.clock() }),
      account: async ({ user }) => {
        const actor = await hub.store.table('actors').get(user.id);
        const [view] = actor === undefined ? [] : await personViews(hub, [actor]);
        if (view === undefined) throw reject(404, 'NOT_FOUND', 'no such person');
        return view;
      },
      changePassword: async ({ data, req, jwt, user }) => {
        const [limits, from] = await Promise.all([signInLimits(hub.store), clientAddress(req, hub.store)]);
        // the current password is guessed at no faster than a sign-in's: one account's tries, counted before the check
        const account = tries('change-password:account', limits.account);
        const checked = await account.check(user.id, { now: hub.clock() });
        if (!checked.allowed) {
          hub.log.warn('auth.password.limited', { user: user.id, from });
          throw reject(429, 'TOO_MANY_TRIES', `Too many tries. Try again in ${Math.ceil(checked.retryAfter / 1000)} s.`);
        }
        const outcome = await hub.api.auth.changePassword(jwt, { current: data.current, password: data.password, from });
        if ('refused' in outcome) {
          hub.log.warn('auth.password.refused', { user: user.id, from, reason: outcome.refused });
          throw PASSWORD_REFUSED[outcome.refused]();
        }
        await account.reset(user.id);
        // the account `fnloom start` keeps for the command line follows, so its commands keep signing in
        await followSavedAdmin(hub.settings.hubEnv.FNLOOM_DATA, user.email, data.password).catch((error: unknown) => {
          hub.log.warn('auth.password.admin-file', { error: error instanceof Error ? error.message : String(error) });
        });
        hub.log.info('auth.password.changed', { user: user.id, signedOut: outcome.signedOut });
        return outcome;
      },
      signedInDevices: ({ jwt }) => hub.api.auth.signedInDevices(jwt),
      signOutDevice: async ({ data, jwt, user }) => {
        const ended = await hub.api.auth.signOutDevice(jwt, data.device);
        if (ended === undefined) throw reject(404, 'NOT_FOUND', 'That device isn’t signed in to your account.');
        if (typeof ended !== 'number') throw PASSWORD_REFUSED.acting();
        hub.log.info('auth.device.signed-out', { user: user.id, device: data.device });
        return { signedOut: ended };
      },
      signOutOtherDevices: async ({ jwt, user }) => {
        const ended = await hub.api.auth.signOutOtherDevices(jwt);
        if (typeof ended !== 'number') throw PASSWORD_REFUSED.acting();
        hub.log.info('auth.devices.signed-out', { user: user.id, signedOut: ended });
        return { signedOut: ended };
      },
    }));
}
