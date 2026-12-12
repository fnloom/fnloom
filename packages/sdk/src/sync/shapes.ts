/**
 * Sync, the contract side (`@fnloom/sdk/sync`): the fns every syncing system gives the model, in one shape, made by
 * `syncFns` in the system's own words, the `sync` kind its background runs are fns of, and the fields every synced
 * record carries. The engine that does the work is `@fnloom/sdk/server/sync`.
 *
 * A sync keeps a copy of a service's items (mail, events) as the person's own hub records, one record per item, so
 * they can be searched by words and meaning, shown on the Data page and read by other systems, without reaching the
 * service each time. It is turned on per account and per scope (a folder, a label, a calendar), keeps a delta cursor
 * per scope in the system's store, and runs every few minutes in the background as the person.
 *
 * Asking: turning a sync on stores a copy of the person's data, so it asks once (the card offers "always");
 * deleting the copy asks every time. Everything else (status, pause, resume, off, sync now, start over) changes only
 * the copy and the timer, so it goes ahead.
 *
 * Every record has an `ext` area: `ext.<who>` (a system's name, or `person`) is for fields other processes add
 * (sentiment, triage, notes). A sync never writes it, and starting over keeps it: records are updated in place.
 */
import { qualify } from '@fnloom/core';
import { accountArg } from '../accounts.ts';
import { kind } from '../declare.ts';
import { fn } from '../fn.ts';
import { g, type Infer } from '../gin.ts';
import { hub } from '../hub.ts';

/** How a sync stands. */
export const SYNC_STATES = ['on', 'paused', 'off'] as const;
export type SyncState = typeof SYNC_STATES[number];

/** The shortest time between two background syncs of a scope, in minutes. */
export const SYNC_MIN_EVERY = 5;
/** The default time between two background syncs, in minutes. */
export const SYNC_DEFAULT_EVERY = 5;

/** What a system says in the sync fns' words. */
export interface SyncWords {
  /** The system's name (`gmail`). */
  readonly system: string;
  /** The service as people know it (`Gmail`). */
  readonly service: string;
  /** What is synced, plural (`messages`, `events`). */
  readonly items: string;
  /** What a scope is called there (`label`, `folder`, `calendar`), and its plural. */
  readonly scope: string;
  readonly scopes: string;
  /** Scopes as the examples name them (`["Inbox"]`, `["primary"]`). */
  readonly scopeExamples: readonly string[];
  /** The scope that means "everything", when the service has one (`all`: Gmail's whole mailbox). */
  readonly everything?: string;
  /** Where the scope names come from (`list_folders`). */
  readonly scopeSource: string;
  /** The default for how far back, in days (0: everything). */
  readonly backDays: number;
  /** Whether a sync also reaches ahead (calendars: events to come), and the default days. */
  readonly aheadDays?: number;
  /** What may be kept of each item: the options, the default, and what each keeps. */
  readonly keep: { readonly options: readonly [string, ...string[]]; readonly default: string; readonly docs: string };
  /** Whether attachment details may be kept (mail). */
  readonly attachments?: boolean;
  /** The record type's name as people see it ("Email message"). */
  readonly record: string;
}

/** One scope's sync, as `sync_status` and every sync fn give it. */
export const SyncScopeStatus = g.obj({
  account: g.field(g.text(), { docs: 'The account, as the service names it (its email).' }),
  scope: g.field(g.text(), { docs: 'The scope\'s id at the service.' }),
  name: g.field(g.text(), { docs: 'Its name.' }),
  state: g.field(g.enum(SYNC_STATES), { docs: 'on (syncing), paused (kept, not syncing until resumed), off (the copy kept frozen until deleted).' }),
  phase: g.field(g.text(), { docs: 'What it is doing: copying what is there (the first copy, or starting over), up to date, or deleting the copy.' }),
  lastSync: g.field(g.optional(g.text()), { docs: 'When it last synced without a problem (ISO).' }),
  nextSync: g.field(g.optional(g.text()), { docs: 'When it syncs next (ISO), when it is on.' }),
  items: g.field(g.num({ min: 0, whole: true }), { docs: 'How many are in the copy.' }),
  backlog: g.field(g.optional(g.num({ min: 0, whole: true })), { docs: 'About how many are still to copy, when the service says.' }),
  storage: g.field(g.text(), { docs: 'About how much the copy takes, in words (1.2 MB).' }),
  bytes: g.num({ min: 0, whole: true }),
  error: g.field(g.optional(g.text()), { docs: 'The last problem, when the last sync had one.' }),
  errorAt: g.optional(g.text()),
  cursorAge: g.field(g.optional(g.text()), { docs: 'How long ago the change cursor was set (a full copy started then).' }),
  backDays: g.field(g.num({ min: 0, whole: true }), { docs: 'How far back it copies, in days (0: everything).' }),
  aheadDays: g.optional(g.num({ min: 0, whole: true })),
  keep: g.field(g.text(), { docs: 'What it keeps of each one.' }),
  attachments: g.optional(g.bool()),
  everyMinutes: g.field(g.num({ min: 0, whole: true }), { docs: 'Minutes between background syncs.' }),
});
export type SyncScopeStatusValue = Infer<typeof SyncScopeStatus>;

