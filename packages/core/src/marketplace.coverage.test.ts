/**
 * Package signatures from the marketplace: signed and checked against a list of keys, where a signature or key that
 * isn't base64url of the right length never passes and a key that doesn't read is skipped.
 */
import { describe, expect, it } from 'vitest';
import { importMarketplaceKey, sha256Of, signPackage, verifyPackage, type SignedPackage } from './marketplace.ts';

async function keyPair(): Promise<{ readonly privateKey: CryptoKey; readonly publicKey: string }> {
  const keys = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  if (!('privateKey' in keys)) throw new Error('not a key pair');
  return { privateKey: keys.privateKey, publicKey: Buffer.from(await crypto.subtle.exportKey('raw', keys.publicKey)).toString('base64url') };
}

const pkg = async (): Promise<SignedPackage> => {
  const bytes = new TextEncoder().encode('a zip');
  return { name: 'notes', version: '1.0.0', sha256: await sha256Of(bytes), size: bytes.length };
};

describe('package signatures', () => {
  it('pass with any one of the keys, skipping keys that do not read', async () => {
    const [mine, other] = [await keyPair(), await keyPair()];
    const signed = await pkg();
    const signature = await signPackage(signed, mine.privateKey);
    expect(await verifyPackage(signed, signature, ['not a key', '@@@', other.publicKey, mine.publicKey])).toBe(true);
    expect(await verifyPackage(signed, signature, [other.publicKey])).toBe(false);
    expect(await verifyPackage({ ...signed, size: signed.size + 1 }, signature, [mine.publicKey])).toBe(false);
  });

  it('never pass with a signature that is not 64 bytes of base64url', async () => {
    const mine = await keyPair();
    const signed = await pkg();
    expect(await verifyPackage(signed, 'AAAA', [mine.publicKey])).toBe(false);
    expect(await verifyPackage(signed, 'not*base64', [mine.publicKey])).toBe(false);
    // one character is no whole byte
    expect(await verifyPackage(signed, 'A', [mine.publicKey])).toBe(false);
  });

  it('import only a 32-byte key', async () => {
    const mine = await keyPair();
    expect((await importMarketplaceKey(mine.publicKey)).usages).toEqual(['verify']);
    await expect(importMarketplaceKey('AAAA')).rejects.toThrow('a marketplace key is 32 bytes of base64url (an Ed25519 public key)');
  });

  it('hash bytes as hex SHA-256', async () => {
    expect(await sha256Of(new TextEncoder().encode('abc'))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
});
