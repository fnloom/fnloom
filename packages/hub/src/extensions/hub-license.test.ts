/**
 * Settings › License on the hub: entering a license (checked against the trusted issuers), the license reaching an
 * extension (its own setting wins), the issuer's list of licenses taken back (checked at most daily, sending nothing,
 * failing open), and installing a package the issuer signed (only one whose signature and SHA-256 check out, that the
 * license covers and that runs on this fnloom), then loading it at start.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exportLicenseKey, PERSONAL_CAPABILITIES, signLicense, signRelease, signRevocationList, type LicensePayload } from '@fnloom/core';
import { afterEach, describe, expect, it } from 'vitest';
import { memoryLog } from '../testing.ts';
import { packTarGz } from '../updates/tar.ts';
import { HubLicense, licenseHash, REVOCATION_EVERY, type LicenseFetch } from './hub-license.ts';
import { loadExtensions, prepareExtensions, type EnteredLicenses } from './load.ts';
import { recorded, testExtension } from './test-fixtures/test-extension.ts';

const NOW = Date.parse('2026-12-04T00:00:00Z');
const DAY = 86_400_000;

async function issuer() {
  const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  if (!('privateKey' in pair)) throw new Error('not a key pair');
  const publicKey = await exportLicenseKey(pair.publicKey);
  return {
    publicKey, privateKey: pair.privateKey,
    license: (payload: Partial<LicensePayload> & Record<string, unknown> = {}) => signLicense({
      customer: 'Small Team', seats: 10, capabilities: ['audit.export'], issued: '2026-12-01T00:00:00Z', expires: '9999-12-31T23:59:59Z', ...payload,
    }, pair.privateKey),
  };
}

/** A license with extra fields fnloom doesn't check (signLicense drops them, so sign by hand). */
async function proLicense(privateKey: CryptoKey, extra: Record<string, unknown>): Promise<string> {
  const payload = { customer: 'Small Team', seats: 10, capabilities: ['audit.export'], issued: '2026-12-01T00:00:00Z', expires: '9999-12-31T23:59:59Z', ...extra };
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = Buffer.from(await crypto.subtle.sign({ name: 'Ed25519' }, privateKey, new TextEncoder().encode(`fl1.${body}`))).toString('base64url');
  return `fl1.${body}.${signature}`;
}

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const tempDir = (): string => { const dir = mkdtempSync(join(tmpdir(), 'fnloom-license-')); dirs.push(dir); return dir; };

/** A fake license service: what it answers, and every request it got. */
function service(routes: Record<string, (headers: Record<string, string>) => Response>) {
  const asked: Array<{ url: string; headers: Record<string, string> }> = [];
  const fetch: LicenseFetch = (url, init) => {
    asked.push({ url, headers: init.headers });
    const path = new URL(url).pathname;
    const route = routes[path];
    return route === undefined ? Promise.reject(new Error('unreachable')) : Promise.resolve(route(init.headers));
  };
  return { fetch, asked };
}

function hubLicense(o: { data: string; keys: string; fetch?: LicenseFetch; clock?: () => number; revocations?: boolean; version?: string }) {
  return new HubLicense({
    data: o.data, service: 'https://issuer.test/api/pro', extraKeys: o.keys, revocations: o.revocations ?? true, version: o.version ?? '0.9.1', log: memoryLog().log,
    clock: o.clock ?? (() => NOW), ...(o.fetch === undefined ? {} : { fetch: o.fetch }),
  });
}