/** What every sync fn gives: each sync of the person's, and a note on what changed. */
export const SyncStatus = g.obj({
  syncs: g.list(SyncScopeStatus),
  note: g.field(g.optional(g.text()), { docs: 'What the call did, in words.' }),
});
export type SyncStatusValue = Infer<typeof SyncStatus>;

/** The status lines a sync fn's run shows. */
const status = (active: string, done: string, failed: string) => ({
  active: { one: active, many: `${active} ({n})` },
  retry: { one: `${active} (again)`, many: `${active} ({n}, again)` },
  done: { one: done, many: `${done} ({n})` },
  failed: { one: failed, many: `${failed} ({n})` },
});

/** How every sync fn names its account. */
const ACCOUNT = { arg: 'account' } as const;

/** The API group the sync fns are in; a syncing system adds it to its `groups`. */
export const SYNC_GROUP = { name: 'sync', title: 'Sync', description: 'Keep a copy of the person\'s items as their own records, searchable here: turn it on per account and scope, pause, resume, turn off, see how it stands, sync now, start over, delete the copy.' };

/** The args of the fns that act on some of an account's syncs (all of them when `scopes` is left out). */
function someScopes(w: SyncWords) {
  return g.obj({
    account: accountArg(),
    scopes: g.field(g.optional(g.list(g.text({ minLength: 1, maxLength: 500 }), { minLength: 1, maxLength: 50 })), { docs: `Which ${w.scopes}, by name or id (default: every one of the account's).` }),
  });
}

/** The args of `sync_on`. */
function onArgs(w: SyncWords) {
  return g.obj({
    account: accountArg(),
    scopes: g.field(g.list(g.text({ minLength: 1, maxLength: 500 }), { minLength: 1, maxLength: 50 }), {
      docs: `The ${w.scopes} to keep a copy of, by name or id (from ${w.system}/${w.scopeSource})${w.everything === undefined ? '' : `; "${w.everything}" for everything`}.`,
    }),
    backDays: g.field(g.optional(g.num({ min: 0, max: 36_500, whole: true })), { docs: `How far back to copy, in days (default ${String(w.backDays)}; 0 for everything).` }),
    ...(w.aheadDays === undefined ? {} : { aheadDays: g.field(g.optional(g.num({ min: 0, max: 3_650, whole: true })), { docs: `How far ahead to copy, in days (default ${String(w.aheadDays)}).` }) }),
    keep: g.field(g.optional(g.enum(w.keep.options)), { docs: `${w.keep.docs} Default ${w.keep.default}.` }),
    ...(w.attachments === true ? { attachments: g.field(g.optional(g.bool()), { docs: 'Keep each attachment\'s name, type and size (never the file itself). Default true.' }) } : {}),
    everyMinutes: g.field(g.optional(g.num({ min: SYNC_MIN_EVERY, max: 1_440, whole: true })), { docs: `Minutes between background syncs (default ${String(SYNC_DEFAULT_EVERY)}, at least ${String(SYNC_MIN_EVERY)}).` }),
  });
}

