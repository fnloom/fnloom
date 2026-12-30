/**
 * Callers for signing in and out. The calls made before there is a token go over HTTP, because the socket keeps the
 * token it connected with; the socket then connects, signed in, on the first call that needs it.
 */
import type { Hub } from './client.ts';

/**
 * Make the sign-in callers. `tokenless` (a client that never sends the access token, `createHub`) carries the refresh:
 * the token it replaces has expired, and a refusal of the refresh must end the sign-in, not ask for another refresh.
 */
export function authApi(hub: Hub, tokenless: Hub = hub) {
  return {
    setup: hub.caller('setup', { cache: { ttl: 5_000 }, dedupe: true }),
    createAdmin: hub.caller('createAdmin'),
    signIn: hub.caller('signIn'),
    refresh: tokenless.caller('refresh'),
    /** Finish a sign-in through an identity provider: the hand-off code for tokens (HTTP, so the hand-off cookie goes with it). */
    redeemSignIn: hub.caller('redeemSignIn'),
    /** Sign in on a phone with the one-tap link an admin made on another device. */
    redeemPhoneSignIn: hub.caller('redeemPhoneSignIn'),
    /** Whose account a phone sign-in link signs in to, asked before it is used. */
    phoneSignInWho: hub.caller('phoneSignInWho'),
    signOut: hub.caller('signOut'),
    me: hub.caller('me', { dedupe: true }),
    /** Your own account: how you sign in and your groups. */
    account: hub.caller('account', { dedupe: true }),
    /** Your time zone and date formats: this browser's report, set by hand, or back to following the browser. */
    setPlace: hub.caller('setPlace'),
    hubClock: hub.caller('hubClock'),
    /** Change your own password (your other devices are signed out). */
    changePassword: hub.caller('changePassword'),
    /** The devices signed in to your account. */
    signedInDevices: hub.caller('signedInDevices'),
    /** Sign one of your devices out. */
    signOutDevice: hub.caller('signOutDevice'),
    /** Sign out every device but this one. */
    signOutOtherDevices: hub.caller('signOutOtherDevices'),
  };
}

/** The sign-in callers. */
export type AuthApi = ReturnType<typeof authApi>;

/** Calls made before sign-in travel over HTTP. */
export const BEFORE_SIGN_IN = { transport: 'http' } as const;
