/**
 * The hub's sockets on the wire: a browser socket goes compressed (`permessage-deflate`, the window kept between
 * frames), so a chat's token stream costs a fraction of its bytes; the systems' link goes plain from this computer and
 * compressed from another.
 */
import { readFileSync } from 'node:fs';
import type { Socket } from 'node:net';
import { server, spec, type Server } from '@ayepi/core';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { z } from 'zod';
import { HttpFront, isRemoteLink } from './http.ts';
import { memoryLog } from '../testing.ts';

/** The web API's chat event, in the shape the hub sends a chat's stream (`on.session`: token, reasoning, message). */
const chat = spec({ endpoints: {}, events: {
  session: { ws: 'on.session', params: z.object({ session: z.string() }), data: z.record(z.string(), z.unknown()) },
} });

const SESSION = 'ses_01JH6Z8QW3K4M5N6P7R8S9T0VA';
const MESSAGE = 'msg_01JH6Z9AB3C4D5E6F7G8H9J0KB';

/** A representative answer: real prose cut into model-sized tokens, reasoning first, then the finished message. */
function chatStream(): Array<Record<string, unknown>> {
  const prose = readFileSync(new URL('../../../../README.md', import.meta.url), 'utf8').slice(0, 6_000);
  const tokens = prose.match(/\s?\S{1,5}|\s+/g) ?? [];
  const events: Array<Record<string, unknown>> = tokens.map((text, i) => ({ type: i < tokens.length / 5 ? 'reasoning' : 'token', message: MESSAGE, text }));
  events.push({ type: 'message', message: { id: MESSAGE, session: SESSION, role: 'assistant', text: prose, createdAt: 1_767_000_000_000 } });
  return events;
}

const fronts: HttpFront[] = [];
afterEach(async () => { for (const front of fronts.splice(0)) { await front.close(); } });

async function start() {
  const web = server(chat, []);
  const link = server(chat, []);
  const front = new HttpFront({
    web, link, files: [], heartbeat: 60_000, mcp: { fetch: () => Promise.resolve(new Response(null, { status: 404 })) },
    tokenMargin: 0, clock: Date.now, log: memoryLog().log, maxMessage: { browser: 1_000_000, link: 1_000_000 },
    health: { live: () => true, ready: () => true }, tokenExpiry: () => undefined,
  });
  fronts.push(front);
  const port = await front.listen(0, '127.0.0.1');
  return { web, link, url: `ws://127.0.0.1:${String(port)}` };
}

/** Watch the chat on a socket, have the server send the stream, and count what came over the wire. */
function watch(url: string, app: Server<typeof chat>, headers: Record<string, string> = {}): Promise<{ extensions: string; wire: number; json: number; frames: number }> {
  const events = chatStream();
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { headers });
    let wire: Socket | undefined;
    const bytesRead = (): number => wire?.bytesRead ?? 0;
    let extensions = '';
    let start = 0;
    let json = 0;
    let frames = 0;
    socket.on('upgrade', (res) => { extensions = res.headers['sec-websocket-extensions'] ?? ''; wire = res.socket; });
    socket.on('open', () => { socket.send(JSON.stringify({ id: 'w', sub: 'on.session', params: { session: SESSION } })); });
    socket.on('message', (data: Buffer) => {
      const text = data.toString('utf8');
      const frame: unknown = JSON.parse(text);
      if (typeof frame === 'object' && frame !== null && 'id' in frame && frame.id === 'w') {
        start = bytesRead();
        for (const event of events) { app.emit('session', { session: SESSION }, event); }
        return;
      }
      json += Buffer.byteLength(text);
      if (++frames === events.length) { resolve({ extensions, wire: bytesRead() - start, json, frames }); socket.close(); }
    });
    socket.on('error', reject);
  });
}

describe('HttpFront sockets', () => {
  it('compresses a browser socket: a chat stream goes out at a fraction of its JSON', async () => {
    const { web, url } = await start();
    const browser = await watch(`${url}/ws`, web);
    console.info(`browser socket: ${String(browser.frames)} frames, ${String(browser.json)} B of JSON, ${String(browser.wire)} B on the wire (${(100 * browser.wire / browser.json).toFixed(1)}%)`);
    expect(browser.extensions).toContain('permessage-deflate');
    expect(browser.wire).toBeLessThan(browser.json / 4);
  });

  it('leaves the systems’ link plain for a system on this computer', async () => {
    const { link, url } = await start();
    const systems = await watch(`${url}/link`, link);
    console.info(`link socket: ${String(systems.frames)} frames, ${String(systems.json)} B of JSON, ${String(systems.wire)} B on the wire (${(100 * systems.wire / systems.json).toFixed(1)}%)`);
    expect(systems.extensions).toBe('');
    expect(systems.wire).toBeGreaterThan(systems.json);
  });

  it('compresses the systems’ link for a system on another computer (here: passed on by a proxy)', async () => {
    const { link, url } = await start();
    const systems = await watch(`${url}/link`, link, { 'x-forwarded-for': '192.0.2.7' });
    expect(systems.extensions).toContain('permessage-deflate');
    expect(systems.wire).toBeLessThan(systems.json / 4);
  });
});

describe('isRemoteLink', () => {
  const req = (remoteAddress: string | undefined, headers: Record<string, string> = {}) => ({ socket: { remoteAddress }, headers });

  it('is false for this computer’s own addresses', () => {
    for (const address of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) { expect(isRemoteLink(req(address))).toBe(false); }
  });

  it('is true for another computer, or for one a proxy passed on', () => {
    expect(isRemoteLink(req('192.168.1.20'))).toBe(true);
    expect(isRemoteLink(req('100.64.0.3'))).toBe(true);
    expect(isRemoteLink(req('127.0.0.1', { 'x-forwarded-for': '203.0.113.5' }))).toBe(true);
    expect(isRemoteLink(req('127.0.0.1', { forwarded: 'for=203.0.113.5' }))).toBe(true);
  });
});
