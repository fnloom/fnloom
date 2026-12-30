import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { endpoint, implement, server, spec } from '@ayepi/core';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { signJwt } from '@ayepi/auth/server';
import { accessTokenExpiry } from '../boot/start.ts';
import { ACCESS_TOKEN } from './auth.ts';
import { API_EPOCH, UI_VERSION_HEADER } from '@fnloom/core';
import { HttpFront } from './http.ts';
import type { CompatAdapters } from './web/compat/index.ts';
import { memoryLog } from '../testing.ts';
import { TEST_KEYS } from './testing/rig.ts';

const ping = spec({ endpoints: {
  ping: endpoint({ method: 'GET', response: z.object({ pong: z.boolean() }) }),
  greet: endpoint({ method: 'POST', body: z.object({ name: z.string() }), response: z.object({ greeting: z.string() }) }),
  big: endpoint({ method: 'GET', response: z.object({ items: z.array(z.string()) }) }),
} });

/** A list answer well over the size worth compressing. */
const BIG = { items: Array.from({ length: 400 }, (_, i) => `item number ${String(i)} of the list`) };

/** A GET as the bytes come over the wire (fetch would undo the compression). */
function rawGet(url: string, headers: Record<string, string>): Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => { chunks.push(chunk); });
      res.on('end', () => { resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }); });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}
const fronts: HttpFront[] = [];
afterEach(async () => { for (const front of fronts.splice(0)) { await front.close(); } });

async function start(options: { expiry?: number; ready?: boolean; compat?: CompatAdapters } = {}) {
  const web = server(ping, [implement(ping).handlers({ ping: () => ({ pong: true }), greet: ({ data }) => ({ greeting: `hi ${data.name}` }), big: () => BIG })]);
  const front = new HttpFront({
    web, link: server(spec({ endpoints: {} }), []), files: [], heartbeat: 60_000,
    mcp: { fetch: (request) => Promise.resolve(Response.json({ path: new URL(request.url).pathname, auth: request.headers.get('authorization') })) }, tokenMargin: 0, clock: Date.now, log: memoryLog().log,
    maxMessage: { browser: 1_000_000, link: 1_000_000 },
    health: { live: () => true, ready: () => options.ready ?? true },
    tokenExpiry: (token) => (token === 'good' && options.expiry !== undefined ? Date.now() + options.expiry : undefined),
    ...(options.compat === undefined ? {} : { compat: options.compat, ui: { version: '2.0.0', build: 'b2', apiEpoch: API_EPOCH, apiAccepts: [0, API_EPOCH] } }),
  });
  fronts.push(front);
  const port = await front.listen(0, '0.0.0.0');
  return { http: `http://127.0.0.1:${port}`, ws: `ws://127.0.0.1:${port}` };
}