describe('entering a license', () => {
  it('keeps one a trusted issuer signed, in the data folder, and shows what it says', async () => {
    const data = tempDir();
    const { publicKey, privateKey } = await issuer();
    const place = hubLicense({ data, keys: publicKey });
    await place.load();
    const token = await proLicense(privateKey, { edition: 'pro', people: 10, updatesUntil: new Date(NOW + 20 * DAY).toISOString(), licenseId: 'lic_abcdefgh01' });
    await place.enter(`  ${token}\n`, 'usr_owner');
    expect(place.entered()).toBe(token);
    expect(JSON.parse(readFileSync(join(data, 'extensions', 'license.json'), 'utf8'))).toMatchObject({ license: token, by: 'usr_owner' });
    const view = await place.view();
    expect(view.license).toMatchObject({ customer: 'Small Team', edition: 'pro', people: 10, licenseId: 'lic_abcdefgh01', state: 'good', forever: true, updates: 'ending', text: token });
    // a new process reads it back
    const again = hubLicense({ data, keys: publicKey });
    await again.load();
    expect(again.entered()).toBe(token);
    again.remove('usr_owner');
    expect(again.entered()).toBeUndefined();
    expect(existsSync(join(data, 'extensions', 'license.json'))).toBe(false);
  });

  it('refuses text that isn’t a license, and one no trusted issuer signed', async () => {
    const place = hubLicense({ data: tempDir(), keys: (await issuer()).publicKey });
    await expect(place.enter('hello', 'usr_owner')).rejects.toThrow(/isn’t a license/);
    await expect(place.enter(await (await issuer()).license(), 'usr_owner')).rejects.toThrow(/issuer this hub trusts/);
    expect(place.entered()).toBeUndefined();
  });

  it('reaches an extension when its own setting holds none, and its own setting wins', async () => {
    const { publicKey, license } = await issuer();
    const entered = await license({ seats: 7 });
    const licenses = { entered: () => entered, revoked: () => undefined };
    const prepare = (env: Record<string, string>) => prepareExtensions([testExtension(publicKey, recorded())], { env, hubKeys: new Set(), now: NOW, log: memoryLog().log, licenses });
    const fromPlace = await prepare({});
    expect(fromPlace.capabilities.has('audit.export')).toBe(true);
    expect(fromPlace.capabilities.seats).toBe(7);
    const fromSetting = await prepare({ TEST_EXTENSION_LICENSE: await license({ seats: 40 }) });
    expect(fromSetting.capabilities.seats).toBe(40);
  });

  it('uses the entered license when the one in the extension’s own setting ended, was refused or was taken back', async () => {
    const { publicKey, license } = await issuer();
    const entered = await license({ seats: 7 });
    const expired = await license({ seats: 40, expires: '2026-12-02T00:00:00Z' });
    const forged = await (await issuer()).license({ seats: 40 });
    const takenBack = await license({ seats: 41 });
    const licenses: EnteredLicenses = { entered: () => entered, revoked: (token) => (token === takenBack ? 'refunded' : undefined) };
    const prepare = (setting: string, with_: EnteredLicenses = licenses) => prepareExtensions([testExtension(publicKey, recorded())], {
      env: { TEST_EXTENSION_LICENSE: setting }, hubKeys: new Set(), now: NOW, log: memoryLog().log, licenses: with_,
    });
    for (const setting of [expired, forged, takenBack]) {
      const ready = await prepare(setting);
      expect(ready.capabilities.has('audit.export')).toBe(true);
      expect(ready.capabilities.seats).toBe(7);
      expect(ready.capabilities.notices()).toEqual([]);
    }
    // nothing entered: the setting's problem is what the notice says
    const alone = await prepare(expired, { entered: () => undefined, revoked: () => undefined });
    expect(alone.capabilities.has('audit.export')).toBe(false);
    expect(alone.capabilities.notices().map((one) => one.text)).toEqual([expect.stringMatching(/expired/)]);
    // the entered one bad too: the setting's problem still
    const bothBad = await prepare(expired, { entered: () => forged, revoked: () => undefined });
    expect(bothBad.capabilities.notices().map((one) => one.text)).toEqual([expect.stringMatching(/expired/)]);
  });
});

