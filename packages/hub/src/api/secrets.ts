/**
 * Secrets at rest: AES-256-GCM with a key derived from the hub's secret key (`FNLOOM_SECRET_KEY`, or the generated
 * one in the keys file). A stored value is `v2.<keyId>.<iv>.<tag>.<ciphertext>` in base64url; the tag makes tampering
 * fail, and the key id (the first 8 hex characters of the key's sha-256) says which key opens it, so the hub key can be
 * rotated: with the old key in `FNLOOM_SECRET_KEY_PREVIOUS`, values sealed with it still open, and the hub re-seals every
 * one with the new key when it starts (`AesSecretVault.reseal`). Values from before key ids (`v1.<iv>.<tag>.<ct>`) are
 * opened with whichever key fits, and re-sealed the same way. Opening fails closed: no key that fits, no value.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { mintId, type ActorId, type IdRandom, type SecretId } from '@fnloom/core';
import type { HubStore } from '../store/index.ts';
import { allRows } from '../store/rows.ts';
import type { SecretVault } from './index.ts';

const ALGORITHM = 'aes-256-gcm';
const LEGACY = 'v1';
const VERSION = 'v2';
const IV_LENGTH = 12;

/** A key's id: the first 8 hex characters of its sha-256 (never the key, nor enough to find it). */
export function secretKeyId(secret: string): string {
  return createHash('sha256').update(`fnloom-key-id:${secret}`).digest('hex').slice(0, 8);
}

/** One AES key and its id. */
interface Key {
  readonly id: string;
  readonly bytes: Buffer;
}

function keyOf(secret: string): Key {
  return { id: secretKeyId(secret), bytes: createHash('sha256').update(secret).digest() };
}

function openWith(key: Key, iv: string, tag: string, body: string): string | undefined {
  try {
    const decipher = createDecipheriv(ALGORITHM, key.bytes, Buffer.from(iv, 'base64url'));
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(body, 'base64url')), decipher.final()]).toString('utf8');
  } catch {
    return undefined;
  }
}

/** Encrypts with the current key and opens with it or any previous one. Its own class so the vault and boot (keys) can share it. */
export class SecretBox {
  readonly #key: Key;
  readonly #previous: readonly Key[];

  /** `previous`: keys values may still be sealed with (`FNLOOM_SECRET_KEY_PREVIOUS`), to open and re-seal them. */
  constructor(secret: string, previous: readonly string[] = []) {
    this.#key = keyOf(secret);
    this.#previous = previous.filter((old) => old !== secret).map(keyOf);
  }

  /** The current key's id. */
  get keyId(): string {
    return this.#key.id;
  }

  seal(plain: string): string {
    const iv = randomBytes(IV_LENGTH);
    const cipher = createCipheriv(ALGORITHM, this.#key.bytes, iv);
    const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    return [VERSION, this.#key.id, ...[iv, cipher.getAuthTag(), body].map((part) => part.toString('base64url'))].join('.');
  }

  /** Whether a sealed value is sealed with the current key (nothing to re-seal). */
  current(sealed: string): boolean {
    return sealed.startsWith(`${VERSION}.${this.#key.id}.`);
  }

  /** The plain text, or undefined when no key this box has opens it, or it was changed. */
  open(sealed: string): string | undefined {
    const parts = sealed.split('.');
    if (parts[0] === VERSION) {
      const [, id, iv, tag, body, ...rest] = parts;
      if (id === undefined || iv === undefined || tag === undefined || body === undefined || rest.length > 0) return undefined;
      const key = [this.#key, ...this.#previous].find((candidate) => candidate.id === id);
      return key === undefined ? undefined : openWith(key, iv, tag, body);
    }
    if (parts[0] === LEGACY) {
      const [, iv, tag, body, ...rest] = parts;
      if (iv === undefined || tag === undefined || body === undefined || rest.length > 0) return undefined;
      for (const key of [this.#key, ...this.#previous]) {
        const plain = openWith(key, iv, tag, body);
        if (plain !== undefined) return plain;
      }
    }
    return undefined;
  }
}

/** What a re-seal did: values re-sealed with the current key, and values no key opens (left as they are). */
export interface Resealed {
  readonly resealed: number;
  readonly unopened: number;
}

/** Secrets in the hub's `secrets` table, sealed by a `SecretBox`. */
export class AesSecretVault implements SecretVault {
  readonly #store: HubStore;
  readonly #box: SecretBox;
  readonly #clock: () => number;
  readonly #random: IdRandom | undefined;

  constructor(options: { store: HubStore; box: SecretBox; clock: () => number; random?: IdRandom }) {
    this.#store = options.store;
    this.#box = options.box;
    this.#clock = options.clock;
    this.#random = options.random;
  }

  async store(input: { name: string; owner: ActorId; value: string }): Promise<SecretId> {
    const id = mintId('secret', this.#random);
    await this.#store.table('secrets').insert({ id, name: input.name, owner: input.owner, ciphertext: this.#box.seal(input.value), createdAt: this.#clock() });
    return id;
  }

  async reveal(id: SecretId): Promise<string | undefined> {
    const secret = await this.#store.table('secrets').get(id);
    return secret === undefined ? undefined : this.#box.open(secret.ciphertext);
  }

  remove(id: SecretId): Promise<boolean> {
    return this.#store.table('secrets').remove(id);
  }

  within(store: HubStore): AesSecretVault {
    return new AesSecretVault({ store, box: this.#box, clock: this.#clock, ...(this.#random === undefined ? {} : { random: this.#random }) });
  }

  /**
   * Re-seal every stored secret not sealed with the current key (after `FNLOOM_SECRET_KEY` changed, with the old key in
   * `FNLOOM_SECRET_KEY_PREVIOUS`): config secrets, connections, provider keys and vault values alike, since they share
   * the table. A value no key opens is left as it is and counted.
   */
  async reseal(): Promise<Resealed> {
    let resealed = 0;
    let unopened = 0;
    for (const row of await allRows(this.#store.table('secrets'), {})) {
      if (this.#box.current(row.ciphertext)) continue;
      const plain = this.#box.open(row.ciphertext);
      if (plain === undefined) { unopened++; continue; }
      await this.#store.table('secrets').update(row.id, { ciphertext: this.#box.seal(plain) });
      resealed++;
    }
    return { resealed, unopened };
  }
}
