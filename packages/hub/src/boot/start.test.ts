/**
 * The whole hub process on a free port: lifecycle, the HTTP front (API prefix, health, the web build with its
 * single-page fallback), browser sockets with realtime events, the link socket, and shutdown. Other modules are fakes.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { client, wsTransport } from '@ayepi/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_SIGN_IN_LIMITS, hubWebSpec, SystemName, type HubWebSpec, type OutputLine, type UserEvent } from '@fnloom/core';
import { SETUP_FILE } from '../api/auth.ts';
import { fakeModules, recordingPush, testSettings } from '../api/testing/rig.ts';
import { memoryLog } from '../testing.ts';
import type { HubSettings } from './env.ts';
import type { RunningHub } from './index.ts';
import { ensureHubActor, startHub } from './start.ts';

const dir = mkdtempSync(join(tmpdir(), 'harness-hub-'));
const lifecycle: string[] = [];
let hub: RunningHub;
const logged = memoryLog();

function settingsFor(data: string): HubSettings {
  const base = testSettings();
  const web = join(data, 'web');
  mkdirSync(join(web, 'assets'), { recursive: true });
  writeFileSync(join(web, 'index.html'), '<!doctype html><title>harness</title>');
  writeFileSync(join(web, 'assets', 'app.js'), 'export {}');
  return {
    ...base,
    hubEnv: { ...base.hubEnv, FNLOOM_DATA: data, FNLOOM_HOST: '0.0.0.0', FNLOOM_KEYS_FILE: join(data, 'keys.json'), FNLOOM_FILES_DIR: join(data, 'files'), FNLOOM_LOG_DIR: join(data, 'logs') },
    httpEnv: { ...base.httpEnv, FNLOOM_WEB_DIST: web },
    logEnv: { ...base.logEnv, FNLOOM_LOG_FILES: false },
    authEnv: { ...base.authEnv, FNLOOM_ADMIN_EMAIL: undefined, FNLOOM_ADMIN_PASSWORD: undefined },
  };
}

beforeAll(async () => {
  hub = await startHub({
    settings: settingsFor(dir), port: 0, log: logged.log, pushSender: recordingPush(),
    keyMaker: { secret: () => `secret-${Math.random().toString(36).padEnd(40, '0')}`, vapid: () => ({ publicKey: 'pub', privateKey: 'priv' }) },
    modules: fakeModules({
      catalog: { manifest: () => Promise.resolve(undefined) },
      link: {
        connections: { stopAll: () => { lifecycle.push('links.stopAll'); return Promise.resolve(); } },
        supervisor: {
          startAll: () => { lifecycle.push('supervisor.startAll'); return Promise.resolve(); },
          stopAll: () => { lifecycle.push('supervisor.stopAll'); return Promise.resolve(); },
        },
      },
    }),
  });
});

afterAll(async () => {
  await hub.stop();
  rmSync(dir, { recursive: true, force: true });
});

const api = () => client<HubWebSpec>({ baseUrl: `${hub.url}/api`, manifest: hubWebSpec, validate: hubWebSpec });

describe('a running hub', () => {
  it('starts installed systems once it is up and reports healthy', async () => {
    expect(lifecycle).toEqual(['supervisor.startAll']);
    expect(hub.port).toBeGreaterThan(0);
    const live = await fetch(`${hub.url}/healthz`);
    expect(live.status).toBe(200);
    await expect(live.json()).resolves.toEqual({ ok: true });
    expect((await fetch(`${hub.url}/readyz`)).status).toBe(200);
  });

  it('serves the web API under /api', async () => {
    await expect(api().call('setup')).resolves.toMatchObject({ needsAdmin: true, name: 'fnloom' });
    // anyone who can reach the port, without the code from the hub's log, can't make themselves the admin
    await expect(api().call('createAdmin', { email: 'mallory@example.com', name: 'M', password: 'correct horse battery', setup: 'guess' })).rejects.toMatchObject({ status: 403 });
    await expect(api().call('setup')).resolves.toMatchObject({ needsAdmin: true });
    const tokens = await api().call('createAdmin', { email: 'admin@example.com', name: 'Admin', password: 'correct horse battery', setup: readFileSync(join(dir, SETUP_FILE), 'utf8') });
    await expect(api().call('me', { headers: { authorization: `Bearer ${tokens.access}` } })).resolves.toMatchObject({ email: 'admin@example.com' });
  });

  it('refuses an /api body over FNLOOM_MAX_BODY (413 TOO_LARGE) and takes one within it', async () => {
    const max = testSettings().httpEnv.FNLOOM_MAX_BODY;
    await expect(api().call('signIn', { email: 'admin@example.com', password: 'p'.repeat(max) })).rejects.toMatchObject({ status: 413, code: 'TOO_LARGE' });
    // the connection that refused it takes the next request (`@ayepi/node` drains the unread body)
    await expect(api().call('signIn', { email: 'admin@example.com', password: 'p'.repeat(max / 2) })).rejects.toMatchObject({ status: 401 });
  });

  it('serves the web app, with the page itself for app routes', async () => {
    const page = await fetch(`${hub.url}/sessions/ses_1`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('<title>fnloom</title>');
    expect((await fetch(`${hub.url}/assets/app.js`)).headers.get('cache-control')).toContain('immutable');
    expect((await fetch(`${hub.url}/assets/none.js`)).status).toBe(404);
  });

  it('names itself as the admin sets it: the sign-in page, the tab title and the install manifest, live', async () => {
    const tokens = await api().call('signIn', { email: 'admin@example.com', password: 'correct horse battery' });
    const as = { headers: { authorization: `Bearer ${tokens.access}` } };
    await expect(api().call('setHubName', { name: 'Family Desk' }, as)).resolves.toMatchObject({ name: 'Family Desk', source: 'setting' });
    await expect(api().call('identity')).resolves.toMatchObject({ name: 'Family Desk' });
    await expect(api().call('setup')).resolves.toMatchObject({ name: 'Family Desk' });
    expect(await (await fetch(`${hub.url}/`)).text()).toContain('<title>Family Desk</title>');
    expect(await (await fetch(`${hub.url}/manifest.webmanifest`)).json()).toMatchObject({ name: 'Family Desk' });
    await expect(api().call('setHubName', { name: 'Nope' })).rejects.toBeDefined();
    await expect(api().call('setHubName', { name: null }, as)).resolves.toMatchObject({ name: 'fnloom', source: 'default' });
  });

  it('carries the web API and its events over the browser socket', async () => {
    const tokens = await api().call('signIn', { email: 'admin@example.com', password: 'correct horse battery' });
    const socket = wsTransport(`${hub.url.replace('http', 'ws')}/ws?access_token=${encodeURIComponent(tokens.access)}`, { heartbeat: false });
    const sdk = client<HubWebSpec>({ baseUrl: `${hub.url}/api`, manifest: hubWebSpec, ws: socket, prefer: 'ws' });
    try {
      await expect(sdk.call('me')).resolves.toMatchObject({ id: tokens.user.id });
      const heard = new Promise<UserEvent>((resolve) => { sdk.on('user', { user: tokens.user.id }, (event) => { resolve(event); }); });
      // The subscription travels after the socket is open; give it a moment, then announce.
      await new Promise((resolve) => setTimeout(resolve, 100));
      hub.services.bus.publish('capabilities.changed', {});
      await expect(heard).resolves.toEqual({ type: 'capabilities' });
      // a system's new output reaches the admin log tab live, only on that system's channel
      const fs = SystemName.parse('fs');
      const lines: Array<{ system: SystemName; line: OutputLine }> = [];
      const logged = new Promise<void>((resolve) => {
        for (const system of [fs, SystemName.parse('shop')]) { sdk.on('systemLog', { system }, (line) => { lines.push({ system, line }); resolve(); }); }
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      const line: OutputLine = { at: 1, stream: 'stdout', text: 'info fs.ready' };
      hub.services.bus.publish('system.output', { system: fs, line });
      await logged;
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(lines).toEqual([{ system: fs, line }]);
    } finally {
      socket.close();
    }
  });

  it('accepts system sockets on /link and refuses other upgrade paths', async () => {
    const base = hub.url.replace('http', 'ws');
    const opened = await new Promise<boolean>((resolve) => {
      const ws = new WebSocket(`${base}/link`);
      ws.onopen = () => { ws.close(); resolve(true); };
      ws.onerror = () => { resolve(false); };
    });
    expect(opened).toBe(true);
    const refused = await new Promise<boolean>((resolve) => {
      const ws = new WebSocket(`${base}/elsewhere`);
      ws.onopen = () => { ws.close(); resolve(false); };
      ws.onerror = () => { resolve(true); };
    });
    expect(refused).toBe(true);
  });

  it('puts the security headers on every response: the API, health checks, the app and unknown paths', async () => {
    for (const path of ['/api/setup', '/healthz', '/', '/assets/app.js', '/clients/fs/x/y', '/mcp/none']) {
      const res = await fetch(`${hub.url}${path}`);
      expect(res.headers.get('x-content-type-options'), path).toBe('nosniff');
      expect(res.headers.get('x-frame-options'), path).toBe('DENY');
      expect(res.headers.get('referrer-policy'), path).toBe('strict-origin-when-cross-origin');
      expect(res.headers.get('content-security-policy'), path).toContain("frame-ancestors 'none'");
    }
    expect((await fetch(`${hub.url}/`)).headers.get('content-security-policy')).toContain("script-src 'self';");
  });

  it('never runs an uploaded page or picture opened from its download link', async () => {
    const { content } = hub.services.api;
    for (const [name, mime, body] of [['page.html', 'text/html', '<script>alert(1)</script>'], ['art.svg', 'image/svg+xml', '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>']] as const) {
      const ref = await content.put(new TextEncoder().encode(body), mime);
      const link = new URL(await content.presignDownload(ref, name), hub.url);
      const res = await fetch(link);
      expect(res.status, name).toBe(200);
      const csp = res.headers.get('content-security-policy') ?? '';
      // no script source at all: default-src 'none' with no script-src
      expect(csp, name).toContain("default-src 'none'");
      expect(csp, name).not.toContain('script-src');
      expect(res.headers.get('x-content-type-options'), name).toBe('nosniff');
      expect(res.headers.get('x-frame-options'), name).toBe('SAMEORIGIN');
    }
  });

  it('counts sign-in tries per email and address: X-Forwarded-For only counts behind a trusted proxy', async () => {
    const admin = await api().call('signIn', { email: 'admin@example.com', password: 'correct horse battery' });
    const as = { headers: { authorization: `Bearer ${admin.access}` } };
    const from = (address: string) => ({ headers: { 'x-forwarded-for': address } });
    const wrong = { email: 'admin@example.com', password: 'a guess' };
    const right = { email: 'admin@example.com', password: 'correct horse battery' };
    await api().call('setSignInLimits', { ...DEFAULT_SIGN_IN_LIMITS, account: { limit: 2, window: 60_000 } }, as);
    try {
      await api().call('setProxyTrust', { proxies: 1 }, as);
      for (let i = 0; i < 2; i++) { await expect(api().call('signIn', wrong, from('203.0.113.1'))).rejects.toMatchObject({ status: 401 }); }
      // the guessing address is held off, even with the right password...
      await expect(api().call('signIn', right, from('203.0.113.1'))).rejects.toMatchObject({ status: 429 });
      // ...but the owner, from anywhere else, signs in
      await expect(api().call('signIn', right, from('198.51.100.7'))).resolves.toMatchObject({ user: { id: admin.user.id } });
      // an IPv6 /64 is one address: moving to another address in it doesn't buy more tries
      await expect(api().call('signIn', wrong, from('2001:db8:1:2::a'))).rejects.toMatchObject({ status: 401 });
      await expect(api().call('signIn', wrong, from('2001:DB8:1:2:0:0:0:b'))).rejects.toMatchObject({ status: 401 });
      await expect(api().call('signIn', right, from('2001:db8:1:2:ffff::c'))).rejects.toMatchObject({ status: 429 });
      await expect(api().call('signIn', right, from('2001:db8:1:3::1'))).resolves.toMatchObject({ user: { id: admin.user.id } });
      await api().call('setProxyTrust', { proxies: 0 }, as);
      // with no trusted proxy the header is ignored: this try counts against the socket's own address, not the held one
      await expect(api().call('signIn', wrong, from('203.0.113.1'))).rejects.toMatchObject({ status: 401 });
      // the address the hub counted is the socket's own
      expect(logged.records.filter((record) => record.msg === 'auth.sign-in.refused').at(-1)).toMatchObject({ from: '127.0.0.1' });
      await expect(api().call('signIn', right, from('203.0.113.1'))).resolves.toMatchObject({ user: { id: admin.user.id } });
    } finally {
      await api().call('setProxyTrust', { proxies: 0 }, as);
      await api().call('setSignInLimits', DEFAULT_SIGN_IN_LIMITS, as);
    }
  });

  it('wrote the one-time setup code to its data folder and logged a setup link; it no longer works', async () => {
    const code = readFileSync(join(dir, SETUP_FILE), 'utf8').trim();
    const waiting = logged.records.find((record) => record.msg === 'auth.setup.waiting');
    expect(JSON.stringify(waiting)).toContain(`/sign-in?setup=${code}`);
    const again = { email: 'second@example.com', name: 'Second', password: 'correct horse battery', setup: code };
    await expect(api().call('createAdmin', again)).rejects.toMatchObject({ status: 409 });
  });

  it('has made its own actor, once', async () => {
    const id = await ensureHubActor(hub.services.store, () => 0, 'Harness');
    await expect(ensureHubActor(hub.services.store, () => 0, 'Harness')).resolves.toBe(id);
    await expect(hub.services.store.table('actors').get(id)).resolves.toMatchObject({ kind: 'system', system: 'hub' });
  });
});

describe('stopping', () => {
  it('stops installed systems, tells links, then closes the port', async () => {
    const order: string[] = [];
    const second = await startHub({
      settings: settingsFor(mkdtempSync(join(dir, 'second-'))), port: 0, log: memoryLog().log, pushSender: recordingPush(),
      keyMaker: { secret: () => 'x'.repeat(40), vapid: () => ({ publicKey: 'pub', privateKey: 'priv' }) },
      modules: fakeModules({
        catalog: { manifest: () => Promise.resolve(undefined) },
        link: {
          connections: { stopAll: () => { order.push('links'); return Promise.resolve(); } },
          supervisor: { startAll: () => Promise.resolve(), stopAll: () => { order.push('installed'); return Promise.resolve(); } },
        },
      }),
    });
    const url = second.url;
    await second.stop();
    expect(order).toEqual(['installed', 'links']);
    await expect(fetch(`${url}/healthz`)).rejects.toThrow();
  });
});
