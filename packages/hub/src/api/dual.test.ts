/**
 * One port, both protocols: plain http and https answered on the same port by the first byte, https switched on and
 * off with no restart, and a new certificate picked up on refresh.
 */
import { X509Certificate } from 'node:crypto';
import { get as httpGet, type IncomingMessage } from 'node:http';
import { get as httpsGet } from 'node:https';
import { connect, type PeerCertificate } from 'node:tls';
import { afterEach, describe, expect, it } from 'vitest';
import { connect as netConnect } from 'node:net';
import { dualServer, parseProxyLine, type DualServer } from './dual.ts';
import { makeAuthority, makeHubCertificate, wantedAddresses, type KeyPair } from './tls.ts';

const ca = makeAuthority('testhost');
const leaf = (): KeyPair => makeHubCertificate(ca, wantedAddresses('testhost', []));

let open: DualServer | undefined;
afterEach(async () => {
  const dual = open;
  open = undefined;
  if (dual === undefined) { return; }
  dual.closeAllConnections();
  await new Promise<void>((resolve) => { dual.server.close(() => { resolve(); }); });
});

async function serve(tls: { on: boolean; material: KeyPair }): Promise<number> {
  const dual = dualServer((req, res) => {
    const secure = 'encrypted' in req.socket && req.socket.encrypted;
    res.end(`${secure ? 'https' : 'http'} ${req.url ?? ''}`);
  }, { enabled: () => tls.on, material: () => tls.material });
  open = dual;
  await new Promise<void>((resolve) => { dual.server.listen(0, '127.0.0.1', () => { resolve(); }); });
  const address = dual.server.address();
  return typeof address === 'object' && address !== null ? address.port : 0;
}

const read = (port: number, secure: boolean, path = '/'): Promise<string> => new Promise((resolve, reject) => {
  const done = (res: IncomingMessage): void => {
    let body = '';
    res.setEncoding('utf8');
    res.on('data', (chunk: string) => { body += chunk; });
    res.on('end', () => { resolve(body); });
  };
  const req = secure ? httpsGet({ host: '127.0.0.1', port, path, ca: ca.cert, servername: 'localhost', agent: false }, done) : httpGet({ host: '127.0.0.1', port, path, agent: false }, done);
  req.on('error', reject);
});

/** The certificate the port presents to a TLS client. */
const presented = (port: number): Promise<PeerCertificate> => new Promise((resolve, reject) => {
  const socket = connect({ host: '127.0.0.1', port, ca: ca.cert, servername: 'localhost' }, () => { resolve(socket.getPeerCertificate()); socket.end(); });
  socket.on('error', reject);
});

describe('the dual server', () => {
  it('answers http and https on one port, trusted through the authority', async () => {
    const port = await serve({ on: true, material: leaf() });
    expect(await read(port, false, '/plain')).toBe('http /plain');
    expect(await read(port, true, '/secure')).toBe('https /secure');
  });

  it('drops TLS while https is off and answers it once on, with no restart', async () => {
    const tls = { on: false, material: leaf() };
    const port = await serve(tls);
    await expect(read(port, true)).rejects.toThrow();
    expect(await read(port, false)).toBe('http /');
    tls.on = true;
    expect(await read(port, true)).toBe('https /');
  });

  it('serves a new certificate after a refresh', async () => {
    const tls = { on: true, material: leaf() };
    const port = await serve(tls);
    const first = (await presented(port)).fingerprint256;
    expect(first).toBe(new X509Certificate(tls.material.cert).fingerprint256);
    tls.material = leaf();
    // looked at again at most once a minute, or at once after a refresh
    expect((await presented(port)).fingerprint256).toBe(first);
    open?.refresh();
    expect((await presented(port)).fingerprint256).toBe(new X509Certificate(tls.material.cert).fingerprint256);
  });
});

describe('the front door\'s PROXY line', () => {
  /** A dual server that answers with the client address it sees, reading PROXY lines. */
  const KEY = 'a'.repeat(64);
  const KEY_LINE = `FNLOOM-KEY ${KEY}\r\n`;

  async function behindDoor(proxyKey = KEY): Promise<number> {
    const dual = dualServer((req, res) => { res.end(`from ${req.socket.remoteAddress ?? ''}`); }, undefined, () => undefined, Date.now, { proxyHeader: true, proxyKey });
    open = dual;
    await new Promise<void>((resolve) => { dual.server.listen(0, '127.0.0.1', () => { resolve(); }); });
    const address = dual.server.address();
    return typeof address === 'object' && address !== null ? address.port : 0;
  }

  /** Send raw bytes (in pieces) and read the whole answer. */
  const raw = (port: number, pieces: readonly string[]): Promise<string> => new Promise((resolve) => {
    const socket = netConnect(port, '127.0.0.1');
    let got = '';
    socket.on('data', (chunk: Buffer) => { got += chunk.toString('utf8'); });
    socket.on('close', () => { resolve(got); });
    socket.on('connect', () => {
      void (async () => {
        for (const piece of pieces) { socket.write(piece); await new Promise((done) => setTimeout(done, 20)); }
      })();
    });
  });

  it('uses the client the line names, even when the line comes in pieces', async () => {
    const port = await behindDoor();
    const request = 'GET / HTTP/1.1\r\nHost: hub\r\nConnection: close\r\n\r\n';
    expect(await raw(port, ['PROXY TCP4 203.0.113.7 127.0.0.1 51000 4300\r\n', KEY_LINE, request])).toContain('from 203.0.113.7');
    expect(await raw(port, ['PRO', 'XY TCP4 198.51.100.2 127.0.0', `.1 1 2\r\nFNLOOM-KEY ${KEY.slice(0, 10)}`, `${KEY.slice(10)}\r\n`, request])).toContain('from 198.51.100.2');
  });

  it('refuses a PROXY line from another program here (no key, or the wrong one), and names nobody without a key set', async () => {
    const port = await behindDoor();
    const request = 'GET / HTTP/1.1\r\nHost: hub\r\nConnection: close\r\n\r\n';
    expect(await raw(port, ['PROXY TCP4 203.0.113.7 127.0.0.1 51000 4300\r\n', request])).toBe('');
    expect(await raw(port, ['PROXY TCP4 203.0.113.7 127.0.0.1 51000 4300\r\n', `FNLOOM-KEY ${'b'.repeat(64)}\r\n`, request])).toBe('');
    const keyless = await behindDoor('');
    expect(await raw(keyless, ['PROXY TCP4 203.0.113.7 127.0.0.1 51000 4300\r\n', request])).toContain('from 127.0.0.1');
  });

  it('serves a connection made straight to its port as it came (a health check)', async () => {
    const port = await behindDoor();
    expect(await raw(port, ['GET / HTTP/1.1\r\nHost: hub\r\nConnection: close\r\n\r\n'])).toContain('from 127.0.0.1');
  });

  it('reads PROXY lines', () => {
    expect(parseProxyLine('PROXY TCP6 fd00::1 ::1 5 6')).toEqual({ address: 'fd00::1', port: 5 });
    expect(parseProxyLine('PROXY UNKNOWN')).toBeUndefined();
    expect(parseProxyLine('PROXY TCP4 1.2.3.4 5.6.7.8 x 1')).toBeUndefined();
  });
});
