/**
 * fnloom Connect's sealed box: how the relay hands a hub its tokens without being able to keep them. The hub makes a
 * one-time X25519 key pair for each sign-in and sends the relay only the public half; the relay seals the provider's
 * tokens to it and keeps only the sealed text, for minutes, until the hub claims it. Only the hub that started the
 * sign-in can open it.
 *
 *   sealed = "fc1." b64url(ephemeral public key, 32 bytes) "." b64url(iv, 12 bytes) "." b64url(ciphertext ‖ GCM tag)
 *   key    = HKDF-SHA256(X25519(ephemeral private, hub public), salt = ephemeral public ‖ hub public, info = "fnloom-connect/v1", 32 bytes)
 *   AES-256-GCM over the JSON, with additional data "fnloom-connect/v1:<provider>"
 *
 * The same code is in fnloom-site (server/src/connect/seal.ts); keep the two the same.
 */
import { createCipheriv, createDecipheriv, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, type KeyObject } from 'node:crypto';

const VERSION = 'fc1';
const INFO = 'fnloom-connect/v1';

/** A one-time key pair: the private half stays in the hub's memory, the public half (base64url, 32 bytes) goes to the relay. */
export interface SealKeys {
  readonly privateKey: KeyObject;
  readonly publicKey: string;
}

/** A fresh X25519 key pair for one sign-in. */
export function sealKeys(): SealKeys {
  const { privateKey, publicKey } = generateKeyPairSync('x25519');
  return { privateKey, publicKey: rawPublic(publicKey) };
}

/** A public key's raw 32 bytes, base64url. */
function rawPublic(key: KeyObject): string {
  const jwk = key.export({ format: 'jwk' });
  if (typeof jwk.x !== 'string') throw new Error('not an X25519 key');
  return jwk.x;
}

/** A raw base64url X25519 public key as a key object; throws when it isn't one. */
export function publicKeyOf(raw: string): KeyObject {
  if (!/^[\w-]{43}$/.test(raw)) throw new Error('The key is not an X25519 public key.');
  return createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: raw }, format: 'jwk' });
}

const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64url');
const unb64 = (text: string): Buffer => Buffer.from(text, 'base64url');

function keyFor(secret: Buffer, ephemeral: string, recipient: string): Buffer {
  return Buffer.from(hkdfSync('sha256', secret, Buffer.concat([unb64(ephemeral), unb64(recipient)]), INFO, 32));
}

/** Seal `plain` to a recipient's public key (raw base64url), bound to `provider`. */
export function seal(plain: string, recipient: string, provider: string): string {
  const to = publicKeyOf(recipient);
  const ephemeral = generateKeyPairSync('x25519');
  const ephemeralRaw = rawPublic(ephemeral.publicKey);
  const key = keyFor(diffieHellman({ privateKey: ephemeral.privateKey, publicKey: to }), ephemeralRaw, recipient);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(`${INFO}:${provider}`));
  const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final(), cipher.getAuthTag()]);
  return [VERSION, ephemeralRaw, b64(iv), b64(body)].join('.');
}

/** Open what was sealed to `keys`, for `provider`; throws when it wasn't sealed to them, for it, or was changed. */
export function open(sealed: string, keys: SealKeys, provider: string): string {
  const parts = sealed.split('.');
  const [version, ephemeralRaw, ivText, bodyText] = parts;
  if (parts.length !== 4 || version !== VERSION || ephemeralRaw === undefined || ivText === undefined || bodyText === undefined) throw new Error('Not a sealed fnloom Connect answer.');
  const key = keyFor(diffieHellman({ privateKey: keys.privateKey, publicKey: publicKeyOf(ephemeralRaw) }), ephemeralRaw, keys.publicKey);
  const iv = unb64(ivText);
  const body = unb64(bodyText);
  if (iv.length !== 12 || body.length < 16) throw new Error('Not a sealed fnloom Connect answer.');
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(Buffer.from(`${INFO}:${provider}`));
  decipher.setAuthTag(body.subarray(body.length - 16));
  return Buffer.concat([decipher.update(body.subarray(0, body.length - 16)), decipher.final()]).toString('utf8');
}
