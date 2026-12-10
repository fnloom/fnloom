/**
 * The port the local hub listens on. The app keeps the port it used last (a phone that installed the app from this
 * hub, and `admin.json`, name it), and picks another free one only when that port is taken. It never picks one in
 * `RESERVED` (4300 to 4351), the ports `fnloom start` and development hubs use by default, so the app's hub and one
 * started from a terminal never fight over a port.
 */
import { createServer } from 'node:net';

/** Ports the app never picks for its own hub. */
export const RESERVED = { from: 4300, to: 4351 } as const;
/** Where the search for a free port starts. */
export const FIRST_PORT = 4420;
/** How many ports after `FIRST_PORT` are tried before asking the system for any free one. */
const SPAN = 200;

/** What the start page says when the hub's port was taken and it moved: phones that used the old one need the new address. */
export function portMovedNotice(before: number, now: number): string {
  return `Port ${String(before)} is in use by another program (or another hub), so your hub now uses port ${String(now)}. Phones and installed apps that used port ${String(before)} need the new address: open Settings › App › Use it on your phone and scan the QR code again.`;
}

/** Whether a port is one the app never picks. */
export function isReserved(port: number): boolean {
  return port >= RESERVED.from && port <= RESERVED.to;
}

/** Whether nothing listens on a port, on every address and on loopback (the hub binds every address). */
export async function portFree(port: number): Promise<boolean> {
  for (const host of ['0.0.0.0', '127.0.0.1']) {
    if (!await listenable(port, host)) { return false; }
  }
  return true;
}

function listenable(port: number, host: string): Promise<boolean> {
  return new Promise((done) => {
    const server = createServer();
    server.once('error', () => { done(false); });
    server.listen({ port, host, exclusive: true }, () => { server.close(() => { done(true); }); });
  });
}

/** A free port the system hands out (outside the reserved range). */
export async function anyFreePort(): Promise<number> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const port = await new Promise<number>((done, fail) => {
      const server = createServer();
      server.once('error', fail);
      server.listen({ port: 0, host: '0.0.0.0' }, () => {
        const address = server.address();
        const chosen = typeof address === 'object' && address !== null ? address.port : 0;
        server.close(() => { done(chosen); });
      });
    });
    if (port !== 0 && !isReserved(port)) { return port; }
  }
  throw new Error('No free port found');
}

/**
 * The port for the local hub: `preferred` when it is allowed and free, else the first free one from `FIRST_PORT`,
 * else any free one the system gives. `free` is the check (a seam for tests).
 */
export async function pickPort(preferred: number | undefined, free: (port: number) => Promise<boolean> = portFree, any: () => Promise<number> = anyFreePort): Promise<number> {
  if (preferred !== undefined && Number.isInteger(preferred) && preferred > 0 && preferred < 65536 && !isReserved(preferred) && await free(preferred)) {
    return preferred;
  }
  for (let port = FIRST_PORT; port < FIRST_PORT + SPAN; port++) {
    if (port === preferred) { continue; }
    if (await free(port)) { return port; }
  }
  return any();
}
