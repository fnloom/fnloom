/**
 * Whether a hub runs on a data folder: a restore only works on a stopped hub. A running hub says where its control
 * channel is in `<data>/run/hub.json` (written at start, left behind by a hub that stopped); the folder is in use when
 * that channel answers a connection, or, when it doesn't, while the process that wrote it is still alive (a hub still
 * starting, or one whose control channel couldn't open).
 */
import { readFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { z } from 'zod';

/** What `<data>/run/hub.json` says (the part read here). */
const RunningNote = z.object({ address: z.string(), pid: z.number().int(), version: z.string().optional() });

/** A hub found running on a data folder. */
export interface HubInUse {
  readonly pid: number;
  readonly version: string | undefined;
  /** `answers`: its control channel took a connection; `alive`: it didn't, but its process is alive. */
  readonly how: 'answers' | 'alive';
}

/** Whether a process is alive (signal 0 tests without sending anything; EPERM: alive, someone else's). */
export function processAlive(pid: number): boolean {
  if (pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'EPERM';
  }
}

/** Whether something accepts a connection at a control address (a socket path or a Windows pipe). */
function answers(address: string, timeout: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection(address);
    const done = (ok: boolean): void => { clearTimeout(timer); socket.destroy(); resolve(ok); };
    const timer = setTimeout(() => { done(false); }, timeout);
    socket.once('connect', () => { done(true); });
    socket.once('error', () => { done(false); });
  });
}

/** The hub running on a data folder, or undefined when none does. */
export async function hubInUse(data: string, options: { readonly timeout?: number; readonly alive?: (pid: number) => boolean } = {}): Promise<HubInUse | undefined> {
  let note: z.infer<typeof RunningNote>;
  try {
    note = RunningNote.parse(JSON.parse(readFileSync(join(data, 'run', 'hub.json'), 'utf8')));
  } catch {
    return undefined;
  }
  if (await answers(note.address, options.timeout ?? 1_500)) return { pid: note.pid, version: note.version, how: 'answers' };
  const alive = options.alive ?? processAlive;
  return note.pid !== process.pid && alive(note.pid) ? { pid: note.pid, version: note.version, how: 'alive' } : undefined;
}
