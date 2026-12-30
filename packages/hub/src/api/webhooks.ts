/**
 * The inbound webhook route: `POST|PUT|PATCH /hooks/in/<token>` (`WEBHOOK_PATH`). It reads the body up to
 * `WEBHOOK_BODY_MAX` bytes (a bigger one: 413, nothing stored), keeps the allowed headers, and hands the call to
 * `WebhookEndpoints.receive`, which answers 202 with the stored event's id, 404 for a token that opens nothing, 429 over
 * a cap, or 503 when the event is off. No sign-in, no cookies: the token in the path is the whole credential, so the
 * answer never says more than that.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { keptWebhookHeaders, WEBHOOK_BODY_MAX, WEBHOOK_METHODS, WEBHOOK_PATH } from '@fnloom/core';
import type { WebhookEndpoints } from '../events/webhooks.ts';
import type { FileRoute } from './serve.ts';

/** Read a body of at most `max` bytes; undefined when it is bigger (the rest is not read). */
async function readCapped(req: IncomingMessage, max: number): Promise<Buffer | undefined> {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > max) return undefined;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = chunk instanceof Uint8Array ? Buffer.from(chunk) : Buffer.from(String(chunk));
    size += buffer.length;
    if (size > max) return undefined;
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

/** Answer as JSON, never cached, and closing the connection when the body was left unread. */
function answer(res: ServerResponse, status: number, body: Readonly<Record<string, unknown>>, close = false): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...(close ? { connection: 'close' } : {}) }).end(JSON.stringify(body));
}

/** The `/hooks/in/<token>` route. */
export class WebhookRoute implements FileRoute {
  readonly #endpoints: () => Pick<WebhookEndpoints, 'receive'>;

  constructor(endpoints: () => Pick<WebhookEndpoints, 'receive'>) {
    this.#endpoints = endpoints;
  }

  async serve(req: IncomingMessage, res: ServerResponse, path: string): Promise<boolean> {
    if (!path.startsWith(`${WEBHOOK_PATH}/`)) return false;
    const token = path.slice(WEBHOOK_PATH.length + 1);
    if (token === '' || token.includes('/')) { answer(res, 404, { ok: false, error: 'not found' }); return true; }
    const method = (req.method ?? 'GET').toUpperCase();
    if (!WEBHOOK_METHODS.some((one) => one === method)) {
      res.setHeader('allow', WEBHOOK_METHODS.join(', '));
      answer(res, 405, { ok: false, error: `use ${WEBHOOK_METHODS.join(', ')}` });
      return true;
    }
    const body = await readCapped(req, WEBHOOK_BODY_MAX);
    if (body === undefined) { answer(res, 413, { ok: false, error: `the body is over ${String(WEBHOOK_BODY_MAX / 1024)} KB` }, true); return true; }
    const contentType = req.headers['content-type'] ?? '';
    const done = await this.#endpoints().receive({
      token, method, contentType, body: body.toString('utf8'), headers: keptWebhookHeaders(req.headers),
    });
    if (done.status === 202) { answer(res, 202, { ok: true, event: done.event }); return true; }
    if (done.status === 429) res.setHeader('retry-after', '60');
    answer(res, done.status, { ok: false, error: done.why });
    return true;
  }
}
