/**
 * The HTTP front's handover readiness gate and its socket controls: counting and closing browser sockets, closing one
 * browser socket or one system link from the server side, and reading whether it drains.
 */
import { server, spec, type WsConn } from '@ayepi/core';
import { afterEach, describe, expect, it } from 'vitest';
import { HttpFront, type Health } from './http.ts';
import { memoryLog } from '../testing.ts';

const fronts: HttpFront[] = [];
afterEach(async () => { for (const front of fronts.splice(0)) { await front.close(); } });

/** A front over empty apps, keeping each socket connection its browser and link apps open. */
async function start(health: Health) {
  const web = server(spec({ endpoints: {} }), []);
  const link = server(spec({ endpoints: {} }), []);
  const opened: { browser: WsConn[]; link: WsConn[] } = { browser: [], link: [] };
  for (const [app, list] of [[web, opened.browser], [link, opened.link]] as const) {
    const open = app.ws.open.bind(app.ws);
    app.ws.open = (send, request) => { const conn = open(send, request); list.push(conn); return conn; };
  }
  let closeLink: ((conn: WsConn, code: number, reason: string) => void) | undefined;
  const front = new HttpFront({
    web, link, files: [], heartbeat: 60_000, mcp: { fetch: () => Promise.resolve(new Response('')) }, tokenMargin: 0, clock: Date.now, log: memoryLog().log,
    maxMessage: { browser: 1_000_000, link: 1_000_000 }, health, tokenExpiry: () => undefined,
    linkGate: { admit: () => Promise.resolve(true), bind: (close) => { closeLink = close; } },
  });
  fronts.push(front);
  const port = await front.listen(0, '127.0.0.1');
  return { front, opened, closeLink, http: `http://127.0.0.1:${String(port)}`, ws: `ws://127.0.0.1:${String(port)}` };
}

/** A socket once open, and a promise of the code it closes with. */
async function connect(url: string): Promise<{ socket: WebSocket; closed: Promise<{ code: number; reason: string }> }> {
  const socket = new WebSocket(url);
  const closed = new Promise<{ code: number; reason: string }>((resolve) => { socket.onclose = (event) => { resolve({ code: event.code, reason: event.reason }); }; });
  await new Promise<void>((resolve, reject) => { socket.onopen = () => { resolve(); }; socket.onerror = () => { reject(new Error('socket failed')); }; });
  return { socket, closed };
}

/** Wait (briefly) until a condition holds. */
async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
}

describe('HttpFront handover and socket controls', () => {
  it('answers the handover gate with its items, not ready while draining or not ready', async () => {
    let ready = true;
    const items = [{ id: 'store', ok: true }, { id: 'models', ok: false, detail: 'none yet' }];
    const { front, http } = await start({ live: () => true, ready: () => ready, gate: () => Promise.resolve({ ready: true, items }) });
    const first = await fetch(`${http}/readyz?handover=1`);
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ ok: true, items });
    expect(front.draining).toBe(false);
    front.setDraining(true);
    expect(front.draining).toBe(true);
    const draining = await fetch(`${http}/readyz?handover=1`);
    expect(draining.status).toBe(503);
    expect(await draining.json()).toEqual({ ok: false, items });
    front.setDraining(false);
    ready = false;
    expect((await fetch(`${http}/readyz?handover=1`)).status).toBe(503);
    // the plain readiness check doesn't ask the gate
    expect(await (await fetch(`${http}/readyz`)).json()).toEqual({ ok: false });
    // a new certificate look is only noted, never an error
    expect(() => { front.refreshTls(); }).not.toThrow();
  });

  it('counts and closes browser sockets, closes one browser socket and one system link', async () => {
    const { front, opened, closeLink, ws } = await start({ live: () => true, ready: () => true });
    expect(front.browserCount()).toBe(0);
    const a = await connect(`${ws}/ws`);
    const b = await connect(`${ws}/ws`);
    await until(() => front.browserCount() === 2 && opened.browser.length === 2);
    expect(front.browserCount()).toBe(2);

    // one, from the server side
    const first = opened.browser[0];
    if (first === undefined) throw new Error('no browser connection');
    front.closeBrowser(first, 4001, 'just you');
    expect(await a.closed).toEqual({ code: 4001, reason: 'just you' });
    await until(() => front.browserCount() === 1);
    expect(front.browserCount()).toBe(1);
    // the rest at once
    expect(front.closeBrowsers(4002, 'everyone')).toBe(1);
    expect(await b.closed).toEqual({ code: 4002, reason: 'everyone' });

    // a system link, through the gate's close and the front's own
    const l1 = await connect(`${ws}/link`);
    const l2 = await connect(`${ws}/link`);
    await until(() => opened.link.length === 2);
    const [one, two] = opened.link;
    if (one === undefined || two === undefined || closeLink === undefined) throw new Error('no link connections');
    front.closeLink(one, 4003, 'reconnect');
    expect(await l1.closed).toEqual({ code: 4003, reason: 'reconnect' });
    closeLink(two, 4004, 'gate');
    expect(await l2.closed).toEqual({ code: 4004, reason: 'gate' });
  });
});
