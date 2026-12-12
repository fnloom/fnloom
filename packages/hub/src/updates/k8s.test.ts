/**
 * The update Jobs' state Secret on Kubernetes: read (none, or the state the pre-upgrade Job left), kept (made, or
 * replaced when it is there already), removed once done, and every unexpected answer from the API is an error naming
 * it. A local HTTPS server signed by a test authority stands in for the API server.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer } from 'node:https';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { makeAuthority, makeHubCertificate } from '../api/tls.ts';
import { inCluster, readJobState, removeJobState, writeJobState, type KubeAccess, type UpdateJobState } from './k8s.ts';

interface Seen { readonly method: string; readonly path: string; readonly auth: string; readonly body: string }

const closers: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of closers.splice(0)) await close(); });

/** A stand-in API server answering each request with `answer`; what it was sent is in `seen`. */
async function api(answer: (seen: Seen) => { status: number; body?: unknown; raw?: string }): Promise<{ access: KubeAccess; seen: Seen[] }> {
  const ca = makeAuthority('k8s.test');
  const cert = makeHubCertificate(ca, { ips: ['127.0.0.1'], names: ['localhost'] });
  const seen: Seen[] = [];
  const server = createServer({ key: cert.key, cert: cert.cert }, (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const one = { method: req.method ?? '', path: req.url ?? '', auth: req.headers.authorization ?? '', body: Buffer.concat(chunks).toString('utf8') };
      seen.push(one);
      const reply = answer(one);
      res.writeHead(reply.status, { 'content-type': 'application/json' });
      res.end(reply.raw ?? JSON.stringify(reply.body ?? {}));
    });
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  closers.push(() => new Promise<void>((resolve) => { server.close(() => { resolve(); }); }));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  return { access: { host: '127.0.0.1', port, token: 'sa-token', ca: ca.cert, namespace: 'fnloom' }, seen };
}

const STATE: UpdateJobState = { update: 'upd_1', token: 'tok', to: '1.2.0', request: { image: 'fnloom:1.2.0' }, journal: '{"step":"plan"}\n', at: 5 };
const secretOf = (state: unknown): { data: { state: string } } => ({ data: { state: Buffer.from(JSON.stringify(state)).toString('base64') } });

describe('the update Jobs’ state on Kubernetes', () => {
  it('reads the state the pre-upgrade Job left, with the account’s token, and none when there is no Secret', async () => {
    const { access, seen } = await api((one) => (one.path.endsWith('/state-a') ? { status: 200, body: secretOf(STATE) } : one.path.endsWith('/empty') ? { status: 200, body: { data: {} } } : { status: 404, body: { kind: 'Status' } }));
    expect(await readJobState(access, 'state-a')).toEqual(STATE);
    expect(await readJobState(access, 'missing')).toBeUndefined();
    expect(await readJobState(access, 'empty')).toBeUndefined();
    expect(seen[0]).toMatchObject({ method: 'GET', path: '/api/v1/namespaces/fnloom/secrets/state-a', auth: 'Bearer sa-token' });
  });

  it('says what the API answered when reading fails, even when the answer is not JSON', async () => {
    const { access } = await api(() => ({ status: 403, raw: 'forbidden, not json' }));
    await expect(readJobState(access, 'state-a')).rejects.toThrow('reading the Secret state-a answered 403');
  });

  it('makes the Secret, or replaces the one already there', async () => {
    let exists = false;
    const { access, seen } = await api((one) => {
      if (one.method === 'POST') return exists ? { status: 409 } : { status: 201 };
      return { status: 200 };
    });
    await writeJobState(access, 'state-a', STATE);
    exists = true;
    await writeJobState(access, 'state-a', STATE);
    expect(seen.map((one) => `${one.method} ${one.path}`)).toEqual([
      'POST /api/v1/namespaces/fnloom/secrets', 'POST /api/v1/namespaces/fnloom/secrets', 'PUT /api/v1/namespaces/fnloom/secrets/state-a',
    ]);
    const sent = z.object({ metadata: z.unknown(), data: z.object({ state: z.string() }) }).parse(JSON.parse(seen[0]?.body ?? '{}'));
    expect(sent.metadata).toEqual({ name: 'state-a', labels: { 'app.kubernetes.io/component': 'update-state' } });
    expect(JSON.parse(Buffer.from(sent.data.state, 'base64').toString('utf8'))).toEqual(STATE);
  });

  it('fails keeping the state when the API refuses to make or to replace it', async () => {
    const refusing = await api(() => ({ status: 500 }));
    await expect(writeJobState(refusing.access, 's', STATE)).rejects.toThrow("keeping the update's state answered 500");
    const noPut = await api((one) => (one.method === 'POST' ? { status: 409 } : { status: 422 }));
    await expect(writeJobState(noPut.access, 's', STATE)).rejects.toThrow("keeping the update's state answered 422");
  });

  it('removes the state (gone already is fine) and fails on anything else', async () => {
    const statuses = [200, 202, 404, 500];
    const { access, seen } = await api(() => ({ status: statuses.shift() ?? 500 }));
    await removeJobState(access, 's');
    await removeJobState(access, 's');
    await removeJobState(access, 's');
    await expect(removeJobState(access, 's')).rejects.toThrow("removing the update's state answered 500");
    expect(seen.every((one) => one.method === 'DELETE' && one.path === '/api/v1/namespaces/fnloom/secrets/s')).toBe(true);
  });

  it('fails when the API cannot be reached', async () => {
    const { access } = await api(() => ({ status: 200 }));
    await expect(readJobState({ ...access, port: 1 }, 's')).rejects.toThrow();
  });

  it('reads the pod’s service account only inside a cluster', () => {
    // outside a pod the account's files are not there
    expect(() => inCluster({ KUBERNETES_SERVICE_HOST: '10.0.0.1', KUBERNETES_SERVICE_PORT: '6443' })).toThrow(/ENOENT|no such file/);
  });
});