describe('licenses taken back', () => {
  it('turns a license on the issuer’s signed list off, with a plain notice, and asks the issuer for nothing about the hub', async () => {
    const data = tempDir();
    const { publicKey, privateKey } = await issuer();
    const token = await proLicense(privateKey, { licenseId: 'lic_refunded01' });
    const list = await signRevocationList({ issued: new Date(NOW).toISOString(), ids: ['lic_refunded01'], hashes: [] }, privateKey);
    const issuerService = service({ '/api/pro/revoked': () => Response.json({ list }) });
    let now = NOW;
    const place = hubLicense({ data, keys: publicKey, fetch: issuerService.fetch, clock: () => now });
    await place.load();
    await place.enter(token, 'usr_owner');
    const ready = await prepareExtensions([testExtension(publicKey, recorded())], { env: {}, hubKeys: new Set(), now: NOW, log: memoryLog().log, licenses: place });
    expect(ready.capabilities.has('audit.export')).toBe(true);
    await place.checkRevocations();
    // a plain GET: no license, no id, nothing but the user agent
    expect(issuerService.asked).toEqual([{ url: 'https://issuer.test/api/pro/revoked', headers: { 'user-agent': 'fnloom-hub/0.9.1' } }]);
    await ready.refresh(NOW);
    expect(ready.capabilities.list()).toEqual([...PERSONAL_CAPABILITIES].sort());
    expect(ready.capabilities.notices().map((one) => one.text)).toEqual([expect.stringMatching(/taken back/)]);
    expect((await place.view()).license?.state).toBe('revoked');
    // at most once a day, unless asked
    await place.checkRevocations();
    expect(issuerService.asked).toHaveLength(1);
    now += REVOCATION_EVERY + 1;
    await place.checkRevocations();
    expect(issuerService.asked).toHaveLength(2);
    await place.checkRevocations(true);
    expect(issuerService.asked).toHaveLength(3);
    // kept across a restart
    const again = hubLicense({ data, keys: publicKey });
    await again.load();
    expect(again.revoked(token)).toBeDefined();
  });

  it('finds a license by the hash of its text, and keeps working when the issuer can’t be reached', async () => {
    const data = tempDir();
    const { publicKey, privateKey, license } = await issuer();
    const token = await license();
    let up = true;
    const list = await signRevocationList({ issued: new Date(NOW).toISOString(), ids: [], hashes: [licenseHash(token)] }, privateKey);
    const fetch: LicenseFetch = () => (up ? Promise.resolve(Response.json({ list })) : Promise.reject(new Error('offline')));
    let now = NOW;
    const place = hubLicense({ data, keys: publicKey, fetch, clock: () => now });
    await place.load();
    // offline from the start: nothing turns off
    up = false;
    await place.enter(token, 'usr_owner');
    await place.checkRevocations(true);
    expect(place.revoked(token)).toBeUndefined();
    expect((await place.view()).revocations).toMatchObject({ ok: false, problem: 'offline' });
    up = true;
    await place.checkRevocations(true);
    expect(place.revoked(token)).toBeDefined();
    // offline again: the last list stands
    up = false;
    now += 2 * REVOCATION_EVERY;
    await place.checkRevocations();
    expect(place.revoked(token)).toBeDefined();
  });

  it('refuses a list issued before the one it has, so an old copy can’t bring a license back', async () => {
    const data = tempDir();
    const { publicKey, privateKey, license } = await issuer();
    const token = await license();
    const newer = await signRevocationList({ issued: new Date(NOW).toISOString(), ids: [], hashes: [licenseHash(token)] }, privateKey);
    const older = await signRevocationList({ issued: new Date(NOW - DAY).toISOString(), ids: [], hashes: [] }, privateKey);
    let serve = newer;
    const place = hubLicense({ data, keys: publicKey, fetch: () => Promise.resolve(Response.json({ list: serve })) });
    await place.load();
    await place.enter(token, 'usr_owner');
    await place.checkRevocations(true);
    expect(place.revoked(token)).toBeDefined();
    serve = older;
    await place.checkRevocations(true);
    expect(place.revoked(token)).toBeDefined();
    expect((await place.view()).revocations?.ok).toBe(false);
    expect((await place.view()).revocations?.problem).toMatch(/older/);
    // and after a restart, which reads the list it kept
    const again = hubLicense({ data, keys: publicKey, fetch: () => Promise.resolve(Response.json({ list: older })) });
    await again.load();
    await again.checkRevocations(true);
    expect(again.revoked(token)).toBeDefined();
  });

  it('refuses a list no trusted issuer signed, and never checks with the check off or no license in use', async () => {
    const { publicKey, license } = await issuer();
    const forger = await issuer();
    const token = await license();
    const forged = await signRevocationList({ issued: new Date(NOW).toISOString(), ids: [], hashes: [licenseHash(token)] }, forger.privateKey);
    const issuerService = service({ '/api/pro/revoked': () => Response.json({ list: forged }) });
    const place = hubLicense({ data: tempDir(), keys: publicKey, fetch: issuerService.fetch });
    await place.load();
    await place.checkRevocations(true);
    expect(issuerService.asked).toHaveLength(0);
    await place.enter(token, 'usr_owner');
    await place.checkRevocations(true);
    expect(place.revoked(token)).toBeUndefined();
    expect((await place.view()).revocations?.ok).toBe(false);
    const off = hubLicense({ data: tempDir(), keys: publicKey, fetch: issuerService.fetch, revocations: false });
    await off.load();
    await off.enter(token, 'usr_owner');
    await off.checkRevocations(true);
    expect(issuerService.asked).toHaveLength(1);
  });
});

