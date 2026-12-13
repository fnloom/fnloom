/**
 * The events the database system tells the hub (`database/<name>`), the same names from every instance (the database
 * is in each payload and the event's metadata): rows written by a saved query or a query the hub wrote, tables created
 * or altered, a rescan finding the tables changed (and whether that waits for an admin because it breaks saved
 * queries), the waiting changes applied, and the database becoming unreachable or reachable again.
 *
 * Databases don't push: there are no events for rows changed outside the hub. A trigger that wants "new rows in table
 * X" runs on a schedule with a query, keyed by the row id so a row is reacted to once. Saving and editing a query are
 * the hub's own (it writes every query); its fns are hub fn events.
 */
import { event, g } from '@fnloom/sdk';

const INSTANCE = g.field(g.text(), { docs: 'The database instance (database/databases lists them).' });
const LABEL = g.field(g.text(), { docs: 'What the database is, in the admin\'s words ("Shop orders").' });

export const RowsWritten = g.obj({
  instance: INSTANCE, label: LABEL,
  tables: g.field(g.list(g.text()), { docs: 'The tables written.' }),
  count: g.field(g.num({ min: 0, whole: true }), { docs: 'How many rows were inserted, changed or deleted.' }),
  fn: g.field(g.optional(g.text()), { docs: 'The saved query (a fn) that wrote them; absent for a query the hub wrote for the person (a record create, update or remove).' }),
  by: g.field(g.text(), { docs: 'Who ran it (an actor id).' }),
});

export const TableChanged = g.obj({
  instance: INSTANCE, label: LABEL,
  table: g.field(g.text(), { docs: 'The table.' }),
  columns: g.field(g.list(g.text()), { docs: 'Its columns after the change.' }),
  by: g.field(g.text(), { docs: 'Who asked for it (an actor id).' }),
});

export const SchemaDrift = g.obj({
  instance: INSTANCE, label: LABEL,
  added: g.field(g.list(g.text()), { docs: 'Tables new since the last scan.' }),
  changed: g.field(g.list(g.text()), { docs: 'Tables whose columns changed (applied at once when nothing breaks).' }),
  breaking: g.field(g.bool(), { docs: 'True when some changes wait for an admin\'s approval (apply_type_changes) because they break saved queries or drop a table.' }),
  waiting: g.field(g.num({ min: 0, whole: true }), { docs: 'How many changes wait for that approval.' }),
});

export const SchemaApplied = g.obj({
  instance: INSTANCE, label: LABEL,
  tables: g.field(g.list(g.text()), { docs: 'The table types changed.' }),
  removed: g.field(g.list(g.text()), { docs: 'The table types removed (their tables are gone).' }),
  by: g.field(g.text(), { docs: 'The admin who approved it (an actor id).' }),
});

export const ConnectionFailed = g.obj({
  instance: INSTANCE, label: LABEL,
  error: g.field(g.text(), { docs: 'What went wrong opening or scanning it, cut to 500 characters.' }),
});

export const ConnectionRestored = g.obj({
  instance: INSTANCE, label: LABEL,
  tables: g.field(g.num({ min: 0, whole: true }), { docs: 'How many tables it has.' }),
});

/** The database system's events, by local name. */
export const databaseEvents = {
  'rows.written': event({
    group: 'queries',
    description: 'Rows were inserted, changed or deleted in a database: by a saved query that writes (the person approved it), or by a query the hub wrote for the person (a record created, changed or removed in a table). One event per write. Not for reads, and not for rows changed outside the hub.',
    title: '{{count}} rows written in {{label}}: {{tables}}',
    payload: RowsWritten, audience: 'members',
    sample: { instance: 'shop', label: 'Shop orders', tables: ['orders'], count: 3, fn: 'database/close_old_orders', by: 'act_1' },
    rate: { perMinute: 600 },
  }),
  'table.created': event({
    group: 'tables',
    description: 'A table was created in a database (create_table or change_schema, after the person approved it). For admins.',
    title: 'Table {{table}} created in {{label}}',
    payload: TableChanged, audience: 'admins',
    sample: { instance: 'shop', label: 'Shop orders', table: 'refunds', columns: ['id', 'order', 'amount'], by: 'act_1' },
    rate: { perMinute: 60 },
    audit: true,
  }),
  'table.altered': event({
    group: 'tables',
    description: 'A table\'s columns were changed (alter_table or change_schema, after the person approved it). For admins.',
    title: 'Table {{table}} altered in {{label}}',
    payload: TableChanged, audience: 'admins',
    sample: { instance: 'shop', label: 'Shop orders', table: 'orders', columns: ['id', 'customer', 'total', 'note'], by: 'act_1' },
    rate: { perMinute: 60 },
    audit: true,
  }),
  'schema.drift': event({
    group: 'tables',
    description: 'A scan of a database (on start, a config change, or after a schema change) found tables added or changed. Changes that break saved queries or drop a table wait for an admin (`breaking`). Fires only when something changed. For admins.',
    title: '{{label}}: tables changed (added {{added}}, changed {{changed}})',
    payload: SchemaDrift, audience: 'admins',
    sample: { instance: 'shop', label: 'Shop orders', added: ['refunds'], changed: ['orders'], breaking: true, waiting: 1 },
    rate: { perMinute: 30 },
  }),
  'schema.applied': event({
    group: 'tables',
    description: 'An admin approved the table type changes a scan left waiting (apply_type_changes): saved queries now see the new columns. For admins.',
    title: '{{label}}: table changes applied',
    payload: SchemaApplied, audience: 'admins',
    sample: { instance: 'shop', label: 'Shop orders', tables: ['orders'], removed: [], by: 'act_1' },
    rate: { perMinute: 30 },
    audit: true,
  }),
  'connection.failed': event({
    group: 'tables',
    description: 'A database could not be opened or scanned (wrong address or password, the server down, a missing file); its fns fail until it can. Fires when it starts failing, not again while it stays down. For admins.',
    title: '{{label}} could not be reached: {{error}}',
    payload: ConnectionFailed, audience: 'admins',
    untrusted: ['error'],
    sample: { instance: 'shop', label: 'Shop orders', error: 'connect ECONNREFUSED 10.0.0.5:5432' },
    rate: { perMinute: 30 },
  }),
  'connection.restored': event({
    group: 'tables',
    description: 'A database that could not be reached opened and was scanned again. For admins.',
    title: '{{label}} is reachable again',
    payload: ConnectionRestored, audience: 'admins',
    sample: { instance: 'shop', label: 'Shop orders', tables: 12 },
    rate: { perMinute: 30 },
  }),
};
