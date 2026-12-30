/**
 * The sync engine (`@fnloom/sdk/server/sync`): keeps a copy of a service's items as the person's own hub records,
 * per account and scope, with a delta cursor per scope in the system's store. A system gives it a `SyncSource` (how
 * its service lists a scope: a full copy newest first, then changes from a cursor) and its record type, and maps the
 * sync fns (`@fnloom/sdk/sync`) to the engine's methods.
 *
 * How it runs:
 *
 * - **Turning on** (`on`, in the person's `sync_on` run) keeps the scope's row and saves the person's fn of the
 *   system's `sync` kind (`hub/fns_save`), which the timer starts.
 * - **The timer** (`start`, from `lifecycle.started`) looks every `tick` for scopes that are due and starts each
 *   owner's sync fn as them (`ctx.runs.start`, background priority, one key per owner and minute). That run calls the
 *   system's `sync_now` for each due account, so it has the person's fresh token (a run's connection is the hub's to
 *   give; a system has none of its own between runs).
 * - **A pass** (`now`, in `sync_now`) reads pages of each due scope: the full copy (newest first, within "how far
 *   back") until the service gives a cursor, then the changes from it. A cursor the service no longer knows
 *   (`SyncExpired`) starts a full copy over, which removes at its end what it didn't see. Each pass reads at most
 *   `pageBudget` items a scope; a scope with more is due again at once.
 * - **Records** are written through the system's own context (never the run's), each as the person who owns the
 *   sync, keyed by the item's id at the service (`sync_items`), and updated in place: `ext` is read back and kept.
 *   An item that didn't change isn't written again.
 * - **Off** keeps the copy, marked `syncing: false` (a chore the timer finishes in the background); **delete** removes
 *   it the same way.
 * - **Problems** are kept per scope (`error`); a busy service waits longer each time (up to an hour). Every change
 *   to the settings or state takes effect at once: the timer reads the rows each tick and a pass reads each scope's
 *   row before each page.
 */
import { createHash } from 'node:crypto';
import { KindDescription, QualifiedName, type ActorId, type Json, type JsonObject, type RunConnection } from '@fnloom/core';
import type { Data, KindFn, Own, StoredRecord, StoredType, SystemCtx } from '../../ctx.ts';
import type { AnyKindRef, AnyPageRef } from '../../refs.ts';
import type { SystemStore } from '../../store.ts';
import { eventRef, type EventPayloadOf } from '../../event.ts';
import { syncEvents } from '../../sync/events.ts';
import { SYNC_DEFAULT_EVERY, SYNC_MIN_EVERY, type SyncScopeStatusValue, type SyncStatusValue, type SyncWords } from '../../sync/shapes.ts';
import { keyOf, SyncRows, type ItemRow, type ScopeRow, type SyncDb, type SyncSettings } from './store.ts';

/** One item of a page: its id at the service, its date (for "how far back"), and its record's own fields. */
export interface SyncItem {
  readonly id: string;
  /** When it is (received, starts), ms; an item older than the window is not added. */
  readonly at?: number | undefined;
  /** Its record's fields (JSON: the system's record shape). */
  readonly value: Readonly<Record<string, unknown>>;
}

/** A page of a scope's listing. */
export interface SyncPage {
  readonly items: readonly SyncItem[];
  /** Items gone from the scope (deleted, moved out). */
  readonly removed?: readonly string[];
  /** More of this listing to read: where it goes on. */
  readonly next?: string;
  /** The listing is done: where the next one (the changes since) starts. */
  readonly cursor?: string;
  /** About how many the whole listing holds, when the service says (the backlog of a full copy). */
  readonly estimate?: number;
}

/** A scope as the service names it. */
export interface SyncScopeRef {
  readonly id: string;
  readonly name: string;
}

/** What a page read is asked. */
export interface SyncRead {
  readonly scope: SyncScopeRef;
  readonly settings: SyncSettings;
  /** `full`: the full copy (`position` undefined starts it); `delta`: the changes from `position`. */
  readonly phase: 'full' | 'delta';
  readonly position?: string | undefined;
  readonly now: number;
}

/** How a service lists a scope, with a client for one run (`C`, made by the system from the run's connection). */
export interface SyncSource<C> {
  /** The scope a person named (a name or an id): its id and name. Throws `SyncRefused` for one there isn't. */
  scope(client: C, named: string): Promise<SyncScopeRef>;
  /** The next page. Throws `SyncExpired` when a delta cursor is too old. */
  page(client: C, read: SyncRead): Promise<SyncPage>;
}

/** A delta cursor the service no longer knows: the scope copies everything again. */
export class SyncExpired extends Error {
  override readonly name = 'SyncExpired';
}