/** The sync fns, in one service's words. */
export function syncFns(w: SyncWords) {
  const s = w.system;
  const scopesWord = w.scopes;
  return {
    sync_status: fn({
      connectAccount: ACCOUNT,
      group: 'sync',
      description: `How the person's ${w.service} syncs stand: for each account and ${w.scope}, on, paused or off; when it last synced and syncs next; how many ${w.items} the copy holds, how many are still to copy, how much room it takes, and the last problem.`,
      instructions: `Use it when the person asks about their sync or why something isn't found locally. It shows every account's syncs whatever \`account\` says.`,
      args: g.obj({ account: accountArg() }),
      returns: SyncStatus,
      examples: [{ args: {} }],
      effects: { mode: 'read' },
      status: status('Reading your syncs…', 'Read your syncs', 'Reading your syncs failed'),
      tags: ['read', 'sync'],
    }),
    sync_on: fn({
      connectAccount: ACCOUNT,
      group: 'sync',
      description: `Turn on a sync: keep a copy of the person's ${w.service} ${w.items} in some ${scopesWord} as their own ${w.record} records on this hub, kept up to date in the background, so they can be searched here by words and meaning without reaching ${w.service}.`,
      instructions: `Only when the person asks for it. Give the ${scopesWord}; how far back, what to keep and how often only when they say. It asks them once, on a card saying what is copied and kept. Turning on a ${w.scope} that is on already changes its settings; one that was off copies again (keeping fields other processes added). The first copy runs in the background over a few minutes; ${s}/sync_status says how far it got.`,
      args: onArgs(w),
      returns: SyncStatus,
      examples: [
        { args: { scopes: [...w.scopeExamples] } },
        { args: { scopes: [...w.scopeExamples], backDays: 30, everyMinutes: 15 }, note: 'The last month, every quarter hour.' },
      ],
      // it saves the person's fn of the system's `sync` kind, which the background sync runs as them
      deps: { saveFn: hub.fns.fns_save },
      effects: { mode: 'write', registry: [{ thing: 'fns', action: 'create', kind: qualify(s, 'sync') }, { thing: 'fns', action: 'update', kind: qualify(s, 'sync') }] },
      approval: { preview: true, remember: true },
      status: status('Turning sync on…', 'Sync is on', 'Turning sync on failed'),
      tags: ['write', 'sync'],
    }),
    sync_pause: fn({
      connectAccount: ACCOUNT,
      group: 'sync',
      description: `Pause syncs: they stop at once and keep their copy and their place, until ${s}/sync_resume.`,
      instructions: 'Leave out `scopes` to pause every sync of the account.',
      args: someScopes(w),
      returns: SyncStatus,
      examples: [{ args: {} }],
      effects: { mode: 'write' },
      status: status('Pausing…', 'Paused', 'Pausing failed'),
      tags: ['write', 'sync'],
    }),
    sync_resume: fn({
      connectAccount: ACCOUNT,
      group: 'sync',
      description: 'Resume paused syncs: they catch up with what changed while they were paused, from where they stopped.',
      instructions: 'Leave out `scopes` to resume every paused sync of the account.',
      args: someScopes(w),
      returns: SyncStatus,
      examples: [{ args: {} }],
      effects: { mode: 'write' },
      status: status('Resuming…', 'Resumed', 'Resuming failed'),
      tags: ['write', 'sync'],
    }),
    sync_off: fn({
      connectAccount: ACCOUNT,
      group: 'sync',
      description: `Turn syncs off: they stop at once; the copy stays as a frozen copy (each record marked as no longer syncing) until the person deletes it with ${s}/sync_delete_records.`,
      instructions: 'Leave out `scopes` to turn off every sync of the account. Nothing at the service changes.',
      args: someScopes(w),
      returns: SyncStatus,
      examples: [{ args: {} }],
      effects: { mode: 'write' },
      status: status('Turning sync off…', 'Sync is off', 'Turning sync off failed'),
      tags: ['write', 'sync'],
    }),
    sync_now: fn({
      connectAccount: ACCOUNT,
      group: 'sync',
      description: `Sync now, without waiting for the next background sync: reads what changed at ${w.service} and brings the copy up to date.`,
      instructions: `It reads ${w.service} and changes nothing there. A first copy that is still running carries on from where it is, a page at a time.`,
      args: g.obj({
        account: accountArg(),
        scopes: g.field(g.optional(g.list(g.text({ minLength: 1, maxLength: 500 }), { minLength: 1, maxLength: 50 })), { docs: `Which ${scopesWord} (default every one that is on).` }),
        due: g.field(g.optional(g.bool()), { docs: 'Only the ones due (what the background sync sets).' }),
      }),
      returns: SyncStatus,
      examples: [{ args: {} }],
      effects: { mode: 'read' },
      status: status('Syncing…', 'Synced', 'Syncing failed'),
      tags: ['read', 'sync'],
    }),
    sync_start_over: fn({
      connectAccount: ACCOUNT,
      group: 'sync',
      description: `Start a sync over: forget its change cursor and copy everything again, updating each record in place (fields other processes added stay) and removing the ones that are gone.`,
      instructions: 'For a copy that seems wrong or incomplete. It runs in the background like the first copy.',
      args: someScopes(w),
      returns: SyncStatus,
      examples: [{ args: {} }],
      effects: { mode: 'write' },
      status: status('Starting over…', 'Started over', 'Starting over failed'),
      tags: ['write', 'sync'],
    }),
    sync_delete_records: fn({
      connectAccount: ACCOUNT,
      group: 'sync',
      description: `Delete the copy a sync that is off left: every ${w.record} record it made (fields other processes added too). Nothing at ${w.service} changes.`,
      instructions: `Only for syncs that are off (${s}/sync_off first). It asks every time.`,
      args: someScopes(w),
      returns: SyncStatus,
      examples: [{ args: {} }],
      effects: { mode: 'delete' },
      approval: { preview: true, remember: false },
      status: status('Deleting the copy…', 'Deleting the copy', 'Deleting the copy failed'),
      tags: ['write', 'sync'],
    }),
  };
}

