/**
 * The launcher's "updating" answers while no hub is on the port: a page for a browser, 503 for the API, WebSockets
 * refused, and the handoff that lets a new hub take the port (only with the launcher's token).
 */
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { claimPort } from '../../packages/hub/src/updates/handoff.ts';
import { UPDATING_HEADER, UpdatingServer } from './updating.ts';

const open: UpdatingServer[] = [];
afterEach(async () => { for (const server of open.splice(0)) await server.close(); });

async function started(token = 'secret'): Promise<{ server: UpdatingServer; base: string }> {
  const server = new UpdatingServer({ version: '1.2.3', seconds: 40 }, token);
  open.push(server);
  expect(await server.listen(0, '127.0.0.1')).toBe(true);
  return { server, base: `http://127.0.0.1:${String(server.port)}` };
}

describe('while fnloom is updating', () => {
  it('gives a browser a page that tries again, and the API a 503 with Retry-After', async () => {
    const { base } = await started();
    const page = await fetch(`${base}/chats`, { headers: { accept: 'text/html,application/xhtml+xml' } });
    expect(page.status).toBe(503);
    expect(page.headers.get('retry-after')).toBe('40');
    expect(page.headers.get(UPDATING_HEADER)).toBe('1.2.3');
    const html = await page.text();
    expect(html).toContain('fnloom is updating to 1.2.3');
    expect(html).toContain('about 40 seconds');
    expect(html).toContain('location.reload()');
    const api = await fetch(`${base}/api/updates`, { method: 'POST', headers: { accept: 'application/json' } });
    expect(api.status).toBe(503);
    expect(api.headers.get(UPDATING_HEADER)).toBe('1.2.3');
    expect(await api.json()).toMatchObject({ code: 'updating' });
  });

  it('refuses a WebSocket upgrade', async () => {
    const { server } = await started();
    const answer = await new Promise<string>((resolve) => {
      const socket = connect(server.port, '127.0.0.1', () => {
        socket.write('GET /ws HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n');
      });
      let text = '';
      socket.on('data', (chunk) => { text += chunk.toString(); });
      socket.on('close', () => { resolve(text); });
    });
    expect(answer).toMatch(/^HTTP\/1\.1 503/);
    expect(answer).toContain(`${UPDATING_HEADER}: 1.2.3`);
  });

  it('lets a new hub take the port with the launcher token, and only with it', async () => {
    const { server } = await started('the-token');
    const port = server.port;
    expect(await claimPort(port, '0.0.0.0', 'wrong')).toBe(false);
    expect(server.listening).toBe(true);
    expect(await claimPort(port, '0.0.0.0', 'the-token')).toBe(true);
    // the port is free for the hub
    const hub = createServer((_request, response) => { response.end('hub'); });
    await new Promise<void>((resolve, reject) => { hub.once('error', reject); hub.listen(port, '127.0.0.1', resolve); });
    expect(await (await fetch(`http://127.0.0.1:${String(port)}/`)).text()).toBe('hub');
    await new Promise<void>((resolve) => { hub.close(() => { resolve(); }); });
    // nothing listening: the hub just binds
    expect(await claimPort(port, '127.0.0.1', 'the-token', 1_000)).toBe(false);
  });
});