describe('installing what a license comes with', () => {
  /** A package: `package/package.json` naming its entry, and the entry (no imports, so it loads anywhere). */
  function packageOf(version: string, name = 'example-pro', manifest: Record<string, unknown> = {}): Buffer {
    const stage = tempDir();
    mkdirSync(join(stage, 'package', 'hub'), { recursive: true });
    writeFileSync(join(stage, 'package', 'package.json'), JSON.stringify({ name, version, fnloom: { extension: 'hub/index.mjs' }, ...manifest }));
    writeFileSync(join(stage, 'package', 'hub', 'index.mjs'), `export default { name: 'example-pro', version: '${version}' };\n`);
    return packTarGz(stage);
  }

  async function issuerWithReleases(o: { fnloom?: string } = {}) {
    const keys = await issuer();
    const token = await keys.license();
    const files = new Map<string, Buffer>();
    const releases: Array<Record<string, unknown>> = [];
    const add = async (version: string, released: string, covered: boolean, options: { sign?: boolean; fnloom?: string; damage?: boolean; manifest?: Record<string, unknown> } = {}): Promise<void> => {
      const bytes = packageOf(version, 'example-pro', options.manifest);
      const fields = { version, released, file: `example-pro-${version}.tgz`, sha256: createHash('sha256').update(bytes).digest('hex'), fnloom: options.fnloom ?? o.fnloom ?? '>=0.9.0 <0.10.0' };
      files.set(version, options.damage === true ? Buffer.concat([bytes, Buffer.from('x')]) : bytes);
      releases.push({ ...fields, covered, ...(options.sign === false ? {} : { signature: await signRelease(fields, keys.privateKey) }) });
    };
    const fetch: LicenseFetch = (url, init) => {
      const path = new URL(url).pathname;
      if (init.headers['authorization'] !== `Bearer ${token}`) return Promise.resolve(Response.json({ error: 'Send your license.' }, { status: 401 }));
      if (path === '/api/pro/releases') return Promise.resolve(Response.json({ updatesUntil: '2027-12-04', releases }));
      const version = /\/download\/(.+)$/.exec(path)?.[1];
      const bytes = version === undefined ? undefined : files.get(decodeURIComponent(version));
      return Promise.resolve(bytes === undefined ? Response.json({ error: 'There is no such release.' }, { status: 404 }) : new Response(new Uint8Array(bytes)));
    };
    return { ...keys, token, add, fetch };
  }

  it('installs the newest release the license covers that runs on this fnloom and is signed, then loads it at start', async () => {
    const data = tempDir();
    const issued = await issuerWithReleases();
    await issued.add('0.1.0', '2026-12-04', true);
    await issued.add('0.2.0', '2027-06-01', true);
    await issued.add('0.3.0', '2028-06-01', false);
    await issued.add('0.2.5', '2027-07-01', true, { fnloom: '>=0.10.0 <0.11.0' });
    await issued.add('0.2.6', '2027-07-02', true, { sign: false });
    const place = hubLicense({ data, keys: issued.publicKey, fetch: issued.fetch });
    await place.load();
    await expect(place.releases()).rejects.toThrow(/Enter a license first/);
    await place.enter(issued.token, 'usr_owner');
    const offered = await place.releases();
    expect(offered.pick).toBe('0.2.0');
    expect(offered.releases.map((one) => [one.version, one.compatible, one.trusted])).toEqual([
      ['0.3.0', true, true], ['0.2.6', true, false], ['0.2.5', false, true], ['0.2.0', true, true], ['0.1.0', true, true],
    ]);
    await expect(place.install('0.3.0', 'usr_owner')).rejects.toThrow(/after this license’s updates ended/);
    await expect(place.install('0.2.5', 'usr_owner')).rejects.toThrow(/doesn’t run on fnloom 0.9.1/);
    await expect(place.install('0.2.6', 'usr_owner')).rejects.toThrow(/isn’t signed/);
    const installed = await place.install(undefined, 'usr_owner');
    expect(installed).toMatchObject({ name: 'example-pro', version: '0.2.0', dir: 'example-pro@0.2.0', entry: 'hub/index.mjs', fnloom: '>=0.9.0 <0.10.0' });
    expect((await place.view()).restartNeeded).toBe(true);
    // an older one replaces it in the list; the folder of the one replaced goes at the next start
    await place.install('0.1.0', 'usr_owner');
    expect(place.installed().map((one) => one.version)).toEqual(['0.1.0']);
    place.sweep();
    expect(existsSync(join(data, 'extensions', 'packages', 'example-pro@0.2.0'))).toBe(false);
    // the next start loads it
    const report: { loaded: string[]; skipped: string[] } = { loaded: [], skipped: [] };
    const next = hubLicense({ data, keys: issued.publicKey });
    await next.load();
    const packages = next.installed().map((one) => ({ name: one.name, version: one.version, ...(one.fnloom === undefined ? {} : { fnloom: one.fnloom }), entry: next.entryOf(one) }));
    const loaded = await loadExtensions('', process.cwd(), { env: {}, hubKeys: new Set(), now: NOW, log: memoryLog().log, licenses: next }, {
      packages, root: next.home, version: '0.9.1', report: { loaded: (name, version) => { report.loaded.push(`${name}@${version}`); }, skipped: (name) => { report.skipped.push(name); } },
    });
    expect(loaded.loaded.map((one) => one.extension.name)).toEqual(['example-pro']);
    expect(report.loaded).toEqual(['example-pro@0.1.0']);
    // a newer fnloom than the package runs on starts without it, and says why
    const newer = await loadExtensions('', process.cwd(), { env: {}, hubKeys: new Set(), now: NOW, log: memoryLog().log }, {
      packages, root: next.home, version: '0.10.0', report: { loaded: () => undefined, skipped: (name, why) => { report.skipped.push(`${name}: ${why}`); } },
    });
    expect(newer.loaded).toEqual([]);
    expect(report.skipped).toEqual([expect.stringMatching(/runs on fnloom >=0.9.0 <0.10.0, not 0.10.0/)]);
  });

  it('works out what the license covers itself, from the release’s signed day, whatever the issuer says', async () => {
    const issued = await issuerWithReleases();
    // the issuer's service says both are covered; the license's updates end before 0.2.0 came out
    await issued.add('0.1.0', '2026-12-04', true);
    await issued.add('0.2.0', '2027-06-01', true);
    const token = await proLicense(issued.privateKey, { edition: 'pro', updatesUntil: '2027-01-01T00:00:00Z' });
    const fetch: LicenseFetch = (url, init) => issued.fetch(url, { ...init, headers: { ...init.headers, authorization: `Bearer ${issued.token}` } });
    const place = hubLicense({ data: tempDir(), keys: issued.publicKey, fetch });
    await place.load();
    await place.enter(token, 'usr_owner');
    const offered = await place.releases();
    expect(offered.releases.map((one) => [one.version, one.covered])).toEqual([['0.2.0', false], ['0.1.0', true]]);
    expect(offered.pick).toBe('0.1.0');
    await expect(place.install('0.2.0', 'usr_owner')).rejects.toThrow(/after this license’s updates ended/);
  });

  it('refuses a download that doesn’t match what the issuer signed, and installs nothing', async () => {
    const data = tempDir();
    const issued = await issuerWithReleases();
    await issued.add('0.1.0', '2026-12-04', true, { damage: true });
    const place = hubLicense({ data, keys: issued.publicKey, fetch: issued.fetch });
    await place.load();
    await place.enter(issued.token, 'usr_owner');
    await expect(place.install(undefined, 'usr_owner')).rejects.toThrow(/doesn’t match what its issuer signed/);
    expect(place.installed()).toEqual([]);
  });

  it('refuses a signed package that is no extension, another version than signed, or whose entry is outside it, and installs nothing', async () => {
    const data = tempDir();
    const issued = await issuerWithReleases();
    // signed by the issuer, so only the unpacking's own checks stand between it and the hub importing it
    await issued.add('0.1.0', '2026-12-04', true);
    await issued.add('0.2.0', '2026-12-05', true, { manifest: { fnloom: {} } });
    await issued.add('0.3.0', '2026-12-06', true, { manifest: { version: '9.9.9' } });
    await issued.add('0.4.0', '2026-12-07', true, { manifest: { fnloom: { extension: '../outside.mjs' } } });
    await issued.add('0.5.0', '2026-12-08', true, { manifest: { fnloom: { extension: join(tempDir(), 'elsewhere.mjs') } } });
    await issued.add('0.6.0', '2026-12-09', true, { manifest: { fnloom: { extension: 'hub/missing.mjs' } } });
    const place = hubLicense({ data, keys: issued.publicKey, fetch: issued.fetch });
    await place.load();
    await place.enter(issued.token, 'usr_owner');
    await place.install('0.1.0', 'usr_owner');
    const listed = readFileSync(join(data, 'extensions', 'installed.json'), 'utf8');
    const refusals: Array<[string, string, RegExp]> = [
      ['0.2.0', 'NOT_AN_EXTENSION', /names no fnloom.extension/],
      ['0.3.0', 'WRONG_PACKAGE', /is 9.9.9, not 0.3.0/],
      ['0.4.0', 'NOT_AN_EXTENSION', /entry isn’t inside it/],
      ['0.5.0', 'NOT_AN_EXTENSION', /entry isn’t inside it/],
      ['0.6.0', 'NOT_AN_EXTENSION', /entry isn’t inside it/],
    ];
    for (const [version, code, words] of refusals) {
      const refused = await place.install(version, 'usr_owner').then(() => undefined, (error: unknown) => error);
      expect(refused, version).toMatchObject({ status: 422, code });
      expect(refused instanceof Error ? refused.message : '', version).toMatch(words);
    }
    // what was installed stays as it was, and no half-unpacked folder is left behind
    expect(readFileSync(join(data, 'extensions', 'installed.json'), 'utf8')).toBe(listed);
    expect(place.installed().map((one) => one.version)).toEqual(['0.1.0']);
    expect(readdirSync(join(data, 'extensions', 'packages'))).toEqual(['example-pro@0.1.0']);
  });

  it('says why a download failed: it couldn’t start, the issuer said why, or answered a bare status', async () => {
    const issued = await issuerWithReleases();
    await issued.add('0.1.0', '2026-12-04', true);
    let download: () => Promise<Response> = () => Promise.reject(new Error('connection reset'));
    const fetch: LicenseFetch = (url, init) => (url.includes('/download/') ? download() : issued.fetch(url, init));
    const place = hubLicense({ data: tempDir(), keys: issued.publicKey, fetch });
    await place.load();
    await place.enter(issued.token, 'usr_owner');
    await expect(place.install(undefined, 'usr_owner')).rejects.toMatchObject({ status: 502, code: 'DOWNLOAD_FAILED', message: 'The download couldn’t start: connection reset.' });
    download = () => Promise.resolve(Response.json({ error: 'Too many downloads today.' }, { status: 429 }));
    await expect(place.install('0.1.0', 'usr_owner')).rejects.toThrow('Too many downloads today.');
    download = () => Promise.resolve(new Response('<html>busy</html>', { status: 503 }));
    await expect(place.install('0.1.0', 'usr_owner')).rejects.toThrow('The download answered 503.');
    await expect(place.install('9.9.9', 'usr_owner')).rejects.toMatchObject({ code: 'NO_RELEASE', message: 'There is no release 9.9.9 for this license.' });
    expect(place.installed()).toEqual([]);
    expect((await place.view()).restartNeeded).toBe(false);
  });

  it('says why there is nothing to install', async () => {
    const issued = await issuerWithReleases({ fnloom: '>=0.10.0 <0.11.0' });
    await issued.add('0.5.0', '2027-06-01', true);
    const place = hubLicense({ data: tempDir(), keys: issued.publicKey, fetch: issued.fetch });
    await place.load();
    await place.enter(issued.token, 'usr_owner');
    expect((await place.releases()).problem).toMatch(/runs on fnloom 0.9.1/);
    const offline = hubLicense({ data: tempDir(), keys: issued.publicKey, fetch: () => Promise.reject(new Error('offline')) });
    await offline.load();
    await offline.enter(issued.token, 'usr_owner');
    expect((await offline.releases()).problem).toMatch(/couldn’t be reached/);
  });
});