/** A sync fn refused, with a code (the caller's mistake). */
export class SyncRefused extends Error {
  override readonly name = 'SyncRefused';
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** The clock the engine reads (a test's fake one). */
export interface SyncClock {
  now(): number;
}

/** What a sync fn's run gives the engine. */
export interface SyncRun {
  readonly connection: RunConnection | undefined;
  /** The person the run is for; their IANA time zone, when known, is the one a service's times are read in. */
  readonly run: { readonly user: { readonly id: ActorId; readonly timeZone?: string | undefined } };
  readonly store: unknown;
}

/** What a run of the `sync` kind gives the engine. */
export interface SyncKindCtx<R> {
  readonly run: { readonly user: { readonly id: ActorId } };
  readonly store: unknown;
  call(fn: QualifiedName, args: Json, options?: { key?: string; background?: boolean }): { readonly settled: Promise<{ readonly status: string } & ({ readonly error: { readonly message: string } } | object)> };
  done(result: Json): R;
}

/** What `sync_on` gives the engine, besides its run. */
export interface SyncOnArgs {
  readonly scopes: readonly string[];
  readonly backDays?: number | undefined;
  readonly aheadDays?: number | undefined;
  readonly keep?: string | undefined;
  readonly attachments?: boolean | undefined;
  readonly everyMinutes?: number | undefined;
}

/** How the engine saves the person's fn of the `sync` kind (`hub/fns_save`, the `sync_on` fn's dep). */
export type SaveSyncFn = (input: { kind: string; name: string; description: string; payload: Json; tags: string[]; replace: boolean }) => Promise<unknown>;

/** What the engine is built from. */
export interface SyncEngineOptions<C> {
  readonly words: SyncWords;
  /** The record type (`contract.types.…`). */
  readonly type: StoredType<unknown>;
  /** The `sync` kind (`contract.kinds.sync`). */
  readonly kind: AnyKindRef;
  readonly source: SyncSource<C>;
  readonly clock?: SyncClock;
  /** How often the timer looks for due scopes (ms; 30 s). */
  readonly tick?: number;
  /** The most items a pass reads of one scope (500). */
  readonly pageBudget?: number;
  /** The most record changes a chore makes a tick (500). */
  readonly choreBudget?: number;
  /** The most room one person's copy may take, in bytes (an admin's limit); undefined: no limit. Default: the config's `syncMaxMegabytes`. */
  readonly maxBytes?: (config: unknown) => number | undefined;
  /**
   * Told of each item a pass wrote or took out, for the system's own per-item events (a kit's: `event.created`,
   * `mail.received`): added, changed (with the record's value before) or removed (with its last value), in the phase
   * of the pass that read it. A full copy's items come as `full`, and the kits tell nothing of them (a first copy of
   * 50,000 items fires no 50,000 events). Never fails the pass: a throw is logged.
   */
  readonly onItem?: (change: SyncItemChange, ctx: SyncItemCtx) => Promise<void>;
}

/** What `onItem` is handed of the system's context: its events, its data and its log. */
export type SyncItemCtx = Pick<SystemCtx, 'emit' | 'events' | 'data' | 'log'>;

/** An item a pass wrote or took out (`SyncEngineOptions.onItem`). */
export interface SyncItemChange {
  readonly kind: 'added' | 'changed' | 'removed';
  /** `full`: the item came with a copy of everything (the first, or one started again); `delta`: with the changes since. */
  readonly phase: 'full' | 'delta';
  /** The person whose copy it is (the scope's owner). */
  readonly owner: string;
  /** The account as the service names it (an email), and its id. */
  readonly account: string;
  readonly accountId: string;
  /** The scope it came from. */
  readonly scope: SyncScopeRef;
  /** The item's id at the service. */
  readonly item: string;
  /** Its record. */
  readonly record: string;
  /** The record's value before (a change or a removal), as stored. */
  readonly before?: Readonly<Record<string, unknown>> | undefined;
  /** Its value now (an addition or a change), as stored. */
  readonly after?: Readonly<Record<string, unknown>> | undefined;
}

/** Bytes in words. */
export function bytesWords(bytes: number): string {
  if (bytes < 1_024) { return `${String(bytes)} B`; }
  if (bytes < 1_048_576) { return `${(bytes / 1_024).toFixed(1)} KB`; }
  if (bytes < 1_073_741_824) { return `${(bytes / 1_048_576).toFixed(1)} MB`; }
  return `${(bytes / 1_073_741_824).toFixed(2)} GB`;
}

/** A duration in words (3 min, 2 h, 4 days). */
function ageWords(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  if (minutes < 60) { return `${String(minutes)} min`; }
  const hours = Math.round(minutes / 60);
  if (hours < 48) { return `${String(hours)} h`; }
  return `${String(Math.round(hours / 24))} days`;
}

const iso = (ms: number | undefined): string | undefined => (ms === undefined ? undefined : new Date(ms).toISOString());

/** A value without the fields a sync stamps each time, hashed: an item that hashes the same isn't written again. */
function hashOf(value: JsonObject): string {
  const { syncedAt: _at, syncing: _syncing, ...rest } = value;
  return createHash('sha256').update(JSON.stringify(rest)).digest('hex').slice(0, 32);
}

/** The system context the engine keeps (its data, runs, store and log). */
type SyncSystemCtx = SystemCtx<unknown, Own<AnyKindRef, AnyPageRef, SystemStore<SyncDb>>>;

/** The longest wait after busy answers (an hour). */
const MAX_BUSY_WAIT = 3_600_000;
/** How long a started background run may take before its scopes are due again (15 min). */
const STARTED_FOR = 15 * 60_000;
/** How long after a pass with more to read the scope is due again (10 s). */
const MORE_SOON = 10_000;
/** How many pending service ids one look for their records names (`#adopt`). */
const ADOPT_AT_ONCE = 100;

/** What a page did, and what the store should keep of it (`SyncRows.commitPage`). */
interface PageDone {
  added: number;
  changed: number;
  removed: number;
  /** How the scope's item count and bytes move. */
  items: number;
  bytes: number;
  /** The item rows to put, and the ids of those to remove. */
  readonly rows: ItemRow[];
  readonly dropped: string[];
  /** The first save the hub refused (after the rest of the page was done). */
  failed?: Error;
}

/** One item of a page, as the page means to write it. */
interface ItemPlan {
  readonly item: SyncItem;
  /** Its item row's id. */
  readonly id: string;
  readonly had: ItemRow | undefined;
  /** Its record was found by its service id (a save whose answer was lost, `ScopeRow.pending`): new to the system. */
  readonly adopted: boolean;
  readonly value: JsonObject;
  readonly hash: string;
  readonly bytes: number;
  /** It is new, or changed, or was frozen: its record is saved. */
  readonly write: boolean;
  /** Its record once saved. */
  record?: string;
}

/** A record's value as an object, or undefined (gone, or not an object). */
function objectOf(value: unknown): Readonly<Record<string, unknown>> | undefined {
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- a record's value is a JSON object (the system's record shape)
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Readonly<Record<string, unknown>> : undefined;
}

/** The sync engine of one system. */
export class SyncEngine<C> {
  readonly #o: SyncEngineOptions<C>;
  readonly #clock: SyncClock;
  #ctx: SyncSystemCtx | undefined;
  #timer: ReturnType<typeof setInterval> | undefined;
  #ticking: Promise<void> | undefined;
  /** Each owner's fn of the `sync` kind, as `kindFns` last listed them. */
  #fns = new Map<string, KindFn<AnyKindRef>>();
  #listed = 0;

  constructor(options: SyncEngineOptions<C>) {
    this.#o = options;
    this.#clock = options.clock ?? { now: () => Date.now() };
  }

  get words(): SyncWords {
    return this.#o.words;
  }

  // ─── the timer ──────────────────────────────────────────────────────────────

