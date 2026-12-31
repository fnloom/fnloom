/**
 * Two hubs side by side on one data folder (`npm run test:updates`): the foundations an update that starts the new
 * version beside the old one stands on. Two real hub processes (`hub-process.ts`) share one SQLite file, ports above
 * 4600 and a temporary folder; the test proves:
 *
 * - each occurrence of a scheduled job fires once, on one hub, across both;
 * - each queued run is taken and run once, whichever hub queued it;
 * - live events cross: a window on one hub sees runs the other hub ran;
 * - a hub asked to hold (over IPC, as the launcher will) stops taking work: its runs and job firings go to the other;
 * - chat work leases first: a chat run queued through one hub after a backlog of background runs starts before the
 *   backlog on the other hub (queue priority), and every queued item carries its tags;
 * - deleting a chat on one hub cancels its runs queued through the other: each settles cancelled, none is left queued;
 * - beside a hub from before hosts (0.8.2: its runs carry no boot and it never says it is alive), a new hub started in
 *   standby runs none of the old hub's work, not even at its start, until it is activated once the old one has stopped.
 *
 * It needs no model and no network beyond the two local ports.
 */
import { fork, type ChildProcess } from 'node:child_process';
import Database from 'better-sqlite3';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { QualifiedName, type RunId } from '@fnloom/core';
import { testPort } from './ports.ts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { signIn, waitFor, settle, type SignedIn } from '../../scripts/hub-client.ts';
import { clientInfo, finished, SessionWatch } from '../../scripts/session.ts';

const SCRIPT = fileURLToPath(new URL('./hub-process.ts', import.meta.url));
const PORTS = { a: testPort(4611, 0), b: testPort(4612, 1), old: testPort(4613, 2), new: testPort(4614, 3) } as const;
const ADMIN = { email: 'side-by-side@example.com', password: 'side-by-side-password' };
const COUNT = QualifiedName.parse('hub/test_count');
const SLOW = QualifiedName.parse('hub/test_slow');

/** A hub process and what it said when it was ready. */
interface Hub {
  readonly name: keyof typeof PORTS;
  readonly child: ChildProcess;
  readonly pid: number;
  readonly url: string;
}

const data = mkdtempSync(join(tmpdir(), 'fnloom-side-by-side-'));
/** The folder of the pre-host case (its own data, so its old-style hub never meets hubs a and b). */
const legacy = mkdtempSync(join(tmpdir(), 'fnloom-side-by-side-legacy-'));
const log = join(data, 'processes.log');
const hubs: Hub[] = [];

/** Start one hub on a folder (the shared one by default) and wait until it says it is ready. */
async function startHubProcess(name: keyof typeof PORTS, folder: string = data, extra: Readonly<Record<string, string>> = {}): Promise<Hub> {
  const port = PORTS[name];
  const child = fork(SCRIPT, [], {
    execArgv: ['--import', 'tsx'],
    env: {
      ...process.env,
      FNLOOM_DATA: folder, FNLOOM_PORT: String(port), FNLOOM_HOST: '127.0.0.1', FNLOOM_URL: `http://127.0.0.1:${String(port)}`,
      FNLOOM_ADMIN_EMAIL: ADMIN.email, FNLOOM_ADMIN_PASSWORD: ADMIN.password, FNLOOM_HTTPS: 'false', FNLOOM_LOG_FILES: 'false',
      FNLOOM_EXTENSIONS: '', FNLOOM_HUB_LEASE: '6000', ...extra,
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  for (const stream of [child.stdout, child.stderr]) stream?.on('data', (chunk: Buffer) => { appendFileSync(log, `${name} ${chunk.toString()}`); });
  const ready = await new Promise<{ pid: number }>((resolve, reject) => {
    const timer = setTimeout(() => { reject(new Error(`hub ${name} didn't start; see ${log}`)); }, 120_000);
    child.on('message', (message: { type?: string; pid?: number }) => {
      if (message.type === 'ready' && message.pid !== undefined) { clearTimeout(timer); resolve({ pid: message.pid }); }
    });
    child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`hub ${name} exited with ${String(code)}; see ${log}`)); });
  });
  const hub = { name, child, pid: ready.pid, url: `http://127.0.0.1:${String(port)}` };
  hubs.push(hub);
  return hub;
}

