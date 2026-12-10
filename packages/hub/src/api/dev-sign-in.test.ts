/**
 * Dev sign-in links: the switch (only when asked, never on a hub that looks like a real install), the token (a JWE
 * only this data folder's current key opens, until it expires), and the redeem route over HTTP (a normal sign-in
 * session for the link's person, again and again; refused for a person turned off, an expired, tampered, revoked or
 * other hub's link).
 */
import { createServer, type Server } from 'node:http';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mintId, Tokens } from '@fnloom/core';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  appPath, devKeyId, DEV_LINK_MAX_TTL, DEV_LINK_TTL, DEV_LOGIN_FILE, DEV_SIGN_IN_PATH, DEV_TOKEN_PROBLEMS, devLoginKey, devSignInLink, devSignInSwitch, DevSignInRoute,
  makeDevSignInToken, readDevLoginKey, readDevSignInToken, rotateDevLoginKey,
} from './dev-sign-in.ts';
import { rig, severalPeople, testSettings, webRig } from './testing/rig.ts';

const folder = (): string => mkdtempSync(join(tmpdir(), 'fnloom-devlink-'));

describe('the dev sign-in switch', () => {
  it('is off unless asked for', () => {
    expect(devSignInSwitch({ asked: false, runsOn: 'computer' })).toEqual({ on: false });
    expect(devSignInSwitch({ asked: true, runsOn: 'computer' })).toEqual({ on: true });
    expect(devSignInSwitch({ asked: true, runsOn: 'computer', nodeEnv: 'development' })).toEqual({ on: true });
  });

  it('stays off, saying why, on a release build, a server or NODE_ENV=production', () => {
    const why = (settings: Parameters<typeof devSignInSwitch>[0]): string => { const answer = devSignInSwitch(settings); return answer.on ? 'on' : answer.refused ?? 'off'; };
    expect(why({ asked: true, runsOn: 'computer', released: '2026-12-01' })).toContain('release build');
    expect(why({ asked: true, runsOn: 'server' })).toContain('server');
    expect(why({ asked: true, runsOn: 'computer', nodeEnv: 'production' })).toContain('production');
  });
});

