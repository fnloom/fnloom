/**
 * Where a hub's local workers find it, and how they prove they are the launcher's: the channel is a named pipe on
 * Windows and a Unix socket elsewhere, named by the data folder and the hub's port (two hubs on one data folder, an
 * update beside the old version, each have their own), and the token is a file in the data folder only its owner can
 * read, made by the hub on its first start and kept, so a restarted hub takes back the workers it had.
 */
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/** The channel a hub on `data` and `port` listens on for its local workers. */
export function workerChannel(data: string, port: number, platform: NodeJS.Platform = process.platform): string {
  const id = createHash('sha256').update(resolve(data)).digest('hex').slice(0, 12);
  return platform === 'win32' ? `\\\\.\\pipe\\fnloom-workers-${id}-${port}` : join(tmpdir(), `fnloom-workers-${id}-${port}.sock`);
}

/**
 * The admin's switch as the launcher reads it: `<data>/workers/pool.json` (`{ enabled, contentDir }`), written by the
 * hub whenever it changes. Switched off, the launcher starts no local workers until it is on again.
 */
export function poolFile(data: string): string {
  return join(data, 'workers', 'pool.json');
}

/** The token file in a data folder. */
export function workerTokenFile(data: string): string {
  return join(data, 'workers', 'token');
}

/** The token, made now when there is none yet (readable by its owner only). */
export function ensureWorkerToken(data: string): string {
  const file = workerTokenFile(data);
  if (existsSync(file)) {
    const kept = readFileSync(file, 'utf8').trim();
    if (kept.length >= 32) return kept;
  }
  mkdirSync(join(data, 'workers'), { recursive: true });
  const token = randomBytes(32).toString('base64url');
  writeFileSync(file, `${token}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
  return token;
}

/** The token as a worker reads it; undefined while the hub hasn't made it yet. */
export function readWorkerToken(data: string): string | undefined {
  const file = workerTokenFile(data);
  if (!existsSync(file)) return undefined;
  const token = readFileSync(file, 'utf8').trim();
  return token.length >= 32 ? token : undefined;
}