/** Ask a hub to hold, resume or take over, and wait for its answer. */
function intake(hub: Hub, action: 'hold' | 'resume' | 'activate'): Promise<boolean> {
  return new Promise((resolve) => {
    const listen = (message: { type?: string; held?: boolean }): void => {
      if (message.type !== 'fnloom.intake') return;
      hub.child.off('message', listen);
      resolve(message.held === true);
    };
    hub.child.on('message', listen);
    hub.child.send({ type: 'fnloom.intake', action });
  });
}

/** A trace line: which process, when, the job's key or the run's id, and (slow runs) start or end. */
const Trace = z.object({ pid: z.number(), at: z.number(), key: z.string().default(''), run: z.string().default(''), phase: z.string().default('') });

/** The trace lines one of the logs holds. */
function traces(file: 'jobs.log' | 'runs.log' | 'slow.log', folder: string = data): Array<z.infer<typeof Trace>> {
  const path = join(folder, 'side-by-side', file);
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').split('\n').filter((line) => line !== '').map((line) => Trace.parse(JSON.parse(line)));
}

let a: Hub;
let b: Hub;
let onA: SignedIn;
let onB: SignedIn;

beforeAll(async () => {
  // a first, so the admin is made once; b opens the same database, keys and files
  a = await startHubProcess('a');
  b = await startHubProcess('b');
  onA = await signIn(a.url, ADMIN);
  onB = await signIn(b.url, ADMIN);
  await settle(onB);
}, 300_000);