describe('a dev sign-in token', () => {
  const now = 1_800_000_000_000;

  it('is a compact JWE (dir, A256GCM) whose claims only the key reads, and opens until it expires', () => {
    const key = devLoginKey(folder(), now);
    const { token, expiresAt } = makeDevSignInToken(key, { email: ' Ada@Example.com ', now, to: '/chat/abc' });
    expect(expiresAt).toBe(now + DEV_LINK_TTL);
    const [header = '', encryptedKey, iv = '', body = '', tag = ''] = token.split('.');
    const decoded = z.object({ alg: z.string(), enc: z.string(), kid: z.string() }).parse(JSON.parse(Buffer.from(header, 'base64url').toString('utf8')));
    expect([decoded.alg, decoded.enc, decoded.kid.startsWith(`${key.hub}.`)]).toEqual(['dir', 'A256GCM', true]);
    expect(encryptedKey).toBe('');
    expect([iv.length, tag.length]).toEqual([16, 22]);
    // encrypted, not just signed: the email isn't in it
    expect(Buffer.from(body, 'base64url').toString('latin1')).not.toContain('ada@example.com');
    const opened = readDevSignInToken(key, token, now + 1000);
    if (!('claims' in opened)) throw new Error(opened.problem);
    expect(opened.claims).toEqual({ email: 'ada@example.com', iat: now / 1000, exp: expiresAt / 1000, jti: opened.claims.jti, hub: key.hub, to: '/chat/abc' });
    expect(opened.claims.jti.length).toBeGreaterThanOrEqual(8);
    expect(readDevSignInToken(key, token, expiresAt)).toEqual({ problem: 'expired' });
  });

  it('gives each link its own id, and keeps the time it works to 1 minute .. 7 days and `to` to a path in the app', () => {
    const key = devLoginKey(folder(), now);
    const a = readDevSignInToken(key, makeDevSignInToken(key, { email: 'a@example.com', now }).token, now);
    const b = readDevSignInToken(key, makeDevSignInToken(key, { email: 'a@example.com', now }).token, now);
    expect('claims' in a && 'claims' in b && a.claims.jti !== b.claims.jti).toBe(true);
    expect(makeDevSignInToken(key, { email: 'a@example.com', now, ttl: DEV_LINK_MAX_TTL }).expiresAt).toBe(now + DEV_LINK_MAX_TTL);
    expect(() => makeDevSignInToken(key, { email: 'a@example.com', now, ttl: DEV_LINK_MAX_TTL + 1000 })).toThrow(/7 days/);
    expect(() => makeDevSignInToken(key, { email: 'a@example.com', now, to: 'https://evil.example' })).toThrow(/path in the app/);
    expect([appPath('/inbox'), appPath('//evil.example'), appPath('/\\evil'), appPath('')]).toEqual(['/inbox', undefined, undefined, undefined]);
  });

  it('is refused by another data folder (another hub), once tampered with, and once the key is rotated', () => {
    const data = folder();
    const key = devLoginKey(data, now);
    const { token } = makeDevSignInToken(key, { email: 'a@example.com', now });
    expect(readDevSignInToken(devLoginKey(folder(), now), token, now)).toEqual({ problem: 'other-hub' });
    const parts = token.split('.');
    const body = Buffer.from(parts[3] ?? '', 'base64url');
    body[0] = (body[0] ?? 0) ^ 1;
    expect(readDevSignInToken(key, [parts[0], parts[1], parts[2], body.toString('base64url'), parts[4]].join('.'), now)).toEqual({ problem: 'tampered' });
    // the header is bound to the ciphertext too
    const header = Buffer.from(JSON.stringify({ alg: 'dir', enc: 'A256GCM', kid: `${key.hub}.${devKeyId(key.key)}` }));
    expect(readDevSignInToken(key, [header.toString('base64url'), ...parts.slice(1)].join('.'), now)).toEqual({ problem: 'tampered' });
    expect(readDevSignInToken(key, 'not.a.token', now)).toEqual({ problem: 'malformed' });
    const rotated = rotateDevLoginKey(data, now);
    expect(rotated.hub).toBe(key.hub);
    expect(readDevSignInToken(rotated, token, now)).toEqual({ problem: 'revoked' });
    expect(readDevLoginKey(data)).toEqual(rotated);
  });

  it('keeps its key in the data folder, made once', () => {
    const data = folder();
    const key = devLoginKey(data, now);
    expect(devLoginKey(data, now + 5)).toEqual(key);
    expect(JSON.parse(readFileSync(join(data, DEV_LOGIN_FILE), 'utf8'))).toEqual(key);
  });

  it('goes in the sign-in page\'s fragment, never its query', () => {
    expect(devSignInLink('http://192.168.1.2:4300', 'a.b')).toBe('http://192.168.1.2:4300/sign-in#dev=a.b');
  });
});

const Redeemed = z.object({ tokens: Tokens, to: z.string().optional() });

