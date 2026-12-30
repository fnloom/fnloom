/**
 * Compression on the real hub: the API's JSON and systems' client builds go brotli to a browser that takes it (gzip to
 * one that only takes gzip, as every browser on plain http), and the web app's files come from the copies its build
 * compressed. The client builds are the real systems', built with the shared modules taken from the chat, so each
 * carries only its own code.
 */
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { ChatCapabilities } from '@fnloom/core';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import type { SignedIn } from '../scripts/hub-client.ts';
import { admin, settle } from './kit.ts';

/** An answer as its bytes came over the wire, before any decoding. */
interface Raw { readonly status: number; readonly headers: IncomingHttpHeaders; readonly body: Buffer }

/** A request whose answer is read as the raw bytes (fetch would undo the compression). */
function raw(url: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Raw> {
  const send = url.startsWith('https:') ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const req = send(url, { method: options.method ?? 'GET', headers: options.headers ?? {}, rejectUnauthorized: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => { chunks.push(chunk); });
      res.on('end', () => { resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }); });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(options.body);
  });
}

/** An answer's bytes, decoded as its `content-encoding` says. */
function decoded(answer: Raw): Buffer {
  const encoding = answer.headers['content-encoding'];
  return encoding === 'br' ? brotliDecompressSync(answer.body) : encoding === 'gzip' ? gunzipSync(answer.body) : answer.body;
}

let me: SignedIn;
let url: string;

describe('compression', () => {
  beforeAll(async () => {
    me = await admin();
    url = inject('e2eHub').url;
    await settle(me);
  });

  afterAll(() => { me.close(); });

  /** The chat's capabilities, raw, taking these encodings. */
  const capabilities = (acceptEncoding?: string): Promise<Raw> => raw(`${url}/api/capabilities`, {
    method: 'POST', body: '{}',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${me.tokens.access}`, ...(acceptEncoding === undefined ? {} : { 'accept-encoding': acceptEncoding }) },
  });

  it('sends the API\'s JSON brotli, or gzip, to a browser that takes it, and plain to one that does not', async () => {
    const br = await capabilities('gzip, deflate, br');
    expect(br.status).toBe(200);
    expect(br.headers['content-encoding']).toBe('br');
    expect(br.headers.vary).toMatch(/Accept-Encoding/i);
    const caps = ChatCapabilities.parse(JSON.parse(decoded(br).toString('utf8')));
    const gz = await capabilities('gzip, deflate');
    expect(gz.headers['content-encoding']).toBe('gzip');
    expect(ChatCapabilities.parse(JSON.parse(decoded(gz).toString('utf8'))).clients).toEqual(caps.clients);
    const plain = await capabilities();
    expect(plain.headers['content-encoding']).toBeUndefined();
    expect(br.body.length).toBeLessThan(plain.body.length / 2);
  });

  it('sends systems\' client builds compressed, each carrying only its own code', async () => {
    const caps = ChatCapabilities.parse(JSON.parse(decoded(await capabilities('br')).toString('utf8')));
    expect(caps.clients.length).toBeGreaterThan(0);
    for (const client of caps.clients) {
      const build = await raw(new URL(client.url, url).toString(), { headers: { 'accept-encoding': 'gzip, br' } });
      expect(build.status, client.system).toBe(200);
      expect(build.headers['content-encoding'], client.system).toBe('br');
      const code = decoded(build).toString('utf8');
      // zod and the contracts come from the chat (`SHARED_IMPORTS`): their messages are never in a build
      expect(code, client.system).not.toContain('Too big: expected');
      expect(code, client.system).toMatch(/Symbol\.for\(["']harness\.shared["']\)/);
    }
  });

  it('serves the web app\'s page and scripts compressed, the scripts from the build\'s own copies', async () => {
    const page = await raw(`${url}/`, { headers: { 'accept-encoding': 'br' } });
    expect(page.status).toBe(200);
    const html = decoded(page).toString('utf8');
    const script = /<script[^>]+src="(\/assets\/[^"]+\.js)"/.exec(html)?.[1];
    // a stack started without a web build serves no app; the hub's own tests cover the route then
    if (script === undefined) return;
    expect(page.headers['content-encoding']).toBe('br');
    const br = await raw(`${url}${script}`, { headers: { 'accept-encoding': 'br' } });
    expect(br.headers['content-encoding']).toBe('br');
    expect(Number(br.headers['content-length'])).toBe(br.body.length);
    const gz = await raw(`${url}${script}`, { headers: { 'accept-encoding': 'gzip' } });
    expect(gz.headers['content-encoding']).toBe('gzip');
    const plain = await raw(`${url}${script}`);
    expect(plain.headers['content-encoding']).toBeUndefined();
    expect(decoded(br)).toEqual(plain.body);
    expect(decoded(gz)).toEqual(plain.body);
  });
});
