/**
 * Lease tokens: what a worker holds for a task it runs. A token names the queue item it is for and is signed with a
 * secret every hub on the same data shares (kept in the work store), so a worker that kept running while its hub
 * restarted, drained for an update, or dropped its connection can hand its result to whichever hub it reaches next:
 * that hub checks the signature, sees which item the result is for, and takes it if the item is still waiting. A
 * token whose signature doesn't hold is refused like any late result.
 *
 *   <item, base64url>.<nonce>.<signature>
 *
 * The nonce makes every lease of an item its own token, so a result is matched to the lease it was given on.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/** The key the shared secret is kept under in the work store. */
export const LEASE_SECRET_KEY = 'fnloom:worker:lease-secret';

/** Mints and checks lease tokens. */
export class LeaseTokens {
  readonly #secret: Buffer;

  constructor(secret: Uint8Array | string) {
    this.#secret = typeof secret === 'string' ? Buffer.from(secret, 'base64url') : Buffer.from(secret);
    if (this.#secret.length < 16) throw new Error('a lease secret has at least 16 bytes');
  }

  /** A new token for a lease of `item`. */
  mint(item: string): string {
    const head = `${Buffer.from(item, 'utf8').toString('base64url')}.${randomBytes(9).toString('base64url')}`;
    return `${head}.${this.#sign(head)}`;
  }

  /** The item a token is for, when its signature holds; undefined otherwise. */
  item(token: string): string | undefined {
    const [item, nonce, signature, extra] = token.split('.');
    if (item === undefined || nonce === undefined || signature === undefined || extra !== undefined) return undefined;
    const expected = Buffer.from(this.#sign(`${item}.${nonce}`));
    const given = Buffer.from(signature);
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) return undefined;
    const decoded = Buffer.from(item, 'base64url').toString('utf8');
    return decoded === '' ? undefined : decoded;
  }

  #sign(head: string): string {
    return createHmac('sha256', this.#secret).update(head).digest('base64url').slice(0, 22);
  }
}

/** The shared secret: the one in the store, or a new one put there (the first hub to ask wins). */
export async function leaseSecret(store: { get(key: string): Promise<string | undefined> | string | undefined; setIfNotExists(key: string, value: string, ttl?: number): Promise<boolean> | boolean }): Promise<string> {
  const kept = await store.get(LEASE_SECRET_KEY);
  if (kept !== undefined && kept.length >= 22) return kept;
  await store.setIfNotExists(LEASE_SECRET_KEY, randomBytes(32).toString('base64url'));
  const now = await store.get(LEASE_SECRET_KEY);
  if (now === undefined) throw new Error('the lease secret could not be kept');
  return now;
}
