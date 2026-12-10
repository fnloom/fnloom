/**
 * One-tap phone sign-in: an admin, signed in on the computer, makes a short-lived sign-in link and shows it as a QR
 * code (Settings › App › Use it on your phone); the phone opens it, says whose account it signs in to and asks
 * "Sign in as <name> on this device?", and only on Allow is it signed in, with a sign-in session of its own. The link
 * carries a random token in the address's fragment (never sent to a server, so it stays out of logs); the hub keeps
 * only its hash, for `PHONE_SIGN_IN_TTL`, and the token works once. Each admin has at most one link waiting: a new one
 * replaces theirs. Kept in memory, like the identity providers' hand-off codes: a hub that restarts forgets the links
 * it made, and the admin makes another.
 */
import type { ActorId } from '@fnloom/core';
import { randomSecret, sha256Url } from './signed.ts';

/** How long a phone sign-in link works: long enough to find the phone, scan it and say yes. */
export const PHONE_SIGN_IN_TTL = 2 * 60_000;

/** A link made: the token (shown once, in the QR code) and when it stops working. */
export interface PhoneSignInMade {
  readonly token: string;
  readonly expiresAt: number;
}

/** The phone sign-in links waiting to be used, one per admin at most. */
export class PhoneSignIns {
  readonly #clock: () => number;
  readonly #ttl: number;
  /** Who each waiting link signs in, and until when, by the token's hash. */
  readonly #waiting = new Map<string, { readonly user: ActorId; readonly until: number }>();

  constructor(options: { readonly clock: () => number; readonly ttl?: number }) {
    this.#clock = options.clock;
    this.#ttl = options.ttl ?? PHONE_SIGN_IN_TTL;
  }

  /** Make a link that signs `user` in once, within the time limit; the link they made before stops working. */
  create(user: ActorId): PhoneSignInMade {
    this.#prune();
    for (const [hash, kept] of this.#waiting) { if (kept.user === user) this.#waiting.delete(hash); }
    const token = randomSecret(32);
    const expiresAt = this.#clock() + this.#ttl;
    this.#waiting.set(sha256Url(token), { user, until: expiresAt });
    return { token, expiresAt };
  }

  /** Whom a token would sign in, without using it (the phone's "Sign in as …?"); undefined when it can't. */
  peek(token: string): ActorId | undefined {
    this.#prune();
    return this.#waiting.get(sha256Url(token))?.user;
  }

  /** The person a token signs in, once: undefined for a token that is unknown, used already, or expired. */
  take(token: string): ActorId | undefined {
    this.#prune();
    const hash = sha256Url(token);
    const kept = this.#waiting.get(hash);
    this.#waiting.delete(hash);
    return kept?.user;
  }

  /** Drop links no longer usable. */
  #prune(): void {
    const now = this.#clock();
    for (const [hash, kept] of this.#waiting) { if (kept.until <= now) this.#waiting.delete(hash); }
  }
}
