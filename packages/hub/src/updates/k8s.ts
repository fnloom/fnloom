/**
 * The one thing a cluster's update Job writes to Kubernetes: a Secret holding the update it runs (its id and token,
 * and what the platform must do), so the post-upgrade Job carries on where the pre-upgrade Job stopped. It uses the
 * Job's own service account (the chart gives only the update Jobs one, allowed only that Secret); hubs never have a
 * token. In-cluster only: the API at `kubernetes.default.svc`, the account's token and the cluster's authority from
 * `/var/run/secrets/kubernetes.io/serviceaccount`.
 */
import { readFileSync } from 'node:fs';
import { request } from 'node:https';
import { z } from 'zod';

/** What the update Jobs keep between the pre-upgrade and post-upgrade hooks. */
export const UpdateJobState = z.object({
  update: z.string(),
  token: z.string(),
  to: z.string(),
  /** What the platform must do (the hub's platform adapter's request: the image tag, the strategy). */
  request: z.unknown().optional(),
  /** The installer's journal (`journal.jsonl`), so the post-upgrade Job resumes it rather than starting over. */
  journal: z.string().default(''),
  at: z.number(),
});
export type UpdateJobState = z.infer<typeof UpdateJobState>;

/** How the Job reaches the API (tests pass their own). */
export interface KubeAccess {
  readonly host: string;
  readonly port: number;
  readonly token: string;
  readonly ca: string;
  readonly namespace: string;
}

const SA = '/var/run/secrets/kubernetes.io/serviceaccount';

/** The in-cluster access of this pod's service account. */
export function inCluster(env: NodeJS.ProcessEnv = process.env): KubeAccess {
  return {
    host: env['KUBERNETES_SERVICE_HOST'] ?? 'kubernetes.default.svc', port: Number(env['KUBERNETES_SERVICE_PORT'] ?? 443),
    token: readFileSync(`${SA}/token`, 'utf8').trim(), ca: readFileSync(`${SA}/ca.crt`, 'utf8'), namespace: readFileSync(`${SA}/namespace`, 'utf8').trim(),
  };
}

/** One API call: its status and JSON body. */
function call(access: KubeAccess, method: string, path: string, body?: unknown): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const req = request({
      host: access.host, port: access.port, method, path, ca: access.ca,
      headers: { authorization: `Bearer ${access.token}`, accept: 'application/json', ...(data === undefined ? {} : { 'content-type': 'application/json', 'content-length': String(data.length) }) },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed: unknown = text;
        try { parsed = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: res.statusCode ?? 0, body: parsed });
      });
    });
    req.on('error', reject);
    req.setTimeout(30_000, () => { req.destroy(new Error('the Kubernetes API did not answer')); });
    if (data !== undefined) req.write(data);
    req.end();
  });
}

const SecretBody = z.object({ data: z.record(z.string(), z.string()).optional() });

/** The state the pre-upgrade Job left, or undefined. */
export async function readJobState(access: KubeAccess, name: string): Promise<UpdateJobState | undefined> {
  const got = await call(access, 'GET', `/api/v1/namespaces/${access.namespace}/secrets/${name}`);
  if (got.status === 404) return undefined;
  if (got.status !== 200) throw new Error(`reading the Secret ${name} answered ${String(got.status)}`);
  const state = SecretBody.parse(got.body).data?.['state'];
  return state === undefined ? undefined : UpdateJobState.parse(JSON.parse(Buffer.from(state, 'base64').toString('utf8')));
}

/** Keep the state for the post-upgrade Job (made, or replaced). */
export async function writeJobState(access: KubeAccess, name: string, state: UpdateJobState): Promise<void> {
  const secret = { apiVersion: 'v1', kind: 'Secret', metadata: { name, labels: { 'app.kubernetes.io/component': 'update-state' } }, type: 'Opaque', data: { state: Buffer.from(JSON.stringify(state)).toString('base64') } };
  const made = await call(access, 'POST', `/api/v1/namespaces/${access.namespace}/secrets`, secret);
  if (made.status === 201) return;
  if (made.status !== 409) throw new Error(`keeping the update's state answered ${String(made.status)}`);
  const put = await call(access, 'PUT', `/api/v1/namespaces/${access.namespace}/secrets/${name}`, secret);
  if (put.status !== 200) throw new Error(`keeping the update's state answered ${String(put.status)}`);
}

/** Remove the state once the update is done. */
export async function removeJobState(access: KubeAccess, name: string): Promise<void> {
  const gone = await call(access, 'DELETE', `/api/v1/namespaces/${access.namespace}/secrets/${name}`);
  if (gone.status !== 200 && gone.status !== 202 && gone.status !== 404) throw new Error(`removing the update's state answered ${String(gone.status)}`);
}
