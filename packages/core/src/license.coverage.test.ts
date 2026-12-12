/**
 * Licenses, revocation lists and releases at their edges: PEM keys, text that isn't base64url, keys that can't verify,
 * signed payloads that don't read, and every comparator `versionInRange` knows.
 */
import { describe, expect, it } from 'vitest';
import {
  exportLicenseKey, importLicenseKey, peekLicense, signRelease, verifyLicense, verifyRelease, verifyRevocationList, versionInRange,
} from './license.ts';

const NOW = Date.parse('2026-12-02T00:00:00Z');

async function keyPair(): Promise<CryptoKeyPair> {
  const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  if (!('privateKey' in pair)) throw new Error('not a key pair');
  return pair;
}

const b64url = (text: string): string => Buffer.from(text).toString('base64url');

/** Sign `<prefix>.<body>` as the issuer would, whatever the body holds. */
async function signRaw(prefix: string, body: string, privateKey: CryptoKey): Promise<string> {
  const signature = new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, privateKey, new TextEncoder().encode(`${prefix}.${body}`)));
  return `${prefix}.${body}.${Buffer.from(signature).toString('base64url')}`;
}

async function pem(publicKey: CryptoKey): Promise<string> {
  const der = Buffer.from(await crypto.subtle.exportKey('spki', publicKey)).toString('base64');
  return `-----BEGIN PUBLIC KEY-----\n${der.replace(/(.{64})/g, '$1\n')}\n-----END PUBLIC KEY-----\n`;
}

describe('license keys', () => {
  it('reads an SPKI PEM public key, and refuses a PEM block that is not base64', async () => {
    const pair = await keyPair();
    const key = await importLicenseKey(await pem(pair.publicKey));
    expect(key.algorithm.name).toBe('Ed25519');
    expect(key.usages).toEqual(['verify']);
    expect(await exportLicenseKey(pair.publicKey)).toHaveLength(43);
    await expect(importLicenseKey('-----BEGIN PUBLIC KEY-----\n!!not*base64!!\n-----END PUBLIC KEY-----')).rejects.toThrow(/not a PEM public key/);
  });

  it('checks a license with a PEM key', async () => {
    const pair = await keyPair();
    const token = await signRaw('fl1', b64url(JSON.stringify({ customer: 'A', seats: 1, capabilities: [], issued: '2026-12-01T00:00:00Z', expires: '2027-12-01T00:00:00Z' })), pair.privateKey);
    expect(await verifyLicense(token, await pem(pair.publicKey), NOW)).toMatchObject({ ok: true, license: { customer: 'A' } });
  });
});

describe('verifyLicense at its edges', () => {
  it('says a license whose parts are not base64url is malformed', async () => {
    const pair = await keyPair();
    expect(await verifyLicense('fl1.@@@.AAAA', pair.publicKey, NOW)).toEqual({ ok: false, reason: 'malformed', problem: 'the license is not base64url' });
    expect(await verifyLicense('fl1.AAAA.a*b', pair.publicKey, NOW)).toMatchObject({ reason: 'malformed' });
  });

  it('says a key that cannot verify did not sign it', async () => {
    const pair = await keyPair();
    const token = await signRaw('fl1', b64url('{}'), pair.privateKey);
    // a private key has no verify use: verifying throws, which reads as a bad signature
    expect(await verifyLicense(token, pair.privateKey, NOW)).toMatchObject({ ok: false, reason: 'bad-signature' });
  });

  it('says a signed payload that is not a license is malformed, with why', async () => {
    const pair = await keyPair();
    const notJson = await signRaw('fl1', b64url('not json'), pair.privateKey);
    const check = await verifyLicense(notJson, pair.publicKey, NOW);
    expect(check).toMatchObject({ ok: false, reason: 'malformed' });
    expect(check.ok ? '' : check.problem).toMatch(/^the license's payload doesn't read: /);
    const wrongShape = await signRaw('fl1', b64url(JSON.stringify({ customer: 'A' })), pair.privateKey);
    expect(await verifyLicense(wrongShape, pair.publicKey, NOW)).toMatchObject({ ok: false, reason: 'malformed' });
  });

});