afterAll(async () => {
  onA.close();
  onB.close();
  await Promise.all(hubs.map((hub) => new Promise<void>((resolve) => {
    if (hub.child.exitCode !== null) { resolve(); return; }
    const timer = setTimeout(() => { hub.child.kill(); resolve(); }, 30_000);
    hub.child.once('exit', () => { clearTimeout(timer); resolve(); });
    hub.child.send({ type: 'stop' });
  })));
  rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  rmSync(legacy, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}, 60_000);

/** Stop a hub process gracefully and wait for it to exit. */
function stopHub(hub: Hub): Promise<void> {
  return new Promise((resolve) => {
    if (hub.child.exitCode !== null) { resolve(); return; }
    hub.child.once('exit', () => { resolve(); });
    hub.child.send({ type: 'stop' });
  });
}

/** Run `test_count` `n` times through one hub's API in a session, and wait until a window on `watcher` saw each finish. */
async function countRuns(through: SignedIn, watch: SessionWatch, n: number): Promise<RunId[]> {
  const runs: RunId[] = [];
  for (let i = 0; i < n; i += 1) {
    const started = await through.hub.call('invoke', { session: watch.session, fn: COUNT, args: {}, client: clientInfo() }, { transport: 'http' });
    runs.push(started.run);
  }
  for (const run of runs) await watch.next('run', (event) => event.run === run && finished(event.update), 60_000);
  return runs;
}

describe('two hubs on one data folder', { timeout: 180_000 }, () => {
  it('fire each scheduled job occurrence once, across both hubs', async () => {
    await waitFor('six job firings', async () => (traces('jobs.log').length >= 6 ? true : undefined), { timeout: 60_000, every: 500 });
    const fired = traces('jobs.log');
    const keys = fired.map((entry) => entry.key);
    expect(new Set(keys).size).toBe(keys.length);
    // every two seconds, aligned to the clock
    for (const key of keys) expect(Number(key.split(':').at(-1)) % 2_000).toBe(0);
    console.info('side-by-side: job firings by process', countBy(fired.map((entry) => (entry.pid === a.pid ? 'a' : 'b'))));
  });

  it('take each queued run once, and a window on one hub sees the runs the other ran', async () => {
    const session = await onA.hub.call('createSession', { title: 'side by side' });
    // the window is on hub b; the runs are queued through hub a
    const watch = new SessionWatch(onB, session.id);
    await settle(onB);
    const runs = await countRuns(onA, watch, 12);
    const ran = traces('runs.log');
    const ids = ran.map((entry) => entry.run);
    expect(new Set(ids).size).toBe(ids.length);
    expect([...ids].sort()).toEqual([...runs].sort());
    const byHub = countBy(ran.map((entry) => (entry.pid === a.pid ? 'a' : 'b')));
    console.info('side-by-side: runs by process', byHub);
    // b's window saw every run finish, including those hub a ran (their events crossed)
    for (const run of runs) expect(watch.of('run').some((event) => event.run === run && finished(event.update))).toBe(true);
    watch.stop();
  });

  it('stop taking work on a hub asked to hold: its runs and job firings go to the other', async () => {
    expect(await intake(b, 'hold')).toBe(true);
    const heldAt = Date.now();
    const session = await onB.hub.call('createSession', { title: 'held' });
    const watch = new SessionWatch(onB, session.id);
    await settle(onB);
    // queued through the holding hub: hub a takes every one, and b's window sees them finish
    const before = traces('runs.log').length;
    const runs = await countRuns(onB, watch, 6);
    const ran = traces('runs.log').slice(before);
    expect(ran.map((entry) => entry.run).sort()).toEqual([...runs].sort());
    expect(ran.every((entry) => entry.pid === a.pid)).toBe(true);
    // job firings after the hold (and the one that may have been running at it) are all hub a's
    await waitFor('three job firings after the hold', async () => (traces('jobs.log').filter((entry) => entry.at > heldAt + 2_500).length >= 3 ? true : undefined), { timeout: 30_000, every: 500 });
    const after = traces('jobs.log').filter((entry) => entry.at > heldAt + 2_500);
    expect(after.every((entry) => entry.pid === a.pid)).toBe(true);
    const keys = traces('jobs.log').map((entry) => entry.key);
    expect(new Set(keys).size).toBe(keys.length);
    console.info('side-by-side: after the hold', { runs: countBy(ran.map((entry) => (entry.pid === a.pid ? 'a' : 'b'))), jobs: countBy(after.map((entry) => (entry.pid === a.pid ? 'a' : 'b'))) });
    expect(await intake(b, 'resume')).toBe(false);
    watch.stop();
  });

  it('the other way round: hub a holds, hub b takes the runs queued through a, and a\'s window sees them', async () => {
    expect(await intake(a, 'hold')).toBe(true);
    const session = await onA.hub.call('createSession', { title: 'held the other way' });
    const watch = new SessionWatch(onA, session.id);
    await settle(onA);
    const before = traces('runs.log').length;
    const runs = await countRuns(onA, watch, 6);
    const ran = traces('runs.log').slice(before);
    expect(ran.map((entry) => entry.run).sort()).toEqual([...runs].sort());
    expect(ran.every((entry) => entry.pid === b.pid)).toBe(true);
    const ids = traces('runs.log').map((entry) => entry.run);
    expect(new Set(ids).size).toBe(ids.length);
    console.info('side-by-side: hub a holding', { runs: countBy(ran.map((entry) => (entry.pid === a.pid ? 'a' : 'b'))) });
    expect(await intake(a, 'resume')).toBe(false);
    watch.stop();
  });
});

describe('queue priority and tags across two hubs', { timeout: 180_000 }, () => {
  /** The tags of the queued items of the shared data, read from the file. */
  function queuedTags(): string[][] {
    const db = new Database(join(data, 'hub.sqlite'), { readonly: true });
    try {
      const rows = z.array(z.object({ tags: z.string().nullable() })).parse(db.prepare("select tags from ayepi_queue where name = 'default'").all());
      return rows.map((row) => z.array(z.string()).parse(JSON.parse(row.tags ?? '[]')));
    } finally {
      db.close();
    }
  }

  /** The status of each run, read from the file. */
  function statuses(runs: readonly RunId[]): string[] {
    const db = new Database(join(data, 'hub.sqlite'), { readonly: true });
    try {
      const rows = z.array(z.object({ _key: z.string(), status: z.string() })).parse(db.prepare(`select _key, status from runs where _key in (${runs.map(() => '?').join(', ')})`).all(...runs));
      return runs.map((run) => rows.find((row) => row._key === run)?.status ?? 'missing');
    } finally {
      db.close();
    }
  }

  it('start a chat run queued after a backlog of background runs first, on the other hub', async () => {
    expect(await intake(a, 'hold')).toBe(true);
    expect(await intake(b, 'hold')).toBe(true);
    try {
      // a backlog of background work, queued through hub b, then one chat run after it
      const background = await onB.hub.call('createSession', { title: 'background backlog' });
      await onB.hub.call('updateSession', { session: background.id, priority: 'background' });
      const backlog: RunId[] = [];
      for (let i = 0; i < 12; i += 1) backlog.push((await onB.hub.call('invoke', { session: background.id, fn: SLOW, args: { ms: 300 }, client: clientInfo() }, { transport: 'http' })).run);
      const chat = await onB.hub.call('createSession', { title: 'chat' });
      const run = (await onB.hub.call('invoke', { session: chat.id, fn: SLOW, args: { ms: 300 }, client: clientInfo() }, { transport: 'http' })).run;
      await waitFor('all thirteen queued', async () => (queuedTags().filter((tags) => tags.includes('type:run')).length >= 13 ? true : undefined), { timeout: 30_000, every: 200 });
      // every item carries its type, run, root, chat and person
      const chatTags = queuedTags().find((tags) => tags.includes(`run:${run}`));
      expect(chatTags).toEqual(expect.arrayContaining(['type:run', `run:${run}`, `session:${chat.id}`, 'cancellable']));
      expect(chatTags?.some((tag) => tag.startsWith('actor:'))).toBe(true);
      expect(chatTags?.some((tag) => tag.startsWith('root:'))).toBe(true);
      // hub a takes the work: the chat run starts before the backlog (in its first wave of 8 slots, not after them)
      expect(await intake(a, 'resume')).toBe(false);
      const ours = new Set<string>([...backlog, run]);
      await waitFor('every slow run ending', async () => (traces('slow.log').filter((entry) => ours.has(entry.run) && entry.phase === 'end').length >= 13 ? true : undefined), { timeout: 90_000, every: 200 });
      const starts = traces('slow.log').filter((entry) => ours.has(entry.run) && entry.phase === 'start');
      expect(starts.every((entry) => entry.pid === a.pid)).toBe(true);
      const at = starts.findIndex((entry) => entry.run === run);
      console.info('side-by-side: chat run start position among 13', at);
      expect(at).toBeGreaterThanOrEqual(0);
      expect(at).toBeLessThan(8);
    } finally {
      await intake(a, 'resume');
      await intake(b, 'resume');
    }
  });

  it('delete a chat on one hub, cancelling its runs queued through the other: each settles cancelled, then goes with the chat', async () => {
    expect(await intake(a, 'hold')).toBe(true);
    expect(await intake(b, 'hold')).toBe(true);
    try {
      const session = await onA.hub.call('createSession', { title: 'to delete' });
      const runs: RunId[] = [];
      for (let i = 0; i < 3; i += 1) runs.push((await onA.hub.call('invoke', { session: session.id, fn: SLOW, args: { ms: 100 }, client: clientInfo() }, { transport: 'http' })).run);
      await waitFor('the three queued', async () => (queuedTags().filter((tags) => tags.includes(`session:${session.id}`)).length === 3 ? true : undefined), { timeout: 30_000, every: 200 });
      expect(await onB.hub.call('deleteSession', { session: session.id })).toEqual({ deleted: true });
      expect(queuedTags().filter((tags) => tags.includes(`session:${session.id}`))).toEqual([]);
      // cancelling settles each run, and deleting the chat then removes its settled runs (retention: a run still
      // settling would keep its row, and only a branch holding the turn keeps them): none is left queued or running
      expect(statuses(runs)).toEqual(['missing', 'missing', 'missing']);
      expect(traces('slow.log').filter((entry) => runs.some((run) => run === entry.run))).toEqual([]);
    } finally {
      await intake(a, 'resume');
      await intake(b, 'resume');
    }
  });
});

describe('a new hub beside a hub from before hosts', { timeout: 240_000 }, () => {
  it('runs none of the old hub\'s work while in standby, not even at its start, and takes over once activated', async () => {
    // one run at a time, so while one slow run goes the others wait queued: the runs a start's recovery sends again
    const old = await startHubProcess('old', legacy, { SIDE_BY_SIDE_PRE_HOST: '1', FNLOOM_RUN_CONCURRENCY: '1' });
    const onOld = await signIn(old.url, ADMIN);
    try {
      const session = await onOld.hub.call('createSession', { title: 'old runs' });
      // three slow runs on the old hub (no boot on them), one going and two queued, while the new hub starts beside it
      const slow: RunId[] = [];
      for (let i = 0; i < 3; i += 1) slow.push((await onOld.hub.call('invoke', { session: session.id, fn: SLOW, args: { ms: 4_000 }, client: clientInfo() }, { transport: 'http' })).run);
      await waitFor('the old hub running the first', async () => (traces('slow.log', legacy).some((entry) => entry.phase === 'start') ? true : undefined), { timeout: 60_000, every: 200 });
      const fresh = await startHubProcess('new', legacy, { FNLOOM_HANDOVER: 'standby' });
      const onNew = await signIn(fresh.url, ADMIN);
      try {
        // queued through the standby hub: it takes none of it, the old hub does
        const viaNew = (await onNew.hub.call('invoke', { session: session.id, fn: COUNT, args: {}, client: clientInfo() }, { transport: 'http' })).run;
        await waitFor('the old hub running the run queued through the new one', async () => (traces('runs.log', legacy).some((entry) => entry.run === viaNew) ? true : undefined), { timeout: 60_000, every: 200 });
        await waitFor('the slow runs ending', async () => (traces('slow.log', legacy).filter((entry) => entry.phase === 'end').length >= 3 ? true : undefined), { timeout: 90_000, every: 200 });
        // a little longer than the new hub's lease, so a hub that took them over as a gone hub's would have
        await new Promise((resolve) => setTimeout(resolve, 7_000));
        const starts = traces('slow.log', legacy).filter((entry) => entry.phase === 'start');
        expect(starts.map((entry) => entry.run).sort()).toEqual([...slow].sort());
        expect(starts.every((entry) => entry.pid === old.pid)).toBe(true);
        expect(traces('runs.log', legacy).filter((entry) => entry.run === viaNew).map((entry) => entry.pid)).toEqual([old.pid]);
        // the standby hub never took the old hub's runs over (an active one would have stamped them as its own)
        const db = new Database(join(legacy, 'hub.sqlite'), { readonly: true });
        try {
          const hosts = db.prepare(`select host from runs where _key in (${slow.map(() => '?').join(', ')})`).all(...slow);
          expect(hosts).toEqual(slow.map(() => ({ host: null })));
        } finally {
          db.close();
        }
        // the old hub stops; the launcher activates the new one, which now takes the work
        await stopHub(old);
        expect(await intake(fresh, 'activate')).toBe(false);
        const after = (await onNew.hub.call('invoke', { session: session.id, fn: COUNT, args: {}, client: clientInfo() }, { transport: 'http' })).run;
        await waitFor('the new hub running a run after it was activated', async () => (traces('runs.log', legacy).some((entry) => entry.run === after) ? true : undefined), { timeout: 60_000, every: 200 });
        expect(traces('runs.log', legacy).filter((entry) => entry.run === after).map((entry) => entry.pid)).toEqual([fresh.pid]);
        console.info('side-by-side: beside a hub from before hosts', { slowRunsByOld: starts.length, newRanBeforeActivation: 0 });
      } finally {
        onNew.close();
      }
    } finally {
      onOld.close();
    }
  });
});

/** How many of each. */
function countBy(values: readonly string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const value of values) out[value] = (out[value] ?? 0) + 1;
  return out;
}
