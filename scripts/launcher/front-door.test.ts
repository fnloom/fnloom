/**
 * The launcher's front door: forwarding with a PROXY line, switching where new connections go while open ones stay,
 * holding connections through a gap, turning away one that waited too long, and holding (not dropping) a client whose
 * hub just went away.
 */
import { createServer, connect, type Server, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { FrontDoor, proxyLine } from './front-door.ts';

/** A fake hub: answers each connection with its name and the first line it got (the PROXY line). */
async function fakeHub(name: string): Promise<{ server: Server; port: number }> {
  const server = createServer((socket) => {
    let seen = '';
    socket.on('data', (chunk: Buffer) => {
      seen += chunk.toString('latin1');
      if (seen.includes('\n') && seen.includes('ping')) socket.write(`${name}|${seen.split('\r\n')[0] ?? ''}|${seen.includes('ping') ? 'ping' : ''}\n`);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  return { server, port: typeof address === 'object' && address !== null ? address.port : 0 };
}

/** Open a client to the door, send `ping`, and read one answer line. */
function ask(port: number, keep?: (socket: Socket) => void): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1');
    let got = '';
    socket.on('data', (chunk: Buffer) => {
      got += chunk.toString('latin1');
      if (got.includes('\n')) { if (keep === undefined) socket.destroy(); else keep(socket); resolve(got.trim()); }
    });
    socket.on('error', reject);
    socket.write('ping\n');
  });
}

const closers: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const close of closers.splice(0).reverse()) await close(); });

async function door(holdFor = 30_000, extra: Partial<ConstructorParameters<typeof FrontDoor>[0]> = {}): Promise<{ door: FrontDoor; port: number }> {
  const made = new FrontDoor({ host: '127.0.0.1', port: 0, log: () => undefined, holdFor, ...extra });
  const port = await made.listen();
  closers.push(() => made.close());
  return { door: made, port };
}

describe('the front door', () => {
  it('forwards a connection with a PROXY line naming the client', async () => {
    const hub = await fakeHub('a');
    closers.push(() => { hub.server.close(); });
    const { door: d, port } = await door();
    d.switch(hub.port);
    const answer = await ask(port);
    expect(answer).toMatch(/^a\|PROXY TCP4 127\.0\.0\.1 127\.0\.0\.1 \d+ \d+\|ping$/);
  });

  it('sends new connections to the new hub after a switch, and leaves open ones where they are', async () => {
    const a = await fakeHub('a');
    const b = await fakeHub('b');
    closers.push(() => { a.server.close(); b.server.close(); });
    const { door: d, port } = await door();
    d.switch(a.port);
    let open: Socket | undefined;
    expect(await ask(port, (socket) => { open = socket; })).toMatch(/^a\|/);
    expect(d.switch(b.port)).toBe(a.port);
    expect(await ask(port)).toMatch(/^b\|/);
    // the connection opened before the switch is still on a
    expect(d.counts().open[a.port]).toBe(1);
    open?.destroy();
  });

  it('holds new connections through a gap and lets them through on release', async () => {
    const hub = await fakeHub('a');
    closers.push(() => { hub.server.close(); });
    const { door: d, port } = await door();
    d.switch(hub.port);
    d.hold('9.9.9');
    const pending = ask(port);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(d.counts().waiting).toBe(1);
    d.release();
    expect(await pending).toMatch(/^a\|PROXY TCP4/);
  });

  it('turns away a page load that waited too long with the updating page, and an API call with a 503', async () => {
    const { door: d, port } = await door(300);
    d.hold('9.9.9');
    const get = (path: string): Promise<string> => new Promise((resolve) => {
      const socket = connect(port, '127.0.0.1');
      let got = '';
      socket.on('data', (chunk: Buffer) => { got += chunk.toString('utf8'); });
      socket.on('close', () => { resolve(got); });
      socket.write(`GET ${path} HTTP/1.1\r\nHost: hub\r\n\r\n`);
    });
    const page = await get('/');
    expect(page).toContain('503 Service Unavailable');
    expect(page).toContain('x-fnloom-updating: 9.9.9');
    expect(page).toContain('fnloom is updating to 9.9.9');
    const api = await get('/api/identity');
    expect(api).toContain('Retry-After: 5');
    expect(api).toContain('"code":"UPDATING"');
  });

  it('holds a client whose hub is gone until the door switches to one that is there', async () => {
    const gone = await fakeHub('gone');
    await new Promise<void>((resolve) => { gone.server.close(() => { resolve(); }); });
    const b = await fakeHub('b');
    closers.push(() => { b.server.close(); });
    const { door: d, port } = await door();
    d.switch(gone.port);
    const pending = ask(port);
    await new Promise((resolve) => setTimeout(resolve, 300));
    d.switch(b.port);
    expect(await pending).toMatch(/^b\|/);
  });

  it("sends the launcher's key on the line after the PROXY line", async () => {
    const got: string[] = [];
    const hub = createServer((socket) => { let seen = ''; socket.on('data', (chunk: Buffer) => { seen += chunk.toString('latin1'); if (seen.includes('ping')) { got.push(seen); socket.end('ok\n'); } }); });
    await new Promise<void>((resolve) => hub.listen(0, '127.0.0.1', resolve));
    closers.push(() => { hub.close(); });
    const address = hub.address();
    const { door: d, port } = await door(30_000, { proxyKey: 'k'.repeat(64) });
    d.switch(typeof address === 'object' && address !== null ? address.port : 0);
    expect(await ask(port)).toBe('ok');
    expect(got[0]?.split('\r\n').slice(1, 3)).toEqual([`FNLOOM-KEY ${'k'.repeat(64)}`, 'ping\n']);
  });

  it('keeps how many connections wait, and how much each one keeps, within bounds', async () => {
    const { door: d, port } = await door(30_000, { maxHeld: 2, maxHeldBytes: 1_000 });
    d.hold('9.9.9');
    const sockets = [connect(port, '127.0.0.1'), connect(port, '127.0.0.1')];
    for (const socket of sockets) { socket.on('error', () => undefined); closers.push(() => { socket.destroy(); }); }
    // one of them sends far more than the door keeps while it waits
    sockets[0]?.write(Buffer.alloc(200_000, 120));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(d.counts().waiting).toBe(2);
    expect(d.counts().heldBytes).toBeLessThan(200_000);
    // a third is turned away at once
    const third = connect(port, '127.0.0.1');
    third.on('error', () => undefined);
    await new Promise<void>((resolve) => { third.on('close', () => { resolve(); }); });
    expect(d.counts().waiting).toBe(2);
  });

  it('names IPv4-mapped clients as IPv4', () => {
    expect(proxyLine({ remoteAddress: '::ffff:10.0.0.5', remotePort: 5000, localAddress: '::ffff:127.0.0.1', localPort: 4300 })).toBe('PROXY TCP4 10.0.0.5 127.0.0.1 5000 4300\r\n');
    expect(proxyLine({ remoteAddress: 'fd00::1', remotePort: 1, localAddress: '::1', localPort: 2 })).toBe('PROXY TCP6 fd00::1 ::1 1 2\r\n');
    expect(proxyLine({})).toBe('PROXY UNKNOWN\r\n');
  });
});