describe('peekLicense at its edges', () => {
  it('peeks nothing from a body that is not base64url or not JSON', () => {
    expect(peekLicense('fl1.$$$.x')).toBeUndefined();
    expect(peekLicense(`fl1.${b64url('{not json')}.x`)).toBeUndefined();
    expect(peekLicense(`fl1.${b64url(JSON.stringify({ customer: 'A' }))}.x`)).toBeUndefined();
    expect(peekLicense(`rv1.${b64url('{}')}.x`)).toBeUndefined();
  });
});

describe('verifyRevocationList at its edges', () => {
  it('refuses the wrong prefix, text that is not base64url, and a key that does not read', async () => {
    const pair = await keyPair();
    expect(await verifyRevocationList('fl1.AAAA.AAAA', pair.publicKey)).toEqual({ ok: false, problem: 'a revocation list is rv1.<payload>.<signature>' });
    expect(await verifyRevocationList('rv1.#.AAAA', pair.publicKey)).toEqual({ ok: false, problem: 'the list is not base64url' });
    expect(await verifyRevocationList('rv1.AAAA.AAAA', 'short')).toEqual({ ok: false, problem: 'the license key is not 32 bytes of base64 (an Ed25519 public key)' });
  });

  it('refuses a list the key cannot verify, and a signed list that does not read', async () => {
    const pair = await keyPair();
    const unreadable = await signRaw('rv1', b64url(JSON.stringify({ issued: 'yesterday', ids: [], hashes: [] })), pair.privateKey);
    expect(await verifyRevocationList(unreadable, pair.privateKey)).toEqual({ ok: false, problem: 'the list was not signed by this key' });
    expect(await verifyRevocationList(unreadable, pair.publicKey)).toEqual({ ok: false, problem: 'the list doesn\'t read' });
    const good = await signRaw('rv1', b64url(JSON.stringify({ issued: '2026-12-01T00:00:00Z', ids: ['lic_9'], hashes: [] })), pair.privateKey);
    expect(await verifyRevocationList(good, await pem(pair.publicKey))).toEqual({ ok: true, list: { issued: '2026-12-01T00:00:00Z', ids: ['lic_9'], hashes: [] } });
  });
});

describe('verifyRelease at its edges', () => {
  const fields = { version: '1.0.0', released: '2026-12-04', file: 'pro-1.0.0.tgz', sha256: 'd'.repeat(64), fnloom: '>=0.13.0' };

  it('refuses a signature that is not base64url, or a key that does not read', async () => {
    const pair = await keyPair();
    const signature = await signRelease(fields, pair.privateKey);
    expect(await verifyRelease({ ...fields, signature: '***' }, pair.publicKey)).toBe(false);
    expect(await verifyRelease({ ...fields, signature }, 'not a key')).toBe(false);
    expect(await verifyRelease({ ...fields, signature }, pair.privateKey)).toBe(false);
    expect(await verifyRelease({ ...fields, signature }, await pem(pair.publicKey))).toBe(true);
  });
});

describe('versionInRange, every comparator', () => {
  it('refuses a version or a term that is not a version', () => {
    expect(versionInRange('latest', '*')).toBe(false);
    expect(versionInRange('1.0.0', '>=one')).toBe(false);
    expect(versionInRange('1.0.0', '>=1.0.0 junk')).toBe(false);
  });

  it('compares with <=, >, = and a bare version, and takes a leading v', () => {
    expect(versionInRange('1.2.3', '<=1.2.3')).toBe(true);
    expect(versionInRange('1.2.4', '<=1.2.3')).toBe(false);
    expect(versionInRange('1.2.4', '>1.2.3')).toBe(true);
    expect(versionInRange('1.2.3', '>1.2.3')).toBe(false);
    expect(versionInRange('1.2.3', '=1.2.3')).toBe(true);
    expect(versionInRange('v1.2.3', '1.2.3')).toBe(true);
    expect(versionInRange('1.2.4', '1.2.3')).toBe(false);
  });

  it('pins a caret range on 0.0.x to that exact version', () => {
    expect(versionInRange('0.0.3', '^0.0.3')).toBe(true);
    expect(versionInRange('0.0.4', '^0.0.3')).toBe(false);
    expect(versionInRange('0.0.2', '^0.0.3')).toBe(false);
  });
});
