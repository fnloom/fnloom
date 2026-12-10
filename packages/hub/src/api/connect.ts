/**
 * The redirect providers send a person back to after they sign in (`/connect/callback`): a plain GET outside the API,
 * answered by the connections module, then a redirect to the system's page in the web app (`/connect/<system>`), with
 * `?problem=` when connecting failed. The browser's cookies go along: the sign-in finishes only in the browser that
 * started it (`ConnectBinding`).
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { CONNECT_CALLBACK_PATH } from '../connections/service.ts';
import type { CallbackAnswer, ConnectionService } from '../connections/index.ts';
import type { FileRoute } from './serve.ts';

/** Answers `/connect/callback`. */
export class ConnectCallbackRoute implements FileRoute {
  readonly #connections: () => Pick<ConnectionService, 'callback'>;

  constructor(connections: () => Pick<ConnectionService, 'callback'>) {
    this.#connections = connections;
  }

  async serve(req: IncomingMessage, res: ServerResponse, path: string): Promise<boolean> {
    if (path !== CONNECT_CALLBACK_PATH || req.method !== 'GET') { return false; }
    const url = new URL(req.url ?? '/', 'http://hub');
    const answer = await this.#connections().callback(Object.fromEntries(url.searchParams), cookiesOf(req.headers.cookie))
      .catch((error: unknown): CallbackAnswer => ({ system: undefined, problem: error instanceof Error ? error.message : String(error) }));
    // only a path in this app: never `//host`, `/\host` or a full address
    const returnTo = answer.returnTo !== undefined && APP_PATH.test(answer.returnTo) ? answer.returnTo : undefined;
    const page = returnTo ?? (answer.system === undefined ? '/' : `/connect/${encodeURIComponent(answer.system)}`);
    const target = answer.problem === undefined ? page : `${page}${page.includes('?') ? '&' : '?'}${new URLSearchParams({ problem: answer.problem }).toString()}`;
    // back to the address the sign-in started from (its plain http twin), never another computer: the final address
    // is checked to be on the host this request came to
    const back = answer.back !== undefined && sameHost(answer.back, req.headers.host) ? new URL(target, answer.back) : undefined;
    const location = back !== undefined && sameHost(back.origin, req.headers.host) && back.username === '' && back.password === '' ? back.toString() : target;
    res.writeHead(302, {
      location, 'cache-control': 'no-store',
      ...(answer.clear === undefined ? {} : { 'set-cookie': `${answer.clear}=; Path=${CONNECT_CALLBACK_PATH}; Max-Age=0; HttpOnly; SameSite=Lax` }),
    }).end();
    return true;
  }
}

/** A path in this app: one leading slash, no second slash or backslash after it, no whitespace or backslashes. */
const APP_PATH = /^\/(?![/\\])[^\s\\]*$/;

/** Whether `origin` names the host this request came to (any scheme or port). */
function sameHost(origin: string, host: string | undefined): boolean {
  if (host === undefined) return false;
  try { return new URL(origin).hostname === new URL(`http://${host}`).hostname; } catch { return false; }
}

/** A `Cookie` header as name to value (the last of a repeated name wins). */
export function cookiesOf(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? '').split(';')) {
    const at = part.indexOf('=');
    if (at <= 0) continue;
    const value = part.slice(at + 1).trim();
    try { out[part.slice(0, at).trim()] = decodeURIComponent(value); } catch { out[part.slice(0, at).trim()] = value; }
  }
  return out;
}