describe('HttpFront', () => {
  it('translates the request and answer of an older app through its compatibility adapter, and leaves the current app alone', async () => {
    const compat: CompatAdapters = { 0: { '/greet': {
      request: (body) => ({ name: typeof body === 'object' && body !== null && 'who' in body ? String(body.who) : '' }),
      response: (body) => ({ text: typeof body === 'object' && body !== null && 'greeting' in body ? body.greeting : '' }),
    } } };
    const { http } = await start({ compat });
    const old = await fetch(`${http}/api/greet`, { method: 'POST', headers: { 'content-type': 'application/json', [UI_VERSION_HEADER]: '1.0.0;0;b1' }, body: JSON.stringify({ who: 'old app' }) });
    const oldText = await old.text();
    expect(oldText, oldText).toBe(JSON.stringify({ text: 'hi old app' }));
    const today = await fetch(`${http}/api/greet`, { method: 'POST', headers: { 'content-type': 'application/json', [UI_VERSION_HEADER]: `2.0.0;${String(API_EPOCH)};b2` }, body: JSON.stringify({ name: 'new app' }) });
    expect(await today.json()).toEqual({ greeting: 'hi new app' });
  });

  it('says it is not ready while it drains, and closes each connection after its answer', async () => {
    const { http } = await start();
    const front = fronts.at(-1);
    front?.setDraining(true);
    expect((await fetch(`${http}/readyz`)).status).toBe(503);
    const res = await fetch(`${http}/api/ping`);
    expect(res.headers.get('connection')).toBe('close');
    front?.setDraining(false);
    expect((await fetch(`${http}/readyz`)).status).toBe(200);
  });

  it('compresses the API\'s JSON for a browser that takes it, brotli before gzip, and leaves small answers alone', async () => {
    const { http } = await start();
    const br = await rawGet(`${http}/api/big`, { 'accept-encoding': 'gzip, deflate, br' });
    expect(br.status).toBe(200);
    expect(br.headers['content-encoding']).toBe('br');
    expect(br.headers.vary).toMatch(/Accept-Encoding/i);
    expect(JSON.parse(brotliDecompressSync(br.body).toString('utf8'))).toEqual(BIG);
    expect(br.body.length).toBeLessThan(JSON.stringify(BIG).length / 4);
    // plain http: browsers offer no brotli there
    const gz = await rawGet(`${http}/api/big`, { 'accept-encoding': 'gzip, deflate' });
    expect(gz.headers['content-encoding']).toBe('gzip');
    expect(JSON.parse(gunzipSync(gz.body).toString('utf8'))).toEqual(BIG);
    const plain = await rawGet(`${http}/api/big`, {});
    expect(plain.headers['content-encoding']).toBeUndefined();
    expect(JSON.parse(plain.body.toString('utf8'))).toEqual(BIG);
    const refused = await rawGet(`${http}/api/big`, { 'accept-encoding': 'br;q=0, gzip;q=0' });
    expect(refused.headers['content-encoding']).toBeUndefined();
    const small = await rawGet(`${http}/api/ping`, { 'accept-encoding': 'br' });
    expect(small.headers['content-encoding']).toBeUndefined();
    expect(JSON.parse(small.body.toString('utf8'))).toEqual({ pong: true });
  });

  it('translates an older app\'s answer from the plain JSON even when its browser takes compression', async () => {
    const compat: CompatAdapters = { 0: { '/big': { response: (body) => ({ count: typeof body === 'object' && body !== null && 'items' in body && Array.isArray(body.items) ? body.items.length : -1 }) } } };
    const { http } = await start({ compat });
    const old = await rawGet(`${http}/api/big`, { 'accept-encoding': 'br, gzip', [UI_VERSION_HEADER]: '1.0.0;0;b1' });
    expect(old.headers['content-encoding']).toBeUndefined();
    expect(JSON.parse(old.body.toString('utf8'))).toEqual({ count: 400 });
  });

  it('serves the web API under /api only', async () => {
    const { http } = await start();
    await expect((await fetch(`${http}/api/ping`)).json()).resolves.toEqual({ pong: true });
    expect((await fetch(`${http}/ping`)).status).toBe(404);
  });

  it('hands /mcp and everything under it to the hub MCPs, headers and all', async () => {
    const { http } = await start();
    await expect((await fetch(`${http}/mcp/claude`, { method: 'POST', headers: { authorization: 'Bearer hmcp_x' } })).json()).resolves.toEqual({ path: '/mcp/claude', auth: 'Bearer hmcp_x' });
    await expect((await fetch(`${http}/mcp`)).json()).resolves.toMatchObject({ path: '/mcp' });
    expect((await fetch(`${http}/mcpx`)).status).toBe(404);
  });

  it('answers health checks from the lifecycle', async () => {
    const { http } = await start({ ready: false });
    expect((await fetch(`${http}/healthz`)).status).toBe(200);
    expect((await fetch(`${http}/readyz`)).status).toBe(503);
  });

  it('closes a browser socket when its token is about to expire, and leaves one without a token open', async () => {
    const { ws } = await start({ expiry: 50 });
    const closedAfter = await new Promise<number>((resolve, reject) => {
      const opened = Date.now();
      const socket = new WebSocket(`${ws}/ws?access_token=good`);
      socket.onclose = () => { resolve(Date.now() - opened); };
      socket.onerror = () => { reject(new Error('socket failed')); };
    });
    expect(closedAfter).toBeLessThan(5_000);
    const stillOpen = await new Promise<boolean>((resolve) => {
      const socket = new WebSocket(`${ws}/ws`);
      socket.onopen = () => { setTimeout(() => { resolve(socket.readyState === WebSocket.OPEN); socket.close(); }, 150); };
      socket.onerror = () => { resolve(false); };
    });
    expect(stillOpen).toBe(true);
  });

  it('closes a browser socket at once when the token it opened with has already expired', async () => {
    const { ws } = await start({ expiry: 60_000 });
    const closedAfter = await new Promise<number>((resolve, reject) => {
      const opened = Date.now();
      const socket = new WebSocket(`${ws}/ws?access_token=expired`);
      socket.onclose = () => { resolve(Date.now() - opened); };
      socket.onerror = () => { reject(new Error('socket failed')); };
    });
    expect(closedAfter).toBeLessThan(5_000);
  });
});

describe('accessTokenExpiry', () => {
  it('reads the expiry of the hub’s own tokens only', () => {
    const { token, payload } = signJwt({ actor: 'a' }, { secret: TEST_KEYS.jwtSecret, expiresIn: 60, ...ACCESS_TOKEN });
    expect(accessTokenExpiry(token, TEST_KEYS.jwtSecret)).toBe((payload.exp ?? 0) * 1000);
    expect(accessTokenExpiry(token, 'another-secret-another-secret-0123456789')).toBeUndefined();
    expect(accessTokenExpiry('not a token', TEST_KEYS.jwtSecret)).toBeUndefined();
  });
});
