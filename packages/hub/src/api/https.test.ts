/**
 * The hub's https: on by default, an admin's switch wins (kept as the hub option, read back on start), the hub's own
 * certificate made on demand, given certificate files used instead, and the web API: everyone signed in reads it,
 * only an admin switches it.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mintId, type Tokens } from '@fnloom/core';
import { afterEach, describe, expect, it } from 'vitest';
import { ScryptHasher } from './hash.ts';
import { HubHttps, publicReach } from './https.ts';
import { rig, severalPeople, testSettings, webRig } from './testing/rig.ts';
import { makeAuthority, makeHubCertificate, TlsFolder } from './tls.ts';

const dirs: string[] = [];
const scratch = (): string => { const dir = mkdtempSync(join(tmpdir(), 'harness-https-')); dirs.push(dir); return dir; };
afterEach(() => { for (const dir of dirs.splice(0)) { rmSync(dir, { recursive: true, force: true }); } });
const folder = (): TlsFolder => new TlsFolder(scratch(), { host: 'studio', addresses: () => ['192.168.1.20', '100.64.0.10'] });

describe('the hub https service', () => {
  it('is on by default with its own certificate, lists a link per address, and keeps an admin\'s switch', async () => {
    const r = await rig();
    const https = new HubHttps({ store: r.store, folder: folder(), on: true, hubUrl: 'http://localhost:4300', clock: () => r.now });
    await https.load();
    https.listening(4300);
    expect(https.enabled()).toBe(true);
    expect(https.authority()).toBeUndefined();
    const material = https.material();
    expect(material?.cert).toContain('BEGIN CERTIFICATE');
    expect(https.view()).toMatchObject({ on: true, source: 'own', host: 'studio', links: ['https://192.168.1.20:4300/', 'https://100.64.0.10:4300/'] });
    expect(https.view()).toMatchObject({ fingerprint: https.authority()?.fingerprint, authorityName: 'Harness on studio' });

    const admin = mintId('actor');
    expect(await https.set(false, admin)).toMatchObject({ on: false, links: [], setBy: admin, updatedAt: r.now });
    expect(https.enabled()).toBe(false);
    // a restart reads the choice back
    const again = new HubHttps({ store: r.store, folder: folder(), on: true, hubUrl: 'http://localhost:4300', clock: () => r.now });
    await again.load();
    expect(again.enabled()).toBe(false);
  });

  it('links the front door\'s port, not the private port the hub listens on behind it (fnloom start, the desktop app)', async () => {
    const r = await rig();
    // `fnloom start --port 4420`: the door owns 4420 on every address, the hub listens on 127.0.0.1:63718
    const reach = publicReach({ host: '127.0.0.1', port: 4420, listenPort: 63718, doorHost: '0.0.0.0' });
    expect(reach).toEqual({ publicPort: 4420, thisComputerOnly: false });
    const https = new HubHttps({ store: r.store, folder: folder(), on: true, hubUrl: 'http://192.168.1.20:4420', clock: () => r.now, ...reach });
    https.listening(63718);
    expect(https.view().links).toEqual(['https://192.168.1.20:4420/', 'https://100.64.0.10:4420/']);
    expect(https.view().thisComputerOnly).toBeUndefined();
    // a hub run on its own keeps its own port
    expect(publicReach({ host: '0.0.0.0', port: 4300, listenPort: undefined, doorHost: '' })).toEqual({ thisComputerOnly: false });
  });

  it('lists no link when the hub, or its front door, answers this computer only', async () => {
    const r = await rig();
    for (const reach of [
      publicReach({ host: '127.0.0.1', port: 4420, listenPort: 63718, doorHost: '127.0.0.1' }),
      publicReach({ host: '127.0.0.1', port: 4300, listenPort: undefined, doorHost: '' }),
    ]) {
      expect(reach.thisComputerOnly).toBe(true);
      const https = new HubHttps({ store: r.store, folder: folder(), on: true, hubUrl: 'http://localhost:4420', clock: () => r.now, ...reach });
      https.listening(4420);
      expect(https.view()).toMatchObject({ on: true, links: [], thisComputerOnly: true });
    }
  });

  it('uses given certificate files instead, links their names, and offers no authority of its own', async () => {
    const r = await rig();
    const dir = scratch();
    const ca = makeAuthority('studio');
    const pair = makeHubCertificate(ca, { ips: ['100.64.0.10'], names: ['studio'] });
    writeFileSync(join(dir, 'cert.pem'), pair.cert);
    writeFileSync(join(dir, 'key.pem'), pair.key);
    const errors: unknown[] = [];
    const https = new HubHttps({
      store: r.store, folder: folder(), on: true, hubUrl: 'https://studio.example.ts.net', clock: () => r.now,
      files: { cert: join(dir, 'cert.pem'), key: join(dir, 'key.pem') }, onError: (error) => { errors.push(error); },
    });
    https.listening(443);
    expect(https.material()).toEqual(pair);
    expect(https.authority()).toBeUndefined();
    expect(https.view()).toMatchObject({ source: 'files', links: ['https://studio.example.ts.net/', 'https://studio/', 'https://100.64.0.10/'] });
    expect(https.view().fingerprint).toBeUndefined();
    rmSync(join(dir, 'cert.pem'));
    expect(https.material()).toBeUndefined();
    expect(errors).toHaveLength(1);
  });
});

describe('the https endpoints', () => {
  it('let everyone signed in read https and only an admin switch it', async () => {
    const r = await rig({}, testSettings(), { capabilities: severalPeople() });
    const web = await webRig(r);
    const admin = web.as(await web.admin());
    const id = mintId('actor');
    await r.store.table('actors').insert({ id, kind: 'user', name: 'Mem', about: '', email: 'mem@example.com', role: 'member', createdAt: 1, disabled: false });
    await r.store.table('credentials').insert({ user: id, kind: 'password', secretHash: await new ScryptHasher(10).hash('member password'), createdAt: 1 });
    const member: Tokens = await web.client.call('signIn', { email: 'mem@example.com', password: 'member password' });

    expect(await web.client.call('https', {}, web.as(member))).toMatchObject({ on: true, source: 'own' });
    await expect(web.client.call('setHttps', { on: false }, web.as(member))).rejects.toMatchObject({ status: 403 });
    expect(await web.client.call('setHttps', { on: false }, admin)).toMatchObject({ on: false, links: [] });
    expect(await r.store.table('hubOptions').get('https')).toMatchObject({ key: 'https', value: false });
  });
});