/** The sync fns' names. */
export type SyncFn = keyof ReturnType<typeof syncFns>;

/**
 * Each sync fn's default switches on the system's connect page: all on; turning on and deleting the copy ask first.
 * `sync_now` must not ask: the background sync calls it.
 */
export const SYNC_DEFAULTS = {
  sync_status: { on: true, ask: false },
  sync_on: { on: true, ask: true },
  sync_pause: { on: true, ask: false },
  sync_resume: { on: true, ask: false },
  sync_off: { on: true, ask: false },
  sync_now: { on: true, ask: false },
  sync_start_over: { on: true, ask: false },
  sync_delete_records: { on: true, ask: true },
} as const satisfies Record<SyncFn, { on: boolean; ask: boolean }>;

/** The `sync` kind's payload: nothing (one fn per person, saved when they first turn a sync on). */
export const SyncPayload = g.obj({});

/**
 * The `sync` kind: each person who turns a sync on gets one fn of it, which the system starts in the background as
 * them every few minutes (`ctx.runs.start`), and which calls `sync_now` for each account that is due. Saving it is
 * part of `sync_on`, which the person approves.
 */
export function syncKind(w: SyncWords) {
  return kind({
    description: `The person's ${w.service} sync: runs in the background every few minutes as them and brings their synced copy up to date (${w.system}/sync_now for each account due).`,
    applicability: `Made by ${w.system}/sync_on; one per person.`,
    payload: SyncPayload,
    approveChanges: false,
    status: status('Syncing…', 'Synced', 'Syncing failed'),
  });
}

/**
 * The fields every synced record carries, beside the system's own: where it came from, when, whether it is still
 * syncing, and `ext`, the area other processes write and a sync never touches. Spread into a record type's shape.
 */
export function syncedFields() {
  return {
    providerId: g.field(g.text({ minLength: 1 }), { docs: 'Its id at the service.' }),
    account: g.field(g.text(), { docs: 'The account it is from (its email).' }),
    accountId: g.field(g.text(), { docs: 'The hub\'s id of that connection.' }),
    syncedAt: g.field(g.text(), { docs: 'When the sync last wrote it (ISO).' }),
    syncing: g.field(g.bool(), { docs: 'Still kept up to date; false once its sync is off (a frozen copy).' }),
    ext: g.field(g.optional(g.record(g.any())), {
      docs: 'Fields other processes add, by who adds them (`ext.<system>`, `ext.person`): never written by the sync, kept when it starts over.',
    }),
  };
}

/** The synced fields of a record's value. */
export interface SyncedValue {
  readonly providerId: string;
  readonly account: string;
  readonly accountId: string;
  readonly syncedAt: string;
  readonly syncing: boolean;
  readonly ext?: Record<string, unknown> | undefined;
}

/** The sync engine's events, which a sync system spreads into its contract's `events` (`events.ts`). */
export { syncEvents } from './events.ts';
