/**
 * Consistent copies of SQLite files off the hub's event loop: `VACUUM INTO` on a read-only connection in a thread of
 * its own. On a WAL database the copy is one snapshot of what was committed when it began, made beside the hub's
 * writer without blocking it, and the hub keeps answering while a multi-GB file is copied (the same `VACUUM INTO` on
 * the hub's own connection holds the event loop for the whole copy).
 *
 * One thread serves every copy of a `SqliteCopier` (a whole-hub backup copies the database and each store with it);
 * `close` ends it. A thread that can't start (a native module that won't load in a thread) turns itself off, and the
 * copies run in this thread instead, as before.
 */
import { mkdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { Worker } from 'node:worker_threads';
import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import { during } from '../metrics/loop.ts';

/** The thread's code: plain CommonJS, so it runs the same from source, from the bundle and in tests. */
const THREAD = `
const { parentPort, workerData } = require('node:worker_threads');
const Database = require(workerData.sqlite);
let vec;
try { vec = require(workerData.vec); } catch { vec = undefined; }
parentPort.on('message', ({ id, file, dest, busy }) => {
  let db;
  try {
    db = new Database(file, { readonly: true, fileMustExist: true });
    try { if (vec !== undefined) vec.load(db); } catch {}
    db.pragma('busy_timeout = ' + busy);
    db.prepare('VACUUM INTO ?').run(dest);
    parentPort.postMessage({ id });
  } catch (error) {
    parentPort.postMessage({ id, error: error instanceof Error ? error.message : String(error) });
  } finally {
    try { db?.close(); } catch {}
  }
});
parentPort.postMessage({ ready: true });
`;

const resolve = createRequire(import.meta.url).resolve;

/** Copy one SQLite file in this thread (`VACUUM INTO` on a read-only connection of its own). */
export function copySqliteHere(file: string, dest: string, busy = 5_000): void {
  const database = new Database(file, { readonly: true, fileMustExist: true });
  try {
    try { sqliteVec.load(database); } catch { /* VACUUM copies a vec0 table's rows without its module */ }
    database.pragma(`busy_timeout = ${String(busy)}`);
    database.prepare('VACUUM INTO ?').run(dest);
  } finally {
    database.close();
  }
}

/** Makes consistent copies of SQLite files on a thread of its own. */
export class SqliteCopier {
  readonly #busy: number;
  #thread: Worker | undefined;
  #ready: Promise<boolean> | undefined;
  #next = 0;
  readonly #pending = new Map<number, { readonly resolve: () => void; readonly reject: (error: Error) => void }>();

  /** `busy`: how long a copy waits for a lock (a writer mid-checkpoint). */
  constructor(options: { readonly busy?: number } = {}) {
    this.#busy = options.busy ?? 5_000;
  }

  /**
   * Copy `file` to `dest` (made anew; its folder is made): a consistent snapshot of what was committed. Rejects when
   * the file isn't a SQLite database, or the copy failed (nothing is left at `dest`).
   */
  async copy(file: string, dest: string): Promise<void> {
    mkdirSync(dirname(dest), { recursive: true });
    rmSync(dest, { force: true });
    try {
      if (await this.#start()) await this.#onThread(file, dest);
      else during('sqlite copy', () => { copySqliteHere(file, dest, this.#busy); });
    } catch (error) {
      rmSync(dest, { force: true });
      throw error;
    }
  }

  /** End the thread (a copy under way is refused). */
  async close(): Promise<void> {
    const thread = this.#thread;
    this.#thread = undefined;
    this.#ready = undefined;
    for (const pending of this.#pending.values()) pending.reject(new Error('the copier was closed'));
    this.#pending.clear();
    await thread?.terminate();
  }

  #onThread(file: string, dest: string): Promise<void> {
    const thread = this.#thread;
    if (thread === undefined) return Promise.reject(new Error('the copier was closed'));
    const id = this.#next++;
    return new Promise((done, fail) => {
      this.#pending.set(id, { resolve: done, reject: fail });
      // a copy under way keeps the process alive (the CLI waits on it); an idle thread doesn't
      thread.ref();
      thread.postMessage({ id, file, dest, busy: this.#busy });
    });
  }

  /** Start the thread once; false when it can't (copies then run here). */
  #start(): Promise<boolean> {
    this.#ready ??= new Promise<boolean>((ready) => {
      let thread: Worker;
      try {
        thread = new Worker(THREAD, { eval: true, workerData: { sqlite: resolve('better-sqlite3'), vec: resolve('sqlite-vec') } });
      } catch {
        ready(false);
        return;
      }
      this.#thread = thread;
      thread.unref();
      thread.on('message', (message: { ready?: boolean; id?: number; error?: string }) => {
        if (message.ready === true) { ready(true); return; }
        if (message.id === undefined) return;
        const pending = this.#pending.get(message.id);
        this.#pending.delete(message.id);
        if (this.#pending.size === 0) thread.unref();
        if (message.error === undefined) pending?.resolve();
        else pending?.reject(new Error(message.error));
      });
      const broken = (error: Error): void => {
        ready(false);
        if (this.#thread === thread) this.#thread = undefined;
        for (const pending of this.#pending.values()) pending.reject(error);
        this.#pending.clear();
      };
      thread.on('error', broken);
      thread.on('exit', (code) => { if (this.#pending.size > 0) broken(new Error(`the copy thread stopped (${String(code)})`)); else if (this.#thread === thread) { this.#thread = undefined; this.#ready = undefined; } });
    });
    return this.#ready;
  }
}

/** Copy one SQLite file off the event loop (a copier of its own, ended after). */
export async function copySqlite(file: string, dest: string, busy?: number): Promise<void> {
  const copier = new SqliteCopier(busy === undefined ? {} : { busy });
  try {
    await copier.copy(file, dest);
  } finally {
    await copier.close();
  }
}
