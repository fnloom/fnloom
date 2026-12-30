/**
 * Sealing a backup's keys with a passphrase: scrypt (N 2^15, r 8, p 1) makes a 256-bit key from the passphrase and a
 * random salt, and AES-256-GCM seals `keys.json` with it. Without the passphrase the backup's sealed secrets (the
 * Vault, provider keys) can't be opened; with a wrong one, opening fails before a restore changes anything.
 */
import { createCipheriv, createDecipheriv, randomBytes, scrypt } from 'node:crypto';
import { z } from 'zod';

/** `keys/keys.sealed.json`. */
export const SealedKeys = z.object({
  kdf: z.literal('scrypt'),
  N: z.number().int(),
  r: z.number().int(),
  p: z.number().int(),
  salt: z.string(),
  cipher: z.literal('aes-256-gcm'),
  iv: z.string(),
  tag: z.string(),
  data: z.string(),
});
export type SealedKeys = z.infer<typeof SealedKeys>;

/** A passphrase that doesn't open the keys. */
export class WrongPassphraseError extends Error {
  override readonly name = 'WrongPassphraseError';
}

const COST = { N: 2 ** 15, r: 8, p: 1 } as const;

function derive(passphrase: string, salt: Buffer, cost: { readonly N: number; readonly r: number; readonly p: number }): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(passphrase.normalize('NFC'), salt, 32, { ...cost, maxmem: 256 * cost.N * cost.r }, (error, key) => { if (error === null) resolve(key); else reject(error); });
  });
}

/** Seal bytes with a passphrase. */
export async function sealKeys(bytes: Uint8Array, passphrase: string): Promise<SealedKeys> {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = await derive(passphrase, salt, COST);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(bytes), cipher.final()]);
  return { kdf: 'scrypt', ...COST, salt: salt.toString('base64'), cipher: 'aes-256-gcm', iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') };
}

/** Open sealed bytes; throws `WrongPassphraseError` when the passphrase doesn't open them. */
export async function openKeys(sealed: SealedKeys, passphrase: string): Promise<Buffer> {
  const key = await derive(passphrase, Buffer.from(sealed.salt, 'base64'), sealed);
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(sealed.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(sealed.tag, 'base64'));
  try {
    return Buffer.concat([decipher.update(Buffer.from(sealed.data, 'base64')), decipher.final()]);
  } catch {
    throw new WrongPassphraseError('That passphrase doesn\'t open this backup\'s keys.');
  }
}
