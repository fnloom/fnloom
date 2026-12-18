/**
 * The system's side of its store: opening it where the hub's welcome says (`StoreOpen`), running its migrations,
 * and holding the system's work until it is ready. Its state goes `preparing → migrating → ready`, or `failed` with
 * the error; each change is reported to the hub (`storeStatus`), and again on every welcome, so the hub knows when to
 * stop holding calls.
 *
 * `serve` takes no call that needs the store, and the `started` lifecycle doesn't run, until `ready`. A failed store
 * stays shut: the system keeps its link (so the admin sees why) and refuses what would need it.
 */
import { reject } from '@ayepi/core';
import {
  STORE_NOT_READY, storeNotReadyMessage, storePlacementProblems,
  type StoreDecl, type StoreEngine, type StoreMeasure, type StoreMigrations, type StoreOpen, type StoreState, type StoreStatusReport,
} from '@fnloom/core';
import type { StoreDb, StoreTransaction, SystemStore } from '../../store.ts';
import type { HubAccess } from '../link.ts';
import type { ScopedLog } from '../log.ts';
import { messageOf } from '../wire.ts';
import { openExternalStore, openHubStore, openLocalStore, type StoreConnection } from './engines.ts';
import { extended } from './extend.ts';
import { stableStore } from './stable.ts';
import { checkedMigrations, migrationStatus, runMigrations, type Migration } from './migrations.ts';
import { vectorSet, type AnyKysely, type StorePlace } from './vectors.ts';

/** How often a ready store is counted again for the Storage panel: every ten minutes. */
export const STORE_MEASURE_EVERY = 10 * 60_000;

/** What `serve` takes for a system with a store: its migrations, in order. */
export interface StoreServeOptions {
  readonly migrations: readonly Migration[];
}

/** What the keeper is built from. */
export interface StoreKeeperParts {
  readonly system: string;
  readonly decl: StoreDecl;
  readonly migrations: readonly Migration[];
  /** The instance's data folder, where a store with the system lives. */
  readonly dataDir: string;
  readonly hub: HubAccess;
  readonly log: ScopedLog;
  readonly now: () => number;
  /** Aborts when the system stops. */
  readonly signal: AbortSignal;
  /** How long a call waits for the store before it is refused (`FNLOOM_STORE_HOLD`). */
  readonly hold: number;
  /**
   * How long after a status report the hub didn't take it is sent again (doubling each time, up to 30 s); default
   * 1 s. The hub holds calls until it hears `ready`, so a lost report must not wait for the next welcome.
   */
  readonly resend?: number;
  /** Opens a placement's connection; default the real engines. Tests replace it. */
  readonly connect?: (open: StoreOpen) => Promise<StoreConnection>;
  /**
   * Opens the store with the system (the `system` placement) in place of SQLite in `<data>/store/store.db`: a test's
   * store in memory, or in a folder of its own. The other placements still open on the real engines.
   */
  readonly connectLocal?: () => Promise<StoreConnection>;
  /** The hub's drivers folder (`FNLOOM_STORE_DRIVERS`): a store finds its driver there (SQLite's, Postgres', SQL Server's) when the system has none. */
  readonly drivers?: string | undefined;
  /** How often a ready store's tables are counted again for the Storage panel (`STORE_MEASURE_EVERY`). */
  readonly measureEvery?: number;
}

/** A placement as a key, to tell whether the hub moved the store since it was opened. */
function placementKey(open: StoreOpen): string {
  return open.placement === 'external' ? `external:${open.engine}:${open.schema}:${open.connection}` : open.placement;
}

/** The engine a placement opens on. */
function engineOf(open: StoreOpen): StoreEngine {
  return open.placement === 'external' ? open.engine : 'sqlite';
}

/** `ctx.store` over an open connection: its Kysely with `vectors` and transactions that carry vectors too. */
export function systemStore(db: AnyKysely, place: StorePlace): SystemStore<StoreDb> {
  const store = extended(db, {
    engine: place.engine,
    vectors: (name: string) => vectorSet(db, place, name),
    transaction: () => ({
      execute: <T>(fn: (tx: StoreTransaction<StoreDb>) => Promise<T>): Promise<T> => db.transaction().execute((trx) => {
        const tx = extended(trx, { vectors: (name: string) => vectorSet(trx, place, name) });
        // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- Kysely over the store's tables, whatever the migrations made; the system's table type is its own word for them
        return fn(tx as unknown as StoreTransaction<StoreDb>);
      }),
    }),
  });
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- as above: the store's Kysely, typed by the tables the system says its migrations make
  return store as unknown as SystemStore<StoreDb>;
}

