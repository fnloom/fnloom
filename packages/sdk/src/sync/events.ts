/**
 * The SDK sync engine's events (`syncEvents`): every system that keeps a copy of a service with the engine spreads
 * them into its contract's `events` (`events: { ...syncEvents }`), and the engine emits them for it, under the system's
 * own name (`gmail/sync.pass_completed`). They are one family each, so a listener names them across systems
 * (`*\/sync.failed`). Each is for the scope's owner (`person`), and admins.
 *
 * Passes with no changes emit nothing; a pass's items come as counts, never one event each (the kits' semantic events,
 * `mail.received` and the like, cover items new since the last pass).
 */
import { g } from '../gin.ts';
import { event, kitEvents } from '../event.ts';

const person = g.field(g.text(), { docs: 'The person whose sync it is (the scope\'s owner): an actor id.' });
const account = g.field(g.text(), { docs: 'The account at the service, as the service names it (an email).' });
const scope = g.field(g.text(), { docs: 'The synced scope (a calendar, a mailbox folder, a drive) by its name.' });
const by = g.field(g.text(), { docs: 'Who changed it: an actor id.' });
const owner = { person: 'person' } as const;
const subject = { kind: 'person', field: 'person' } as const;

const SyncState = g.obj({ person, account, scope, by });
const sample = { person: 'act_1', account: 'ann@example.com', scope: 'Inbox', by: 'act_1' };

/** The sync engine's events, a family each. */
export const syncEvents = kitEvents({
  'sync.turned_on': event({
    description: 'A person turned a sync on for a scope of their account (`sync_on`), or changed its settings while on.',
    title: 'Sync of {{scope}} ({{account}}) turned on', payload: SyncState, audience: owner, subject, group: 'sync', sample,
  }),
  'sync.paused': event({
    description: 'A person paused a sync: the copy is kept and nothing is read until it is resumed.',
    title: 'Sync of {{scope}} ({{account}}) paused', payload: SyncState, audience: owner, subject, group: 'sync', sample,
  }),
  'sync.resumed': event({
    description: 'A paused sync was resumed; it reads again at once.',
    title: 'Sync of {{scope}} ({{account}}) resumed', payload: SyncState, audience: owner, subject, group: 'sync', sample,
  }),
  'sync.turned_off': event({
    description: 'A sync was turned off: the copy is kept, frozen, until it is turned on again or deleted.',
    title: 'Sync of {{scope}} ({{account}}) turned off', payload: SyncState, audience: owner, subject, group: 'sync', sample,
  }),
  'sync.pass_completed': event({
    description: 'A sync pass over one scope finished with changes (passes with none emit nothing): how many items were added, changed and removed, counted, never one event each.',
    title: 'Synced {{scope}} ({{account}}): {{added}} added, {{changed}} changed, {{removed}} removed',
    payload: g.obj({
      person, account, scope,
      phase: g.field(g.enum(['full', 'delta']), { docs: '`full`: copying what is there; `delta`: following changes.' }),
      added: g.field(g.num({ whole: true, min: 0 }), { docs: 'Items new to the copy.' }),
      changed: g.field(g.num({ whole: true, min: 0 }), { docs: 'Items already in the copy that changed.' }),
      removed: g.field(g.num({ whole: true, min: 0 }), { docs: 'Items gone from the scope.' }),
      items: g.field(g.num({ whole: true, min: 0 }), { docs: 'Items in the copy now.' }),
      backlog: g.field(g.optional(g.num({ whole: true, min: 0 })), { docs: 'About how many a full copy has still to read, when the service says.' }),
      ms: g.field(g.num({ whole: true, min: 0 }), { docs: 'How long the pass took.' }),
    }),
    audience: owner, subject, group: 'sync',
    sample: { person: 'act_1', account: 'ann@example.com', scope: 'Inbox', phase: 'delta', added: 3, changed: 1, removed: 0, items: 1204, ms: 850 },
  }),
  'sync.failed': event({
    description: 'A sync pass failed; the engine backs off and tries again (longer each time the service says it is busy).',
    title: 'Sync of {{scope}} ({{account}}) failed: {{error}}',
    payload: g.obj({
      person, account, scope,
      error: g.field(g.text(), { docs: 'What went wrong, in the service\'s or the engine\'s words.' }),
      retryIn: g.field(g.num({ whole: true, min: 0 }), { docs: 'How long until it tries again (ms).' }),
    }),
    audience: owner, subject, group: 'sync',
    sample: { person: 'act_1', account: 'ann@example.com', scope: 'Inbox', error: 'The service is busy.', retryIn: 120_000 },
  }),
  'sync.restarted': event({
    description: 'The service no longer knew the sync\'s cursor (it expired), so a full copy started over; what it doesn\'t see again is removed at its end.',
    title: 'Sync of {{scope}} ({{account}}) started over',
    payload: g.obj({ person, account, scope, why: g.field(g.text(), { docs: 'Why it started over.' }) }),
    audience: owner, subject, group: 'sync',
    sample: { person: 'act_1', account: 'ann@example.com', scope: 'Inbox', why: 'the cursor had expired' },
  }),
  'sync.storage_full': event({
    description: 'A person\'s copy reached the hub\'s storage limit: it keeps following changes but copies no more until there is room.',
    title: 'Sync of {{scope}} ({{account}}) reached its storage limit',
    payload: g.obj({
      person, account, scope,
      bytes: g.field(g.num({ whole: true, min: 0 }), { docs: 'Bytes the person\'s copy takes.' }),
      limit: g.field(g.num({ whole: true, min: 0 }), { docs: 'The limit (bytes).' }),
    }),
    audience: owner, subject, group: 'sync',
    sample: { person: 'act_1', account: 'ann@example.com', scope: 'Inbox', bytes: 524_288_000, limit: 524_288_000 },
  }),
  'sync.records_deleted': event({
    description: 'A person deleted the copy of syncs that were off (`sync_delete_records`).',
    title: 'Copy of {{scope}} ({{account}}) deleted: {{count}} records',
    payload: g.obj({ person, account, scope, by, count: g.field(g.num({ whole: true, min: 0 }), { docs: 'Records deleted.' }) }),
    audience: owner, subject, group: 'sync',
    sample: { person: 'act_1', account: 'ann@example.com', scope: 'Inbox', by: 'act_1', count: 120 },
  }),
});