  /** Keep the system's context (records are written through it) and start the timer. Call from `lifecycle.started`. */
  start(ctx: unknown): void {
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the system's own ctx; the engine uses its data, runs, store and log
    this.#ctx = ctx as SyncSystemCtx;
    this.#listed = 0;
    if (this.#timer !== undefined || this.#o.tick === 0) { return; }
    this.#timer = setInterval(() => { void this.tick(); }, this.#o.tick ?? 30_000);
    this.#timer.unref();
  }

  /** Stop the timer. Call from `lifecycle.stopping`. */
  async stop(): Promise<void> {
    if (this.#timer !== undefined) { clearInterval(this.#timer); }
    this.#timer = undefined;
    await this.#ticking;
  }

  /** One look: start a background run for each owner with scopes due, and do some of the chores (freeze, delete). */
  async tick(): Promise<void> {
    if (this.#ticking !== undefined) { return this.#ticking; }
    this.#ticking = this.#tick().catch((error: unknown) => {
      this.#ctx?.log.warn('sync.tick.failed', { error: error instanceof Error ? error.message : String(error) });
    }).finally(() => { this.#ticking = undefined; });
    return this.#ticking;
  }

  async #tick(): Promise<void> {
    const ctx = this.#system();
    const rows = this.#rows(ctx.store);
    const now = this.#clock.now();
    const scopes = await rows.scopes();
    const due = new Map<string, ScopeRow[]>();
    for (const row of scopes) {
      if (!this.#due(row, now)) { continue; }
      due.set(row.owner, [...due.get(row.owner) ?? [], row]);
    }
    for (const [owner, owned] of due) {
      const fn = await this.#fnOf(owner);
      if (fn === undefined) {
        for (const row of owned) { await rows.putScope({ ...row, error: `The background sync has no fn to run as you: turn the sync on again (${this.#o.words.system}/sync_on).`, errorAt: now, nextDue: now + this.#every(row) }); }
        continue;
      }
      try {
        await ctx.runs.start(fn, { args: {}, key: `sync:${owner}:${String(Math.floor(now / 60_000))}`, priority: 'background' });
        for (const row of owned) { await rows.putScope({ ...row, started: now }); }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        for (const row of owned) { await rows.putScope({ ...row, error: `The background sync couldn't start: ${message}`, errorAt: now, nextDue: now + this.#every(row) }); }
      }
    }
    await this.chores(this.#o.choreBudget ?? 500);
  }

  /** Whether a scope should sync now: on, due, and no background run started for it lately. */
  #due(row: ScopeRow, now: number): boolean {
    if (row.state !== 'on' || row.chore !== undefined) { return false; }
    if (row.started !== undefined && row.started > now - STARTED_FOR) { return false; }
    return (row.nextDue ?? 0) <= now;
  }

  #every(row: ScopeRow): number {
    return Math.max(SYNC_MIN_EVERY, row.settings.everyMinutes) * 60_000;
  }

  /** An owner's fn of the `sync` kind (listing them again when the owner isn't known, at most every minute). */
  async #fnOf(owner: string): Promise<KindFn<AnyKindRef> | undefined> {
    const now = this.#clock.now();
    if (!this.#fns.has(owner) && now - this.#listed > 60_000) {
      const ctx = this.#system();
      const found = new Map<string, KindFn<AnyKindRef>>();
      let cursor: string | undefined;
      do {
        const page = await ctx.runs.kindFns(this.#o.kind, cursor === undefined ? {} : { cursor });
        for (const fn of page.items) { if (!fn.removed) { found.set(fn.owner, fn); } }
        cursor = page.cursor;
      } while (cursor !== undefined);
      this.#fns = found;
      this.#listed = now;
    }
    return this.#fns.get(owner);
  }

  /** The `sync` kind's description: no args; it calls `sync_now`; it only reads the service. */
  describeKind(): Promise<KindDescription> {
    return Promise.resolve(KindDescription.parse({
      args: { name: 'obj', props: {} },
      returns: { name: 'any' },
      deps: [QualifiedName.parse(`${this.#o.words.system}/sync_now`)],
      operations: { cancel: true, pause: false, undo: false, background: true },
      // it reads the service (sync_now) and refreshes the person's own copy, changing nothing at the service
      effects: { mode: 'read', free: true },
      examples: [{ args: {}, note: 'Brings the person\'s synced copy up to date now.' }],
    }));
  }

  /** A run of the `sync` kind (the background sync, as its owner): `sync_now` for each of their accounts due. */
  async runKind<R>(ctx: SyncKindCtx<R>): Promise<R> {
    const syncNow = QualifiedName.parse(`${this.#o.words.system}/sync_now`);
    const rows = this.#rows(ctx.store);
    const now = this.#clock.now();
    const owner = ctx.run.user.id;
    const accounts = [...new Set((await rows.scopes({ owner })).filter((row) => row.state === 'on' && row.chore === undefined && ((row.nextDue ?? 0) <= now || row.started !== undefined)).map((row) => row.account))];
    const failed: string[] = [];
    for (const account of accounts) {
      const settled = await ctx.call(syncNow, { account, due: true }, { key: `sync:${account}` }).settled;
      if (settled.status !== 'done') { failed.push(`${account}: ${'error' in settled ? settled.error.message : settled.status}`); }
    }
    return ctx.done({ accounts: accounts.length, failed });
  }

  // ─── the fns ────────────────────────────────────────────────────────────────

  /** How the person's syncs stand (`sync_status`). */
  async status(run: SyncRun, note?: string): Promise<SyncStatusValue> {
    const rows = this.#rows(run.store);
    const now = this.#clock.now();
    const syncs = (await rows.scopes({ owner: run.run.user.id })).map((row) => this.#view(row, now));
    return { syncs, ...(note === undefined ? {} : { note }) };
  }

  /** The preview of `sync_on`: what is copied, how far back, what is kept, how often. */
  async onCard(run: SyncRun, client: C, args: SyncOnArgs): Promise<{ title: string; text: string }> {
    const w = this.#o.words;
    const account = this.#account(run);
    const scopes = await Promise.all(args.scopes.map((named) => this.#o.source.scope(client, named)));
    const settings = this.#settings(args, undefined);
    const lines = [
      `Keep a copy of your ${w.service} ${w.items} from ${account.label}, in: ${scopes.map((one) => one.name).join(', ')}.`,
      `How far back: ${settings.backDays === 0 ? 'everything' : `${String(settings.backDays)} days`}${settings.aheadDays === undefined ? '' : `, and ${String(settings.aheadDays)} days ahead`}.`,
      `What is kept of each: ${settings.keep}${settings.attachments === true ? ', with attachment names and sizes' : ''}.`,
      `How often: every ${String(settings.everyMinutes)} minutes, in the background, as you.`,
      `The copy is kept on this hub as your own ${w.record} records (only you see them), searchable by words and meaning. Turning it off keeps a frozen copy until you delete it.`,
    ];
    return { title: `Sync ${w.service} (${account.label})`, text: lines.join('\n') };
  }

  /** Turn syncs on (`sync_on`), saving the person's background fn with `saveFn`. */
  async on(run: SyncRun, client: C, args: SyncOnArgs, saveFn: SaveSyncFn): Promise<SyncStatusValue> {
    const rows = this.#rows(run.store);
    const account = this.#account(run);
    const owner = run.run.user.id;
    const now = this.#clock.now();
    const turned: string[] = [];
    for (const named of args.scopes) {
      const scope = await this.#o.source.scope(client, named);
      const id = keyOf(account.id, scope.id);
      const had = await rows.scope(id);
      const settings = this.#settings(args, had?.settings);
      if (had !== undefined && had.owner !== owner) { throw new SyncRefused('not-yours', `The ${this.#o.words.scope} ${scope.name} of ${account.label} syncs for someone else.`); }
      const fresh: ScopeRow = had === undefined
        ? { id, owner, account: account.id, accountLabel: account.label, scope: scope.id, name: scope.name, state: 'on', settings, phase: 'full', pass: 1, items: 0, bytes: 0, nextDue: now, created: now }
        // one that was off copies again (keeping ext); one that was on keeps its place, with the new settings
        : had.state === 'off'
          ? { ...had, name: scope.name, accountLabel: account.label, state: 'on', settings, phase: 'full', position: undefined, pass: had.pass + 1, reconcile: true, copied: 0, chore: undefined, nextDue: now, started: undefined, error: undefined, errorAt: undefined }
          : { ...had, name: scope.name, accountLabel: account.label, state: 'on', settings, nextDue: Math.min(had.nextDue ?? now, now + settings.everyMinutes * 60_000) };
      // a wider window than before copies again from the start
      const wider = had !== undefined && had.state !== 'off' && (window(settings) > window(had.settings) || settings.keep !== had.settings.keep || settings.attachments !== had.settings.attachments);
      await rows.putScope(wider ? { ...fresh, phase: 'full', position: undefined, pass: fresh.pass + 1, reconcile: true, copied: 0, nextDue: now } : fresh);
      await this.#emit('sync.turned_on', { person: owner, account: account.label, scope: scope.name, by: owner });
      turned.push(scope.name);
    }
    await saveFn({
      kind: this.#o.kind.name, name: backgroundName(owner), description: `Keeps ${this.#o.words.service} copies up to date for their owner, in the background.`,
      payload: {}, tags: ['sync'], replace: true,
    });
    this.#fns.delete(owner);
    this.#listed = 0;
    return this.status(run, `Sync is on for ${turned.join(', ')} (${account.label}); the first copy runs in the background.`);
  }

  /** Pause, resume, turn off or start over some of an account's syncs. */
  async change(run: SyncRun, scopes: readonly string[] | undefined, to: 'pause' | 'resume' | 'off' | 'start-over'): Promise<SyncStatusValue> {
    const rows = this.#rows(run.store);
    const now = this.#clock.now();
    const chosen = await this.#chosen(run, scopes);
    const changed: string[] = [];
    for (const row of chosen) {
      switch (to) {
        case 'pause':
          if (row.state !== 'on') { continue; }
          await rows.putScope({ ...row, state: 'paused', started: undefined });
          break;
        case 'resume':
          if (row.state !== 'paused') { continue; }
          await rows.putScope({ ...row, state: 'on', nextDue: now, error: undefined, errorAt: undefined });
          break;
        case 'off':
          if (row.state === 'off') { continue; }
          await rows.putScope({ ...row, state: 'off', started: undefined, nextDue: undefined, chore: { kind: 'freeze' } });
          break;
        case 'start-over':
          if (row.state === 'off') { throw new SyncRefused('off', `${row.name} is off: turn it on again (${this.#o.words.system}/sync_on) to copy it again.`); }
          await rows.putScope({ ...row, phase: 'full', position: undefined, pass: row.pass + 1, reconcile: true, copied: 0, backlog: undefined, nextDue: now, error: undefined, errorAt: undefined });
          break;
      }
      changed.push(row.name);
      const words = { person: row.owner, account: row.accountLabel, scope: row.name };
      await (to === 'start-over'
        ? this.#emit('sync.restarted', { ...words, why: 'its owner asked to copy it again' })
        : this.#emit(({ pause: 'sync.paused', resume: 'sync.resumed', off: 'sync.turned_off' } as const)[to], { ...words, by: run.run.user.id }));
    }
    if (to === 'off') { await this.chores(this.#o.choreBudget ?? 500); }
    const done = { pause: 'Paused', resume: 'Resumed', off: 'Turned off (the copy is kept, frozen)', 'start-over': 'Starting over' }[to];
    return this.status(run, changed.length === 0 ? 'Nothing to change.' : `${done}: ${changed.join(', ')}.`);
  }

  /** The preview of `sync_delete_records`. */
  async deleteCard(run: SyncRun, scopes: readonly string[] | undefined): Promise<{ title: string; text: string }> {
    const chosen = (await this.#chosen(run, scopes)).filter((row) => row.state === 'off');
    if (chosen.length === 0) { throw new SyncRefused('not-off', 'Only the copy of a sync that is off is deleted: turn it off first (sync_off).'); }
    const count = chosen.reduce((sum, row) => sum + row.items, 0);
    return {
      title: `Delete ${String(count)} synced ${this.#o.words.record} records`,
      text: `Deletes the copy of ${chosen.map((row) => `${row.name} (${row.accountLabel})`).join(', ')}: ${String(count)} records, with any fields other processes added to them. Nothing at ${this.#o.words.service} changes.`,
    };
  }

  /** Delete the copy of syncs that are off (`sync_delete_records`). */
  async deleteRecords(run: SyncRun, scopes: readonly string[] | undefined): Promise<SyncStatusValue> {
    const rows = this.#rows(run.store);
    const chosen = await this.#chosen(run, scopes);
    const off = chosen.filter((row) => row.state === 'off');
    if (off.length === 0) { throw new SyncRefused('not-off', 'Only the copy of a sync that is off is deleted: turn it off first (sync_off).'); }
    for (const row of off) {
      await rows.putScope({ ...row, chore: { kind: 'delete' } });
      await this.#emit('sync.records_deleted', { person: row.owner, account: row.accountLabel, scope: row.name, by: run.run.user.id, count: row.items });
    }
    await this.chores(this.#o.choreBudget ?? 500);
    return this.status(run, `Deleting the copy of ${off.map((row) => row.name).join(', ')}.`);
  }

  /**
   * Sync now (`sync_now`): a pass over the account's scopes that are on (with `due`, only the ones due), each up to
   * the page budget. Problems are kept on each scope, not thrown.
   */
  async now(run: SyncRun, client: C, input: { readonly scopes?: readonly string[] | undefined; readonly due?: boolean | undefined; readonly config?: unknown }): Promise<SyncStatusValue> {
    const rows = this.#rows(run.store);
    const chosen = (await this.#chosen(run, input.scopes)).filter((row) => row.state === 'on' && row.chore === undefined);
    const now = this.#clock.now();
    const due = input.due === true ? chosen.filter((row) => (row.nextDue ?? 0) <= now || row.started !== undefined) : chosen;
    const words: string[] = [];
    for (const row of due) {
      const done = await this.#pass(rows, client, row, input.config);
      words.push(`${row.name}: ${done}`);
    }
    return this.status(run, due.length === 0 ? 'No sync of this account is on.' : words.join('; '));
  }

  // ─── local reads ────────────────────────────────────────────────────────────

  /** An account's syncs (for a system's local-or-live choice). */
  async scopesOf(store: unknown, account: string): Promise<ScopeRow[]> {
    return (await this.#rows(store).scopes()).filter((row) => row.account === account);
  }

  /** Whether a scope's copy can answer for the service now: on, past its first copy, and synced lately. */
  fresh(row: ScopeRow, now: number = this.#clock.now()): boolean {
    if (row.state !== 'on' || row.phase !== 'delta' || row.lastOk === undefined) { return false; }
    return row.lastOk >= now - Math.max(2 * this.#every(row), 10 * 60_000);
  }

  // ─── events ─────────────────────────────────────────────────────────────────

  /**
   * Emit one of the sync events (`syncEvents`) for the system, when it declares it and it is on; never fails the work
   * that emits it (a refused emit is logged).
   */
  async #emit<K extends keyof typeof syncEvents>(name: K, payload: EventPayloadOf<(typeof syncEvents)[K]>, dedupe?: string): Promise<void> {
    const ctx = this.#ctx;
    if (ctx === undefined) { return; }
    // the system's own sync event (its contract spreads `syncEvents`): typed by the kit, checked at run time as declared
    const ref = eventRef(ctx.system, name, syncEvents[name]);
    if (!ctx.events.on(ref)) { return; }
    try {
      await ctx.emit(ref, payload, dedupe === undefined ? {} : { dedupe });
    } catch (error) {
      ctx.log.warn('sync.event.failed', { event: name, error: error instanceof Error ? error.message : String(error) });
    }
  }

  /** Tell the system of an item a pass wrote or took out (`onItem`); never fails the pass. */
  async #told(change: SyncItemChange): Promise<void> {
    const ctx = this.#ctx;
    if (this.#o.onItem === undefined || ctx === undefined) { return; }
    try {
      await this.#o.onItem(change, ctx);
    } catch (error) {
      ctx.log.warn('sync.item.event_failed', { item: change.item, error: error instanceof Error ? error.message : String(error) });
    }
  }

  // ─── a pass ─────────────────────────────────────────────────────────────────

  /** One scope's pass: pages until its listing is done or the budget is spent. Gives what it did, in words. */
  async #pass(rows: SyncRows, client: C, start: ScopeRow, config: unknown): Promise<string> {
    const budget = this.#o.pageBudget ?? 500;
    let row = start;
    let read = 0;
    let written = 0;
    let removed = 0;
    let added = 0;
    let changed = 0;
    let restarted = false;
    const now = this.#clock.now();
    const words = { person: start.owner, account: start.accountLabel, scope: start.name };
    try {
      for (;;) {
        // the person may have paused or turned it off since the pass began: that takes effect between pages
        const current = await rows.scope(row.id);
        if (current?.state !== 'on' || current.chore !== undefined) { return 'stopped'; }
        row = current;
        const limit = (this.#o.maxBytes ?? configMaxBytes)(config);
        const used = limit === undefined || row.phase !== 'full' ? 0 : await this.#ownerBytes(rows, row.owner);
        if (limit !== undefined && row.phase === 'full' && used >= limit) {
          await this.#emit('sync.storage_full', { ...words, bytes: used, limit }, `${row.id}:full:${String(row.pass)}`);
          await rows.putScope({ ...row, error: `The copy reached the hub's limit of ${bytesWords(limit)} for one person: it keeps following changes but copies no more until there is room (an admin sets the limit).`, errorAt: now, nextDue: now + this.#every(row), started: undefined });
          return 'at the storage limit';
        }
        let page: SyncPage;
        try {
          page = await this.#o.source.page(client, { scope: { id: row.scope, name: row.name }, settings: row.settings, phase: row.phase, position: row.position, now });
        } catch (error) {
          if (!(error instanceof SyncExpired) || restarted) { throw error; }
          // the cursor is too old: copy everything again, removing at the end what is gone
          restarted = true;
          row = { ...row, phase: 'full', position: undefined, pass: row.pass + 1, reconcile: true, copied: 0, backlog: undefined };
          await rows.putScope(row);
          await this.#emit('sync.restarted', { ...words, why: 'the service no longer knew its cursor (it had expired)' });
          continue;
        }
        if (page.cursor === undefined && page.next === undefined) { throw new Error(`${this.#o.words.service} gave a page with neither a next page nor a cursor.`); }
        // the page's items and removals: read, written to the hub and kept in the store a page at a time
        const done = await this.#page(rows, row, page, now);
        read += page.items.length;
        written += done.added + done.changed;
        added += done.added;
        changed += done.changed;
        removed += done.removed;
        const phase = row.phase;
        const finishing = page.cursor !== undefined && phase === 'full';
        const reconcile = finishing && row.reconcile === true;
        const counted = (current: ScopeRow): ScopeRow => ({ ...current, items: Math.max(0, current.items + done.items), bytes: Math.max(0, current.bytes + done.bytes) });
        // the scope moves on in the same transaction as the page's rows, unless a reconcile comes between
        const committed = await rows.commitPage({
          items: done.rows, remove: done.dropped, scope: row.id,
          update: (current) => {
            // the page's new records are in its rows now: none is pending
            const next = { ...counted(current), pending: undefined };
            // a page with a refused save is read again: its saved items are unchanged then, and not written twice
            if (done.failed !== undefined) { return next; }
            if (page.cursor !== undefined) {
              return reconcile ? next : { ...next, phase: 'delta', position: page.cursor, reconcile: undefined, copied: undefined, backlog: 0, ...(finishing ? { cursorAt: now } : {}) };
            }
            const copied = (next.copied ?? 0) + (phase === 'full' ? page.items.length : 0);
            const backlog = page.estimate === undefined ? undefined : Math.max(0, page.estimate - copied);
            return { ...next, position: page.next, ...(phase === 'full' ? { copied, backlog } : {}) };
          },
        });
        row = committed ?? row;
        // a save the hub refused fails the pass once the page's other items are kept, so none is copied twice
        if (done.failed !== undefined) { throw done.failed; }
        if (reconcile && page.cursor !== undefined) {
          removed += await this.#reconcile(rows, row);
          row = { ...(await rows.scope(row.id)) ?? row, phase: 'delta', position: page.cursor, reconcile: undefined, copied: undefined, backlog: 0, cursorAt: now };
          await rows.putScope(row);
        }
        if (page.cursor !== undefined || read >= budget) { break; }
      }
      const more = row.phase === 'full' || read >= budget;
      await rows.putScope({ ...row, lastOk: now, lastTry: now, nextDue: more ? now + MORE_SOON : now + this.#every(row), started: undefined, error: undefined, errorAt: undefined, busy: undefined });
      if (added + changed + removed > 0) {
        await this.#emit('sync.pass_completed', {
          ...words, phase: start.phase, added, changed, removed, items: row.items, ...(row.backlog === undefined ? {} : { backlog: row.backlog }), ms: Math.max(0, this.#clock.now() - now),
        });
      }
      const parts = [`${String(written)} written`, ...(removed > 0 ? [`${String(removed)} removed`] : []), ...(restarted ? ['its cursor had expired, so it started over'] : []), ...(more ? ['more to copy'] : ['up to date'])];
      return parts.join(', ');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const busy = isBusy(error) ? (row.busy ?? 0) + 1 : 0;
      const wait = busy > 0 ? Math.min(MAX_BUSY_WAIT, this.#every(row) * 2 ** (busy - 1)) : this.#every(row);
      const latest = (await rows.scope(row.id)) ?? row;
      await rows.putScope({ ...latest, lastTry: now, nextDue: now + wait, started: undefined, error: message, errorAt: now, busy: busy === 0 ? undefined : busy });
      await this.#emit('sync.failed', { ...words, error: message.slice(0, 500), retryIn: wait });
      this.#ctx?.log.warn('sync.pass.failed', { scope: row.id, error: message });
      return `failed: ${message}`;
    }
  }

  /**
   * One page's items and removals, a page at a time: the item rows read in one go, the records that changed read and
   * saved in one batch each (`ctx.data.getMany`, `saveMany`), the system told of each, and what the store should keep
   * handed back for one transaction (`SyncRows.commitPage`). An item that didn't change isn't written again; a save
   * another writer moved on is read again and redone on its own. A save the hub refused is given back as `failed`,
   * after the rest of the page, so the pass fails once what was saved is kept.
   */
  async #page(rows: SyncRows, scope: ScopeRow, page: SyncPage, now: number): Promise<PageDone> {
    const done: PageDone = { added: 0, changed: 0, removed: 0, items: 0, bytes: 0, rows: [], dropped: [] };
    const data = this.#data();
    const type = this.#o.type;
    // "how far back" 0 is everything: no item is too old
    const from = scope.settings.backDays === 0 ? undefined : now - scope.settings.backDays * 86_400_000;
    // an item listed twice in a page is the later listing
    const items = [...new Map(page.items.map((item) => [item.id, item])).values()];
    const removedIds = [...new Set(page.removed ?? [])];
    const had = await rows.itemsById([...items.map((item) => keyOf(scope.account, item.id)), ...removedIds.map((item) => keyOf(scope.account, item))]);
    // new records an earlier page sent whose answer was lost: found by their service id, taken over, not made again
    const adopted = scope.pending === undefined || scope.pending.length === 0 ? new Map<string, string>() : await this.#adopt(data, rows, scope);
    for (const [item, record] of adopted) {
      const id = keyOf(scope.account, item);
      if (!had.has(id)) { had.set(id, { id, account: scope.account, item, owner: scope.owner, record, scopes: [], seen: {}, hash: '', bytes: 0, syncing: true }); }
    }

    // what each item would write, and whether it changed
    const plans: ItemPlan[] = [];
    for (const item of items) {
      const id = keyOf(scope.account, item.id);
      const before = had.get(id);
      // an item older than the window is only kept up to date when it is in the copy already
      if (before === undefined && from !== undefined && item.at !== undefined && item.at < from) { continue; }
      // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- a record's fields are JSON (the system's record shape, checked by the hub on save)
      const fields = item.value as JsonObject;
      const value: JsonObject = { ...fields, providerId: item.id, account: scope.accountLabel, accountId: scope.account, syncedAt: new Date(now).toISOString(), syncing: true };
      const hash = hashOf(value);
      plans.push({ item, id, had: before, adopted: before !== undefined && adopted.get(item.id) === before.record && before.scopes.length === 0, value, hash, bytes: Buffer.byteLength(JSON.stringify(value)), write: before === undefined || before.hash !== hash || !before.syncing });
    }

    // the records the changed items have, read in one go: their `ext` and version for the save, their value for `onItem`
    const writes = plans.filter((plan) => plan.write);
    const kept = [...new Set(writes.flatMap((plan) => (plan.had === undefined ? [] : [plan.had.record])))];
    const existing = kept.length === 0 ? new Map<string, StoredRecord<unknown>>() : await data.getMany(type, kept);
    const saves = writes.map((plan) => {
      const record = plan.had === undefined ? undefined : existing.get(plan.had.record);
      if (record === undefined) { return { value: plan.value, owner: scope.owner }; }
      const ext = extOf(record.value);
      return { value: ext === undefined ? plan.value : { ...plan.value, ext }, id: record.id, expect: record.version };
    });
    // the items whose records are made new are pending until the page's rows are kept: a lost answer is found again
    // (and the ones taken over stay pending until then, should this page's rows not be kept either)
    const pending = [...new Set([...writes.flatMap((plan, index) => (saves[index]?.id === undefined ? [plan.item.id] : [])), ...adopted.keys()])];
    if (pending.length > 0 || (scope.pending?.length ?? 0) > 0) {
      await rows.updateScope(scope.id, (current) => ({ ...current, pending: pending.length > 0 ? pending : undefined }));
    }
    const outcomes = saves.length === 0 ? [] : await data.saveMany(type, saves);
    for (const [index, plan] of writes.entries()) {
      const outcome = outcomes[index];
      let record: string | undefined;
      try {
        if (outcome?.ok === true) {
          record = outcome.record.id;
        } else if (outcome !== undefined && movedOn(outcome.refused)) {
          // another process wrote it since it was read (an enricher, the person): read it again and keep what they wrote
          record = await this.#write(data, plan.had?.record, scope.owner, plan.value);
        } else {
          throw new Error(outcome === undefined ? 'The hub gave no outcome for a save.' : outcome.refused.message);
        }
      } catch (error) {
        done.failed ??= error instanceof Error ? error : new Error(String(error));
        continue;
      }
      plan.record = record;
      const fresh = plan.had === undefined || plan.adopted;
      const before = plan.had === undefined || plan.adopted ? undefined : objectOf(existing.get(plan.had.record)?.value);
      await this.#told({ kind: fresh ? 'added' : 'changed', phase: scope.phase, owner: scope.owner, account: scope.accountLabel, accountId: scope.account, scope: { id: scope.scope, name: scope.name }, item: plan.item.id, record, before, after: plan.value });
      if (fresh) { done.added += 1; } else { done.changed += 1; }
    }

    // the item rows to keep: every one written, and every one whose scopes or last-seen pass moved
    for (const plan of plans) {
      const record = plan.record ?? (plan.write ? undefined : plan.had?.record);
      if (record === undefined) { continue; }
      const had = plan.had;
      const inScope = had !== undefined && had.scopes.includes(scope.scope) ? had : undefined;
      if (!plan.write && inScope !== undefined && inScope.seen[scope.scope] === scope.pass && inScope.bytes === plan.bytes) { continue; }
      const seen = { ...had?.seen, [scope.scope]: scope.pass };
      const scopes = inScope !== undefined ? inScope.scopes : [...had?.scopes ?? [], scope.scope];
      done.rows.push({ id: plan.id, account: scope.account, item: plan.item.id, owner: scope.owner, record, scopes, seen, hash: plan.hash, bytes: plan.bytes, syncing: true });
      done.items += inScope === undefined ? 1 : 0;
      done.bytes += plan.bytes - (inScope?.bytes ?? 0);
    }
    // a record taken over whose item this page doesn't list: kept in the scope (written over when it is listed again)
    const listed = new Set(plans.map((plan) => plan.item.id));
    for (const [item, record] of adopted) {
      const id = keyOf(scope.account, item);
      if (listed.has(item) || had.get(id)?.record !== record || (had.get(id)?.scopes.length ?? 0) > 0) { continue; }
      done.rows.push({ id, account: scope.account, item, owner: scope.owner, record, scopes: [scope.scope], seen: { [scope.scope]: scope.pass }, hash: '', bytes: 0, syncing: true });
      done.items += 1;
    }

    // the items gone from the scope: out of it, and their records removed (in one go) when no other scope holds them
    const leaving = removedIds.flatMap((item) => {
      const row = had.get(keyOf(scope.account, item));
      return row?.scopes.includes(scope.scope) === true ? [{ item, row }] : [];
    });
    if (leaving.length > 0) {
      const values = this.#o.onItem === undefined ? new Map<string, StoredRecord<unknown>>() : await data.getMany(type, leaving.map(({ row }) => row.record));
      const gone = leaving.filter(({ row }) => row.scopes.every((one) => one === scope.scope));
      if (gone.length > 0) { await data.removeMany(type, gone.map(({ row }) => row.record)); }
      for (const { item, row } of leaving) {
        if (row.scopes.every((one) => one === scope.scope)) {
          done.dropped.push(row.id);
        } else {
          const { [scope.scope]: _gone, ...seen } = row.seen;
          done.rows.push({ ...row, scopes: row.scopes.filter((one) => one !== scope.scope), seen });
        }
        await this.#told({ kind: 'removed', phase: scope.phase, owner: scope.owner, account: scope.accountLabel, accountId: scope.account, scope: { id: scope.scope, name: scope.name }, item, record: row.record, before: objectOf(values.get(row.record)?.value) });
        done.removed += 1;
        done.items -= 1;
        done.bytes -= row.bytes;
      }
    }
    return done;
  }

  /**
   * The records of a scope's pending items (`ScopeRow.pending`) the hub has, by service id: item id to record id. They
   * were saved but their answer was lost, so they have no item row; the first found of an item is the one kept.
   */
  async #adopt(data: Data, rows: SyncRows, scope: ScopeRow): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const pending = [...new Set(scope.pending ?? [])];
    const known = await rows.itemsById(pending.map((item) => keyOf(scope.account, item)));
    const unknown = pending.filter((item) => !known.has(keyOf(scope.account, item)));
    for (let at = 0; at < unknown.length; at += ADOPT_AT_ONCE) {
      const part = unknown.slice(at, at + ADOPT_AT_ONCE);
      let cursor: string | undefined;
      do {
        const page = await data.find(this.#o.type, { query: { filters: [{ field: 'providerId', op: 'in', values: part }, { field: 'accountId', op: 'is', value: scope.account }], limit: 200, ...(cursor === undefined ? {} : { cursor }) } });
        for (const record of page.items) {
          const item = objectOf(record.value)?.['providerId'];
          if (typeof item === 'string' && !out.has(item)) { out.set(item, record.id); }
        }
        cursor = page.cursor;
      } while (cursor !== undefined);
    }
    return out;
  }

  /** Save a record's value: over the one it has (keeping its `ext`, retrying when another writer moved it on), else a new one as its owner. */
  async #write(data: Data, record: string | undefined, owner: string, value: JsonObject): Promise<string> {
    const type = this.#o.type;
    for (let attempt = 0; attempt < 4 && record !== undefined; attempt += 1) {
       
      const existing = await data.get(type, record);
      if (existing === undefined) { break; }
      const ext = extOf(existing.value);
      try {
        const saved = await data.save(type, ext === undefined ? value : { ...value, ext }, { id: existing.id, expect: existing.version });
        return saved.id;
      } catch (error) {
        // another process wrote it since it was read (an enricher, the person): read it again and keep what they wrote
        if (attempt === 3 || !movedOn(error)) { throw error; }
      }
    }
     
    const saved = await data.save(type, value, { owner: owner });
    return saved.id;
  }

  /** An item leaves a scope: its record is removed (or frozen) when no other scope that syncs it holds it. */
  async #leave(rows: SyncRows, item: ItemRow, scope: string, how: 'remove' | 'freeze'): Promise<void> {
    const rest = item.scopes.filter((one) => one !== scope);
    const { [scope]: _gone, ...seen } = item.seen;
    if (how === 'freeze') {
      // still in a scope that is on: it keeps syncing
      const others = await Promise.all(rest.map((one) => rows.scope(keyOf(item.account, one))));
      if (others.some((other) => other?.state === 'on' || other?.state === 'paused')) { return; }
      if (!item.syncing) { return; }
      const data = this.#data();
       
      const existing = await data.get(this.#o.type, item.record);
      if (existing !== undefined && typeof existing.value === 'object' && existing.value !== null && !Array.isArray(existing.value)) {
        // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- a record of the engine's own type: an object
        await data.save(this.#o.type, { ...(existing.value as JsonObject), syncing: false }, { id: existing.id });
      }
      await rows.putItem({ ...item, syncing: false });
      return;
    }
    if (rest.length > 0) { await rows.putItem({ ...item, scopes: rest, seen }); return; }
     
    await this.#data().remove(this.#o.type, item.record);
    await rows.removeItem(item.id);
  }

  /** At the end of a full copy that started over: the items of the scope it didn't see are gone. Gives how many. */
  async #reconcile(rows: SyncRows, scope: ScopeRow): Promise<number> {
    let after: string | undefined;
    let removed = 0;
    for (;;) {
      const page = await rows.items(scope.account, after, 500);
      if (page.length === 0) { break; }
      for (const item of page) {
        if (!item.scopes.includes(scope.scope) || (item.seen[scope.scope] ?? 0) >= scope.pass) { continue; }
        await this.#leave(rows, item, scope.scope, 'remove');
        removed += 1;
      }
      after = page.at(-1)?.id;
    }
    if (removed > 0) {
      const current = (await rows.scope(scope.id)) ?? scope;
      await rows.putScope({ ...current, items: Math.max(0, current.items - removed) });
    }
    return removed;
  }

  /** Do up to `budget` record changes of the chores (freezing a sync turned off, deleting a copy). */
  async chores(budget: number): Promise<void> {
    const rows = this.#rows(this.#system().store);
    let left = budget;
    for (const scope of await rows.scopes()) {
      if (scope.chore === undefined || left <= 0) { continue; }
      let after = scope.chore.after;
      let finished = false;
      while (left > 0) {
        const page = await rows.items(scope.account, after, Math.min(200, left));
        if (page.length === 0) { finished = true; break; }
        for (const item of page) {
          if (item.scopes.includes(scope.scope)) {
            await this.#leave(rows, item, scope.scope, scope.chore.kind === 'freeze' ? 'freeze' : 'remove');
            left -= 1;
          }
          after = item.id;
        }
      }
      const current = (await rows.scope(scope.id)) ?? scope;
      if (!finished) { await rows.putScope({ ...current, chore: { kind: scope.chore.kind, after } }); continue; }
      if (scope.chore.kind === 'delete') { await rows.removeScope(scope.id); continue; }
      await rows.putScope({ ...current, chore: undefined });
    }
  }

  // ─── helpers ────────────────────────────────────────────────────────────────

  async #ownerBytes(rows: SyncRows, owner: string): Promise<number> {
    return (await rows.scopes({ owner })).reduce((sum, row) => sum + row.bytes, 0);
  }

  /** The account a run acts as. */
  #account(run: SyncRun): { id: string; label: string } {
    const connection = run.connection;
    if (connection === undefined) { throw new SyncRefused('not-connected', `Connect your ${this.#o.words.service} first, on its page.`); }
    return { id: connection.id, label: connection.account?.label ?? connection.id };
  }

  /** The run's account's scopes the args name (all of them when none are named). */
  async #chosen(run: SyncRun, named: readonly string[] | undefined): Promise<ScopeRow[]> {
    const account = this.#account(run);
    const mine = (await this.#rows(run.store).scopes({ owner: run.run.user.id })).filter((row) => row.account === account.id);
    if (named === undefined || named.length === 0) { return mine; }
    return named.map((one) => {
      const wanted = one.trim().toLowerCase();
      const found = mine.find((row) => row.scope.toLowerCase() === wanted || row.name.toLowerCase() === wanted);
      if (found === undefined) {
        throw new SyncRefused('no-sync', `${account.label} has no sync of "${one}"${mine.length === 0 ? '' : `; its syncs: ${mine.map((row) => row.name).join(', ')}`}.`);
      }
      return found;
    });
  }

  /** The settings `sync_on` asks for, over the ones a scope had. */
  #settings(args: SyncOnArgs, had: SyncSettings | undefined): SyncSettings {
    const w = this.#o.words;
    const keep = args.keep ?? had?.keep ?? w.keep.default;
    if (!w.keep.options.includes(keep)) { throw new SyncRefused('bad-keep', `keep is one of: ${w.keep.options.join(', ')}.`); }
    return {
      backDays: args.backDays ?? had?.backDays ?? w.backDays,
      ...(w.aheadDays === undefined ? {} : { aheadDays: args.aheadDays ?? had?.aheadDays ?? w.aheadDays }),
      keep,
      ...(w.attachments === true ? { attachments: args.attachments ?? had?.attachments ?? true } : {}),
      everyMinutes: Math.max(SYNC_MIN_EVERY, args.everyMinutes ?? had?.everyMinutes ?? SYNC_DEFAULT_EVERY),
    };
  }

  /** A scope row as the fns give it. */
  #view(row: ScopeRow, now: number): SyncScopeStatusValue {
    const phase = row.chore?.kind === 'delete' ? 'deleting the copy'
      : row.chore?.kind === 'freeze' ? 'freezing the copy'
        : row.state !== 'on' ? (row.state === 'off' ? 'off, the copy kept frozen' : 'paused')
          : row.phase === 'full' ? (row.reconcile === true ? 'copying everything again' : 'copying what is there') : 'up to date';
    return {
      account: row.accountLabel, scope: row.scope, name: row.name, state: row.state, phase,
      ...(row.lastOk === undefined ? {} : { lastSync: iso(row.lastOk) }),
      ...(row.state === 'on' && row.chore === undefined ? { nextSync: iso(Math.max(now, row.nextDue ?? now)) } : {}),
      items: row.items,
      ...(row.backlog === undefined ? {} : { backlog: row.backlog }),
      storage: bytesWords(row.bytes), bytes: row.bytes,
      ...(row.error === undefined ? {} : { error: row.error, errorAt: iso(row.errorAt) }),
      ...(row.cursorAt === undefined ? {} : { cursorAge: ageWords(now - row.cursorAt) }),
      backDays: row.settings.backDays,
      ...(row.settings.aheadDays === undefined ? {} : { aheadDays: row.settings.aheadDays }),
      keep: row.settings.keep,
      ...(row.settings.attachments === undefined ? {} : { attachments: row.settings.attachments }),
      everyMinutes: row.settings.everyMinutes,
    };
  }

  #rows(store: unknown): SyncRows {
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the system's store holds the sync's tables (its migrations include syncMigrations)
    return new SyncRows(store as SystemStore<SyncDb>);
  }

  #system(): SyncSystemCtx {
    if (this.#ctx === undefined) { throw new Error('The sync engine was not started: call engine.start(ctx) from lifecycle.started.'); }
    return this.#ctx;
  }

  #data(): Data {
    return this.#system().data;
  }
}

/** The admin's limit from a config's `syncMaxMegabytes` (the field every syncing system's config has), in bytes. */
export function configMaxBytes(config: unknown): number | undefined {
  if (typeof config !== 'object' || config === null || !('syncMaxMegabytes' in config)) { return undefined; }
  const mb = config.syncMaxMegabytes;
  return typeof mb === 'number' && mb > 0 ? mb * 1_048_576 : undefined;
}

/** The days a sync's window spans (0: everything). */
function window(settings: SyncSettings): number {
  return settings.backDays === 0 ? Number.POSITIVE_INFINITY : settings.backDays + (settings.aheadDays ?? 0);
}

/** The local name of an owner's background sync fn (one per person). */
export function backgroundName(owner: string): string {
  return `background_sync_${owner.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`;
}

/** A record value's `ext`, when it has one. */
function extOf(value: unknown): Json | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) { return undefined; }
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- a record value is JSON
  const ext = (value as JsonObject)['ext'];
  return ext === undefined || ext === null ? undefined : ext;
}

/** Whether a save failed because the record moved on since it was read (409). */
function movedOn(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) { return false; }
  const text = `${'code' in error ? String(error.code) : ''} ${'status' in error ? String(error.status) : ''} ${error instanceof Error ? error.message : ''}`;
  return /RECORD_MOVED|409|moved on|version/i.test(text);
}

/** Whether a failure is the service being busy (rate limits, 429, a 5xx): it waits longer each time. */
function isBusy(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) { return false; }
  return 'code' in error && error.code === 'busy';
}