/** Opens, migrates and keeps one instance's store, and says how it stands. */
export class StoreKeeper {
  readonly #parts: StoreKeeperParts;
  readonly #migrations: readonly Migration[];
  #state: StoreState = 'preparing';
  #engine: StoreEngine = 'sqlite';
  #status: StoreMigrations = { applied: [], pending: [] };
  #error: string | undefined;
  #key: string | undefined;
  #connection: StoreConnection | undefined;
  #store: SystemStore<StoreDb> | undefined;
  #opening: Promise<void> | undefined;
  /** The last count of its tables (and size), sent with every report once it is ready. */
  #measure: StoreMeasure | undefined;
  #measuring: ReturnType<typeof setInterval> | undefined;
  readonly #waiters = new Set<() => void>();
  /** The report sent again after one the hub didn't take; replaced by every newer report. */
  #resend: ReturnType<typeof setTimeout> | undefined;
  /** How many reports were sent, so a failed one is only sent again when nothing newer went since. */
  #sends = 0;
  /** `ctx.store`: one object for the keeper's life, forwarding to whichever connection is open (`stable.ts`). */
  readonly #stable: SystemStore<StoreDb>;

  constructor(parts: StoreKeeperParts) {
    this.#parts = parts;
    this.#migrations = checkedMigrations(parts.migrations);
    this.#status = { applied: [], pending: this.#migrations.map((m) => m.id) };
    parts.signal.addEventListener('abort', () => { this.#stopMeasuring(); }, { once: true });
    this.#stable = stableStore({
      whenReady: () => this.whenReady(),
      current: () => {
        const connection = this.#connection;
        const store = this.#store;
        return this.#state === 'ready' && connection !== undefined && store !== undefined ? { db: connection.db, store } : undefined;
      },
      // the open connection's own engine (a test's stand-in database says sqlite), else the one it is opening on
      engine: () => this.#connection?.place.engine ?? this.#engine,
    });
  }