describe('redeeming a dev sign-in link', () => {
  let server: Server | undefined;
  afterEach(async () => { await new Promise<void>((resolve) => { if (server === undefined) resolve(); else server.close(() => { resolve(); }); }); server = undefined; });

  /** A rig's hub behind a plain HTTP server: the route when `on`, else nothing (404). */
  async function serve(on: boolean) {
    const r = await rig({}, testSettings(), { capabilities: severalPeople() });
    const web = await webRig(r);
    const admin = await web.admin();
    const data = folder();
    const route = new DevSignInRoute({ data, store: r.store, auth: r.api.auth, clock: () => r.now, log: r.hub.log });
    server = createServer((req, res) => {
      void (async () => {
        const path = new URL(req.url ?? '/', 'http://hub').pathname;
        if (on && await route.serve(req, res, path)) return;
        res.writeHead(404).end('not found');
      })();
    });
    await new Promise<void>((resolve) => { server?.listen(0, '127.0.0.1', () => { resolve(); }); });
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    const post = async (token: string) => {
      const response = await fetch(`http://127.0.0.1:${String(port)}${DEV_SIGN_IN_PATH}`, { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': 'Dev browser' }, body: JSON.stringify({ token }) });
      const body: unknown = await response.json().catch(() => undefined);
      return { status: response.status, body };
    };
    const link = (email: string, extra: { ttl?: number; to?: string } = {}) => makeDevSignInToken(devLoginKey(data), { email, now: r.now, ...extra }).token;
    return { r, web, admin, data, post, link };
  }

  it('signs the person in with a normal session, as often as the link is used, and says where to go', async () => {
    const { r, web, admin, post, link } = await serve(true);
    const token = link('ADMIN@example.com', { to: '/inbox' });
    for (const _ of [1, 2]) {
      const answer = await post(token);
      expect(answer.status).toBe(200);
      const redeemed = Redeemed.parse(answer.body);
      expect(redeemed.to).toBe('/inbox');
      expect(redeemed.tokens.user.id).toBe(admin.user.id);
      expect(await web.client.call('me', web.as(redeemed.tokens))).toMatchObject({ id: admin.user.id });
    }
    const sessions = await r.store.table('authSessions').find({ where: { user: admin.user.id }, limit: 10 });
    expect(sessions.items.filter((s) => s.device === 'Dev browser')).toHaveLength(2);
    expect(r.records.some((record) => record.msg === 'auth.signed-in' && JSON.stringify(record).includes('dev-link'))).toBe(true);
  });

  it('does not exist while dev sign-in links are off', async () => {
    const { post, link } = await serve(false);
    expect((await post(link('admin@example.com'))).status).toBe(404);
  });

  it('refuses an expired link, another hub\'s, a tampered one, and every link once the key is rotated', async () => {
    const { r, data, post, link } = await serve(true);
    const old = link('admin@example.com', { ttl: 60_000 });
    r.now += 61_000;
    expect(await post(old)).toEqual({ status: 401, body: { problem: 'expired', reason: DEV_TOKEN_PROBLEMS.expired } });

    const elsewhere = makeDevSignInToken(devLoginKey(folder()), { email: 'admin@example.com', now: r.now }).token;
    expect(await post(elsewhere)).toEqual({ status: 401, body: { problem: 'other-hub', reason: DEV_TOKEN_PROBLEMS['other-hub'] } });

    const good = link('admin@example.com');
    expect((await post(good)).status).toBe(200);
    expect(await post(`${good.slice(0, -4)}AAAA`)).toMatchObject({ status: 401, body: { problem: 'tampered' } });
    expect(await post('rubbish')).toMatchObject({ status: 401, body: { problem: 'malformed' } });

    rotateDevLoginKey(data);
    expect(await post(good)).toMatchObject({ status: 401, body: { problem: 'revoked' } });
    expect((await post(link('admin@example.com'))).status).toBe(200);
  });

  it('refuses a person turned off, and an email no one on the hub has', async () => {
    const { r, post, link } = await serve(true);
    const id = mintId('actor');
    await r.store.table('actors').insert({ id, kind: 'user', name: 'Mem', about: '', email: 'mem@example.com', role: 'member', createdAt: 1, disabled: false });
    expect((await post(link('mem@example.com'))).status).toBe(200);
    await r.store.table('actors').update(id, { disabled: true });
    expect(await post(link('mem@example.com'))).toMatchObject({ status: 401, body: { problem: 'refused' } });
    expect(await post(link('nobody@example.com'))).toMatchObject({ status: 401, body: { problem: 'no-person' } });
  });
});
