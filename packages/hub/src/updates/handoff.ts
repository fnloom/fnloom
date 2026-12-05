/**
 * Taking the port over from the launcher's "updating" answers (the short stop of an update): before it listens, a hub
 * started with `FNLOOM_PORT_HANDOFF` (a token the launcher made) asks whatever holds its port to let go, with one
 * request to `HANDOFF_PATH`. The launcher's placeholder (`scripts/launcher/updating.ts`) checks the token, stops
 * listening and says so. Nothing listening, or anything else answering, means the port is as it is: the hub just binds
 * (and fails as it always would if something else has it).
 */
import { request as httpRequest } from 'node:http';

/** The path a new hub asks for its port on. */
export const HANDOFF_PATH = '/.fnloom/port-handoff';

/** The header that carries the token. */
export const HANDOFF_HEADER = 'x-fnloom-handoff';

/** Ask the placeholder on a port to let go; true when it did. Waits at most `timeout`. */
export function claimPort(port: number, host: string, token: string, timeout = 5_000): Promise<boolean> {
  const target = host === '0.0.0.0' || host === '' ? '127.0.0.1' : host === '::' ? '::1' : host;
  return new Promise((resolve) => {
    const request = httpRequest({ host: target, port, method: 'POST', path: HANDOFF_PATH, headers: { [HANDOFF_HEADER]: token, connection: 'close' }, timeout }, (response) => {
      response.resume();
      response.on('end', () => { resolve(response.statusCode === 200); });
      response.on('error', () => { resolve(false); });
    });
    request.on('timeout', () => { request.destroy(); resolve(false); });
    request.on('error', () => { resolve(false); });
    request.end();
  });
}