  get state(): StoreState { return this.#state; }

  /**
   * `ctx.store`: the same object for the system's whole life. Each statement waits until the store is ready (through
   * `preparing`, `migrating` and a move), as a held call does, then runs on the connection open then; so code that
   * kept it (a timer set up in `started`) goes on working after a move.
   */
  get store(): SystemStore<StoreDb> { return this.#stable; }

  /** The status as reported to the hub. */
  report(): StoreStatusReport {
    return {
      state: this.#state, engine: this.#engine, migrations: this.#status, ...(this.#error === undefined ? {} : { error: this.#error }),
      ...(this.#measure === undefined || this.#state !== 'ready' ? {} : { measure: this.#measure }),
    };
  }

  /**
   * Count the store's tables (and size its file) and tell the hub, for the Storage panel: once it is ready, then every
   * `measureEvery` while it stays ready. A store on the hub isn't counted here (the hub holds the file and counts it).
   * A count that fails is logged and left out; it never changes the store's state.
   */
  async measure(): Promise<void> {
    const connection = this.#connection;
    if (this.#state !== 'ready' || connection?.measure === undefined) { return; }
    try {
      this.#measure = await connection.measure(this.#parts.now());
    } catch (error) {
      this.#parts.log.warn('store.measure-failed', { error: messageOf(error) });
      return;
    }
    await this.#send();
  }

  #startMeasuring(): void {
    this.#stopMeasuring();
    if (this.#connection?.measure === undefined) { return; }
    const every = this.#parts.measureEvery ?? STORE_MEASURE_EVERY;
    this.#measuring = setInterval(() => { void this.measure(); }, every);
    this.#measuring.unref();
  }

  #stopMeasuring(): void {
    if (this.#measuring !== undefined) { clearInterval(this.#measuring); }
    this.#measuring = undefined;
  }

  /**
   * Open the store where the hub says (the welcome's `store`, with the system when absent), once: a later welcome with
   * the same placement only reports the status again, unless the store failed, when it tries again (the database may
   * be back; a refused migration fails the same way). Resolves when it is ready or has failed.
   */
  open(where: StoreOpen | undefined): Promise<void> {
    const open = where ?? { placement: 'system' };
    const key = placementKey(open);
    if (this.#key === key && this.#opening !== undefined && this.#state !== 'failed') {
      if (this.#state === 'ready') { void this.#send(); }
      return this.#opening;
    }
    const previous = this.#opening ?? Promise.resolve();
    // from now on nothing reaches for the store being swapped: `store` is undefined until it is ready again
    if (this.#state === 'ready') { this.#state = 'preparing'; }
    this.#key = key;
    this.#opening = previous.then(() => this.#open(open));
    return this.#opening;
  }

  /**
   * Wait until the store is ready, for a call that needs it: refused at once when it failed, and once the wait (the
   * hold) runs out, with "<system> is getting its storage ready".
   */
  async whenReady(signal?: AbortSignal): Promise<void> {
    if (this.#state === 'ready') { return; }
    if (this.#state === 'failed') { throw reject(503, STORE_NOT_READY, `${this.#parts.system} can't open its store: ${this.#error ?? 'it failed'}`); }
    const ready = await new Promise<boolean>((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        this.#waiters.delete(check);
        signal?.removeEventListener('abort', aborted);
      };
      const check = (): void => {
        if (this.#state !== 'ready' && this.#state !== 'failed') { return; }
        done();
        resolve(this.#state === 'ready');
      };
      const aborted = (): void => { done(); resolve(false); };
      const timer = setTimeout(aborted, this.#parts.hold);
      this.#waiters.add(check);
      signal?.addEventListener('abort', aborted, { once: true });
    });
    if (ready) { return; }
    // read again: the store may have failed while the call waited
    if (this.state === 'failed') { throw reject(503, STORE_NOT_READY, `${this.#parts.system} can't open its store: ${this.#error ?? 'it failed'}`); }
    throw reject(503, STORE_NOT_READY, storeNotReadyMessage(this.#parts.system));
  }

  /** The open connection, while the store is ready (a move reads its vector sets before it starts). */
  get connection(): StoreConnection | undefined { return this.#state === 'ready' ? this.#connection : undefined; }

  /** The system's migrations, as checked. */
  get migrations(): readonly Migration[] { return this.#migrations; }

  /**
   * Close the store for a move: it reports `moving`, and calls that need it wait (the hub holds them too) until it is
   * opened again with `resume`.
   */
  async suspend(): Promise<void> {
    await this.#opening?.catch(() => undefined);
    const connection = this.#connection;
    this.#connection = undefined;
    this.#store = undefined;
    this.#key = undefined;
    await this.#set('moving');
    await connection?.close().catch(() => undefined);
  }

  /** Open the store again after a move: on its new placement, or on the old one when the move was given up. */
  resume(open: StoreOpen): Promise<void> {
    this.#key = undefined;
    return this.open(open);
  }

  /** Open a placement's connection the way the keeper does (the real engines, or a test's `connect`). */
  connect(open: StoreOpen): Promise<StoreConnection> {
    return (this.#parts.connect ?? ((where) => this.#connect(where)))(open);
  }

  /**
   * Get the store ready for the hub to copy the data folder (an export): a store with the system folds its
   * write-ahead log into `store.db`, so the copy holds the whole store even if it catches the file without its log.
   * Nothing to do for a store on the hub or in an external database, or one not open.
   */
  async checkpoint(): Promise<void> {
    const connection = this.connection;
    if (connection?.checkpoint === undefined) { return; }
    await connection.checkpoint();
  }

  /** Close the store (the system is stopping). */
  async close(): Promise<void> {
    this.#stopMeasuring();
    clearTimeout(this.#resend);
    this.#resend = undefined;
    await this.#opening?.catch(() => undefined);
    const connection = this.#connection;
    this.#connection = undefined;
    this.#store = undefined;
    await connection?.close();
  }

  async #open(open: StoreOpen): Promise<void> {
    const { log, decl } = this.#parts;
    if (this.#connection !== undefined) {
      // the hub moved the store: close it here before opening it there, saying it isn't ready first so nothing
      // reaches for the store while it is closed
      await this.#set('preparing');
      await this.#connection.close().catch(() => undefined);
      this.#connection = undefined;
      this.#store = undefined;
    }
    this.#stopMeasuring();
    this.#measure = undefined;
    this.#engine = engineOf(open);
    this.#error = undefined;
    await this.#set('preparing');
    const problems = storePlacementProblems(decl, open);
    if (problems.length > 0) {
      await this.#fail(problems.join(' '));
      return;
    }
    let connection: StoreConnection;
    try {
      connection = await this.connect(open);
    } catch (error) {
      await this.#fail(`It couldn't be opened: ${messageOf(error)}`);
      return;
    }
    let snapshot: string | undefined;
    try {
      this.#status = await runMigrations(connection, this.#migrations, {
        beforePending: async (before) => {
          this.#status = before;
          await this.#set('migrating');
          snapshot = await connection.snapshot?.();
          log.info('store.migrating', { pending: [...before.pending], ...(snapshot === undefined ? {} : { snapshot }) });
        },
      });
    } catch (error) {
      // put back from a snapshot, the store is as it was before the pending ones (the status kept at `beforePending`);
      // otherwise it says itself (a refused record, or an engine whose migrations ran in one transaction)
      if (snapshot === undefined) { this.#status = await migrationStatus(connection.db, this.#migrations).catch(() => this.#status); }
      if (snapshot !== undefined && connection.restore !== undefined) {
        try {
          await connection.restore(snapshot);
          log.warn('store.restored', { snapshot });
        } catch (restoreError) {
          log.error('store.restore-failed', { snapshot, error: messageOf(restoreError) });
        }
      } else {
        await connection.close().catch(() => undefined);
      }
      await this.#fail(messageOf(error));
      return;
    }
    this.#connection = connection;
    this.#store = systemStore(connection.db, connection.place);
    log.info('store.ready', { engine: this.#engine, applied: this.#status.applied.length });
    this.#measure = undefined;
    await this.#set('ready');
    // counted after it says ready, so a large store never keeps its calls waiting
    void this.measure();
    this.#startMeasuring();
  }

  /** Open a placement on the real engines. */
  #connect(open: StoreOpen): Promise<StoreConnection> {
    const { dataDir, hub, now, signal, decl, connectLocal, drivers } = this.#parts;
    switch (open.placement) {
      case 'system': return connectLocal === undefined ? openLocalStore(dataDir, now, drivers) : connectLocal();
      case 'hub': return openHubStore(hub, signal);
      case 'external': return openExternalStore(open.engine, open.connection, open.schema, decl.vectors, drivers);
    }
  }

  async #fail(error: string): Promise<void> {
    this.#error = error;
    this.#parts.log.error('store.failed', { engine: this.#engine, error });
    await this.#set('failed');
  }

  async #set(state: StoreState): Promise<void> {
    this.#state = state;
    for (const waiter of [...this.#waiters]) { waiter(); }
    await this.#send();
  }

  /**
   * Tell the hub how the store stands, if it is there to hear it (every welcome sends it again). A report the hub
   * didn't take is sent again after a wait, doubling, until it is taken or a newer report replaces it.
   */
  async #send(attempt = 0): Promise<void> {
    clearTimeout(this.#resend);
    this.#resend = undefined;
    const hub = this.#parts.hub.now();
    if (hub === undefined || this.#parts.signal.aborted) { return; }
    const report = this.report();
    this.#sends += 1;
    const sent = this.#sends;
    try {
      await hub.call('storeStatus', report);
    } catch (error) {
      this.#parts.log.warn('store.status-failed', { error: messageOf(error), attempt });
      // only when nothing newer was sent meanwhile
      if (this.#sends !== sent) { return; }
      const wait = Math.min(30_000, (this.#parts.resend ?? 1_000) * 2 ** attempt);
      const timer = setTimeout(() => { void this.#send(attempt + 1); }, wait);
      timer.unref();
      this.#resend = timer;
    }
  }
}
