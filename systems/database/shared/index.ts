/**
 * The database system's contract (`shared/`). One instance per database (SQLite, Postgres or SQL Server). Every table
 * is a type in the hub (`<instance>.<table>`), declared queryable (`TypeDecl.query`: its `@aeye/query` type): the
 * system is a query source. The hub authors every query over it (its `hub/records_types`, `hub/records_get_query`,
 * saved fns, drill-down, limits and results); this system checks and runs them (`impl.query`: `validate`, `run`),
 * compiled for its dialect over its own backings, read only, as the person. Queries saved here before the hub authored
 * them (`database/query` fns) and the generated table fns still run here. Rows go to the person as a
 * `result` attachment, which the app draws with its own result view (the table, value cards, the chart families and
 * any visual a system adds to the hub's `hub/visuals` registry, ranked by the columns' facts: a grouped key and its
 * aggregates, the table's key); the model gets a `ResultBlock` that says so. Writes and schema changes only run once a person approves them.
 */
import { ResultTable, type FnEffects } from '@fnloom/core';
import { action, agents, attachment, context, fn, g, ginAs, hub, kind, system, type Infer } from '@fnloom/sdk';
import { QueryPayloadStored } from '@fnloom/sdk/query/shapes';
import { ASK_WHEN_AMBIGUOUS, QUERY_STEPS } from '@fnloom/sdk/query/words';
import {
  ApplyArgs, CONFIG_SECRETS, Connection, DatabaseConfig, DrillArgs, DatabaseSummary, InstanceAnswer, InstanceOp, ReadInstanceOp, ParamValues, QueryRun,
  SchemaArgs, SchemaChanged, TableArgs, TableFnsArgs, TableFnsGenerateArgs, TableFnsGenerated, TableFnsList,
} from './shapes.ts';

export * from './shapes.ts';

/** The query result attachment's data: core's `ResultTable`. */
export const ResultData = ginAs(ResultTable);

/** The kind of every saved query, qualified. */
export const QUERY_KIND = 'database/query';

const status = (active: string, done: string, failed: string) => ({
  active: { one: active, many: active },
  retry: { one: `${active} (again)`, many: `${active} (again)` },
  done: { one: done, many: done },
  failed: { one: failed, many: failed },
});

/** What a fn that keeps queries does: it creates and updates `database/query` fns in the hub (no table changes). */
const SAVES_QUERIES = {
  mode: 'write',
  free: true,
  registry: [{ thing: 'fns', action: 'create', kind: QUERY_KIND }, { thing: 'fns', action: 'update', kind: QUERY_KIND }],
} as const satisfies FnEffects;

const RESULT_GUIDE = [
  'What comes back for a read: the columns, how many rows there are, and the first rows.',
  'When a person is watching, the app also shows them the rows (as a table or a chart) and the result\'s `shown` says so: don\'t copy the rows into your answer; say what matters in them.',
  'For more rows, call again with `offset` (and `limit`).',
  'A query that changes rows (insert, update, delete) does not run at once: the person sees an approval card and the call finishes when they approve or decline; until the result says it ran, nothing has changed, so never say it is done before that.',
].join(' ');

/** How a query's args are given: the tool schema can only say `any JSON` for them, so the words say it. */
const PARAM_VALUES_DOCS = 'An object of the values by param name, such as { "status": "paid" }: a JSON object, never a string holding JSON.';

/** The database system's contract. */
/** What the config page's connection test found. */
export const ConnectionCheck = g.obj({
  ok: g.bool(),
  dialect: g.enum(['sqlite', 'postgres', 'sqlserver']),
  tables: g.field(g.optional(g.num({ whole: true, min: 0 })), { docs: 'How many tables it has.' }),
  made: g.field(g.optional(g.bool()), { docs: 'A new SQLite file isn\'t there yet: it will be made on the first start.' }),
  where: g.field(g.optional(g.text()), { docs: 'Where a new SQLite file is (or will be).' }),
  refused: g.field(g.optional(g.bool()), { docs: 'The database answered, but refused the sign-in.' }),
  problem: g.optional(g.text()),
});
export type ConnectionCheckValue = Infer<typeof ConnectionCheck>;

export const database = system('database', {
  description: 'Query and change SQL databases (SQLite, Postgres, SQL Server): every table is a type, and every query asked for is kept in the hub as a fn for next time.',
  about: [
    'Databases: tables of rows that last, for anything the person wants to keep and look up again (entries of any kind: tasks, items, notes, amounts and dates), and for questions about data already in a database.',
    'Its fns list the databases and their tables (database/databases), make a table and change it (database/create_table, database/alter_table, which wait for the person\'s approval), and make a table\'s ready-made fns to add, change, remove, list, count and sum its rows (database/table_fns_available, database/table_fns_generate).',
    'Its tables are a query source of the hub: see them with hub/records_types (source `database/<instance>`) and query them with hub/records_get_query, which saves each query as a hub fn the person can run again by name.',
    'It defines the fn kind `database/query`: its generated table fns (and queries saved before the hub wrote them) are fns of its database (such as `database/main.tasks_create` in the `main` database), run with database/run_query or by name.',
    'Reach for it when the person wants a list or log of their own kept for later (make a table, then generate its fns), or asks about rows in a database. Not for one fact to recall later (a memory) or for asking the person questions (the input system\'s forms), though a form\'s answers can be saved into a table with its fns.',
    'Load the context item `database/guide` before the first use: it walks through making a table and its fns, with the exact shapes.',
  ].join(' '),
  // its API groups: the hub indexes its fns by them (`database/api`, `database/api.<group>`)
  groups: [
    { name: 'queries', title: 'Queries', description: 'Run this system\'s saved queries (generated table fns, and queries saved before the hub wrote them) and drill into their groups; new queries are written by hub/records_get_query.' },
    { name: 'tables', title: 'Tables', description: 'The databases and their tables, and each table\'s ready-made fns (CRUD, counts, sums, relations).' },
    { name: 'schema', title: 'Schema', description: 'Create and change tables, and apply type changes a rescan found; every change waits for approval.' },
    { name: 'instances', title: 'Instances', description: 'Work forwarded to the instance that holds a database; called by this system\'s own tools only.' },
  ],
  configSecrets: [...CONFIG_SECRETS],
  // its config page (client/DatabaseConfig.vue): the connection by kind, tested before saving
  configComponent: { component: 'DatabaseConfig', mode: 'replace', actions: ['test_connection'] },
  // enrichment uses models; writes and schema changes wait for approval; its saved queries and generated table fns are
  // hub fns it searches (the link's search), reads and saves
  grants: { hub: ['ai', 'approvals', 'search', 'fns'], calls: ['hub/fns_get', 'hub/fns_save'] },
})
  .with({
    config: ginAs(DatabaseConfig),
    // the config page's check (`configComponent.actions`): sent by an admin before the database has a valid config
    actions: {
      test_connection: action({
        description: 'Open a connection read-only and say whether it answered, its dialect and how many tables it has (a new SQLite file is not made).',
        input: g.obj({ connection: ginAs(Connection) }),
        returns: ConnectionCheck,
      }),
    },
    attachments: {
      result: attachment({ description: 'Rows a query read, drawn by the app\'s result view with the visuals that fit them (a table always).', data: ResultData }),
    },
    kinds: {
      query: kind({
        description: 'A saved query over one database, kept as a fn of its database (`database/main.overdue_invoices`): running it reads rows, or, after the person approves, adds, changes or removes them. Its args are the query\'s params by name, plus `limit` / `offset` for a list and `sort` ([{ "column": "total", "dir": "desc" }]).',
        applicability: 'A question about the data in a database, or a change to it, that will come up again (overdue invoices, sales by month, add a task). Made by database/table_fns_generate (and, before the hub wrote queries, by this system\'s own query fns), never written by hand. New queries over a database are written by hub/records_get_query and saved as hub fns.',
        // `source`, or `instance` on a query saved before sources were named: both stay valid
        payload: ginAs(QueryPayloadStored),
        // a saved query that writes still waits for approval on every run
        approveChanges: false,
        // a query runs SQL and never calls a model, so its implementation says every run is free
        estimates: true,
        status: status('Querying {fn}…', 'Queried {fn}', 'Query {fn} failed'),
      }),
    },
    fns: {
      at_instance: fn({
        group: 'instances',
        description: 'Do one query tool\'s work on this database instance (the tools forward here with `on` when another instance has the database).',
        instructions: 'Called by this system\'s own tools only.',
        args: ginAs(InstanceOp),
        returns: ginAs(InstanceAnswer),
        deps: { getFn: hub.fns.fns_get, saveFn: hub.fns.fns_save },
        examples: [{ args: { op: 'run', fn: 'database/main.orders_by_status', args: { status: 'paid' } }, note: 'Run a saved query on the instance it runs on.' }],
        visibility: 'none',
        display: 'hidden',
        effects: SAVES_QUERIES,
        // `read` lets the system's own tools call it without asking (the writes it forwards ask for themselves)
        tags: ['database', 'read'],
      }),
      read_at_instance: fn({
        group: 'instances',
        description: 'Do one reading query tool\'s work on this database instance: its types, a draft\'s check, a table\'s generated fns (the read tools forward here with `on`).',
        instructions: 'Called by this system\'s own read tools only.',
        args: ginAs(ReadInstanceOp),
        returns: ginAs(InstanceAnswer),
        deps: { getFn: hub.fns.fns_get },
        examples: [{ args: { op: 'table-fns', table: 'orders' }, note: 'The generated fns of a table of the instance it runs on.' }],
        visibility: 'none',
        display: 'hidden',
        effects: { mode: 'read', free: true },
        tags: ['database', 'read'],
      }),
      change_schema: fn({
        group: 'schema',
        description: 'Create or change a table from a row type on one database instance, once approved (create_table and alter_table forward here).',
        instructions: 'Called by create_table and alter_table, which say which instance; the person approves the DDL first.',
        args: ginAs(SchemaArgs),
        returns: ginAs(SchemaChanged),
        examples: [{ args: { table: 'notes', type: { name: 'obj', props: { id: { type: { name: 'num', options: { whole: true } } }, text: { type: { name: 'text' } } } }, action: 'create', database: 'main' } }],
        visibility: 'none',
        approval: { preview: true, remember: false },
        status: status('Changing {args.table}…', 'Changed {args.table}', 'Changing {args.table} failed'),
        // changes to one table in the same step run in the model's order (saved queries that write claim it too)
        parallelClaims: ['table:{args.table}'],
        effects: { mode: 'delete', free: true, registry: [{ thing: 'types', action: 'create' }, { thing: 'types', action: 'update' }, { thing: 'types', action: 'remove' }] },
        tags: ['database', 'schema', 'write'],
      }),
      apply_type_changes: fn({
        group: 'schema',
        description: 'Apply the table type changes a rescan found that would break saved queries or drop a type. Proposed by the system for an admin to approve.',
        instructions: 'The system proposes it after a rescan; an admin approves it from the approval\'s type diff. Run it again with the same scan to no effect.',
        args: ginAs(ApplyArgs),
        returns: ginAs(SchemaChanged),
        examples: [{ args: { scan: 'scan_0f3c9a' }, note: 'The scan id comes from the proposal.' }],
        // only the system proposes it, for admins to approve: nobody calls it directly
        visibility: 'none',
        status: status('Applying type changes…', 'Applied type changes', 'Applying type changes failed'),
        effects: { mode: 'write', free: true, registry: [{ thing: 'types', action: 'update' }, { thing: 'types', action: 'remove' }] },
        tags: ['database', 'schema'],
      }),
      databases: fn({
        group: 'tables',
        description: 'The databases this system serves: each one\'s instance name (such as `main`, which other database fns take as `database`), its label for people, and its tables.',
        instructions: 'Call it first when you don\'t know which database to use, or whether a table for the request exists already. It takes no args: {}. Only databases the person may use are listed. An empty `tables` list means the database has no tables yet: make one with database/create_table. `writes` says whether rows can be added, changed and removed there, `schemaChanges` whether tables can be made and changed: a database can allow one and not the other.',
        args: g.obj({}),
        returns: g.list(ginAs(DatabaseSummary)),
        examples: [{ args: {}, result: [{ instance: 'main', label: 'Shop', tables: ['customers (people who buy)', 'orders (one per checkout)'], writes: true, schemaChanges: false }] }],
        visibility: 'llm',
        display: 'hidden',
        routing: { to: 'any' },
        effects: { mode: 'read', free: true },
        tags: ['database', 'read'],
      }),
    },
  })
  .with(({ fns }) => ({
    fns: {
      drill_down: fn({
        group: 'queries',
        description: 'The rows behind one group of a saved grouped query\'s result (a bar, a slice, a grouped row clicked), a page at a time: the query un-ravelled by @aeye/query\'s drillDown, each group key pinned to the clicked value.',
        instructions: 'Called by the app when a person clicks a part of a result that stands for a group; the result says it can be drilled (`drill`) with the fn and args to pass.',
        args: ginAs(DrillArgs),
        returns: ResultData,
        deps: { at: fns.read_at_instance },
        examples: [{ args: { fn: 'database/main.orders_per_status', args: {}, group: { status: 'paid' } }, note: 'The paid orders behind the "paid" bar.' }],
        // the person's click runs it, never the model: it takes a result's group, not a request
        visibility: 'user',
        routing: { to: 'any' },
        effects: { mode: 'read', free: true },
        tags: ['database', 'read'],
      }),
      table_fns_available: fn({
        group: 'tables',
        description: 'Every fn that could be generated for a table, grouped (CRUD, column helpers, the whole table, and each relation), the most useful first: its name, what it does, its signature, whether it writes, and whether it exists already (with its version).',
        instructions: 'Use it right after making a table, and whenever the person wants to add, change, remove, list, count or total the rows of one table: these ready-made fns (create, update, remove, selectPage, counts, sums, a parent\'s child counts, a row\'s rank among its siblings) are simpler and safer than a query written for the purpose. `table` is the table\'s name as database/databases lists it (`tasks`), with `database` (`main`) when there are several databases. Fns that write rows (create, update, remove) are listed only where rows can be written: when they are missing, the database\'s rows can only be read (database/databases says so in `writes`), so don\'t offer to add rows there. It only lists them: pass the `name`s you want to database/table_fns_generate to make them. One already made (state `current`) is a fn you can call by its `fn` name now; `stale` means the table changed since it was made: generate it again.',
        args: ginAs(TableFnsArgs),
        returns: ginAs(TableFnsList),
        deps: { at: fns.read_at_instance },
        examples: [
          { args: { table: 'projects', database: 'main' }, note: 'The fns of the projects table of the main database.' },
          { args: { table: 'owners', database: 'main' }, note: 'An owner gets projectCount, projectAvgValue and projectTotalValue from its projects.' },
        ],
        visibility: 'llm',
        display: 'hidden',
        routing: { to: 'any' },
        effects: { mode: 'read', free: true },
        tags: ['database', 'read'],
      }),
      table_fns_generate: fn({
        group: 'tables',
        description: 'Make (or bring up to date) some of a table\'s ready-made fns, by the names database/table_fns_available lists, as saved query fns of its database. Unchanged ones are left as they are; changed ones get a new version.',
        instructions: 'Give `table` and `database` as for table_fns_available (the table\'s name, such as `tasks`, never a fn\'s name) and `names` exactly as table_fns_available listed them (such as ["create", "update", "remove", "selectPage"]). The answer lists each fn made with its name and signature (`database/main.tasks_create(title: text, …)`): those are new fns, so load them before you call them, then call each by that name with the args its signature shows (or run it with database/run_query). A fn that writes (create, update, remove) waits for the person\'s approval every time it runs. `derived` adds derived fields (projectCount) to selectPage, to show, sort and filter on.',
        args: ginAs(TableFnsGenerateArgs),
        returns: ginAs(TableFnsGenerated),
        deps: { at: fns.at_instance },
        examples: [
          {
            args: { table: 'projects', database: 'main', names: ['selectPage', 'create', 'ownerRelativeValueRank'] },
            result: { database: { instance: 'main', label: 'Projects', dialect: 'sqlite' }, table: 'projects', fns: [{ fn: 'database/main.projects_selectPage', signature: 'database/main.projects_selectPage(owner?: num, limit?: num, offset?: num)', version: 1, status: 'created' }] },
          },
          { args: { table: 'owners', database: 'main', names: ['selectPage'], derived: ['projectCount', 'projectTotalValue'] }, note: 'Owners with their project count and total, sortable by them.' },
        ],
        visibility: 'llm',
        routing: { to: 'any' },
        effects: SAVES_QUERIES,
        tags: ['database', 'query'],
      }),
      run_query: fn({
        group: 'queries',
        description: 'Run a saved query fn by its name with its args, without loading it into your tools first. A read gives you its rows; a write waits for the person\'s approval.',
        instructions: [
          '`fn` is the saved query\'s name, exactly as a search hit or table_fns_generate gave it. Queries the hub wrote (`hub/...`) run with hub/records_run_query.',
          '`args` is ONE JSON object holding the query\'s params by name, exactly as its signature lists them: `database/main.orders_by_status(status: text, limit?: num, offset?: num, sort?: …)` takes {"status": "paid"}.',
          'Never a list, never a string holding JSON; leave out the params you don\'t need (those marked ? are optional), and leave `args` out only when the query has no required params.',
          '`sort` is a list of {"column": <a column>, "dir": "asc" or "desc"}.',
          'If the result says the input was invalid, it names the param that was wrong: fix that one and call again.',
          RESULT_GUIDE,
        ].join(' '),
        args: g.obj({
          fn: g.field(g.fnName(), { docs: 'The saved query fn, by its name as a search hit or table_fns_generate gave it (`database/main.orders_by_status`).' }),
          args: g.field(g.optional(ginAs(ParamValues)), { docs: PARAM_VALUES_DOCS }),
        }),
        returns: ginAs(QueryRun),
        deps: { at: fns.at_instance },
        examples: [
          { args: { fn: 'database/main.orders_by_status', args: { status: 'paid' } }, note: 'The first page.' },
          { args: { fn: 'database/main.orders_by_status', args: { status: 'open', offset: 50, limit: 50, sort: [{ column: 'customer', dir: 'asc' }] } }, note: 'The next page, by customer.' },
        ],
        visibility: 'llm',
        routing: { to: 'any' },
        // it runs any saved query, writes included; each write still waits for the person's approval
        effects: { mode: 'write', free: true },
        tags: ['database'],
      }),
    },
  }))
  .with(({ fns }) => ({
    fns: {
      create_table: fn({
        group: 'schema',
        description: 'Make a new table in a database from a row type: a description of its columns. Runs only after the person approves it (they see the SQL that will run).',
        instructions: [
          'Use it when the person wants to keep a new kind of list or log (entries of any kind) and no table for it exists yet (check with database/databases).',
          '`table`: the new table\'s name, lowercase with underscores (`tasks`). `database`: the instance name (`main`); leave it out when there is only one.',
          '`type` is the row type, always in this shape: {"name": "obj", "props": {<column>: {"type": <column type>}, …}}. Its "name" is always the word "obj", never the table\'s name, and each column is an object holding its type under "type", never the type itself.',
          'Column types: {"name": "text"}; {"name": "num"} (any number); {"name": "num", "options": {"whole": true}} (a whole number); {"name": "bool"}; {"name": "date"}; {"name": "timestamp"} (a date and time);',
          'a fixed set of choices {"name": "enum", "generic": {"V": {"name": "text"}}, "options": {"values": {"open": "open", "done": "done"}}}; and a column that may be left empty {"name": "optional", "generic": {"T": <column type>}}.',
          'Give an `id` column of whole numbers: it becomes the key, filled in by itself for each new row.',
          'Worked example, a tasks table: {"table": "tasks", "type": {"name": "obj", "props": {"id": {"type": {"name": "num", "options": {"whole": true}}}, "title": {"type": {"name": "text"}}, "hours": {"type": {"name": "num"}}, "status": {"type": {"name": "enum", "generic": {"V": {"name": "text"}}, "options": {"values": {"open": "open", "done": "done", "later": "later"}}}}, "due": {"type": {"name": "date"}}, "note": {"type": {"name": "optional", "generic": {"T": {"name": "text"}}}}}}}.',
          'Say in a sentence what table you will make before calling; the call waits for the person\'s approval and nothing exists until it comes back.',
          'What comes back: the database, the SQL steps that ran, and the table types now in the hub. Next, make the table\'s fns: database/table_fns_available, then database/table_fns_generate, each given the table\'s name (`tasks`) and `database`.',
          'Making a table and writing its rows are allowed apart: database/databases says, for each database, `schemaChanges` (tables can be made) and `writes` (rows can be added, changed and removed). Before you make a table for entries the person will add, check that `writes` is true.',
          'If it is refused (the database allows no schema changes, the table exists already, a type it can\'t read), tell the person the reason it gives; to change an existing table use database/alter_table.',
        ].join(' '),
        args: ginAs(TableArgs),
        returns: ginAs(SchemaChanged),
        deps: { change_schema: fns.change_schema },
        approval: { preview: true, remember: false },
        examples: [
          { args: { table: 'notes', type: { name: 'obj', props: { id: { type: { name: 'num', options: { whole: true } } }, text: { type: { name: 'text' } }, due: { type: { name: 'optional', generic: { T: { name: 'date' } } } } } } }, note: 'A whole-number id, a text column, and a date that may be empty.' },
          {
            args: {
              table: 'tasks',
              database: 'main',
              type: {
                name: 'obj',
                props: {
                  id: { type: { name: 'num', options: { whole: true } } },
                  title: { type: { name: 'text' } },
                  hours: { type: { name: 'num' } },
                  status: { type: { name: 'enum', generic: { V: { name: 'text' } }, options: { values: { open: 'open', done: 'done', later: 'later' } } } },
                  due: { type: { name: 'date' } },
                  note: { type: { name: 'optional', generic: { T: { name: 'text' } } } },
                },
              },
            },
            note: 'A tasks log: a title, the hours, a status from fixed choices, the due day and an optional note.',
          },
        ],
        status: status('Creating {args.table}…', 'Created {args.table}', 'Creating {args.table} failed'),
        // changes to one table in the same step run in the model's order (saved queries that write claim it too)
        parallelClaims: ['table:{args.table}'],
        effects: { mode: 'write', free: true, registry: [{ thing: 'types', action: 'create' }] },
        tags: ['database', 'schema', 'write'],
        // any instance answers: it picks the database and forwards there with `on`
        routing: { to: 'any' },
      }),
      alter_table: fn({
        group: 'schema',
        description: 'Change an existing table to match a row type: add, drop and change columns. Runs only after the person approves the steps.',
        instructions: [
          'Give `table` and the WHOLE row type as the table should be afterwards, in the same shape as database/create_table ({"name": "obj", "props": {<column>: {"type": <column type>}}}): every column you keep, plus the new ones.',
          'A column left out is dropped; dropping or narrowing a column can lose data, and the approval marks it so. Read the current columns first with hub/records_types (source `database/<instance>`).',
          'A column added to a table that has rows should be optional ({"name": "optional", "generic": {"T": …}}).',
          'Saved queries that read a narrowed table may break; the approval lists them. It waits for the person\'s approval, then gives the SQL steps that ran.',
          'Afterwards, generate the table\'s fns again (database/table_fns_generate) so they know the new columns.',
        ].join(' '),
        args: ginAs(TableArgs),
        returns: ginAs(SchemaChanged),
        deps: { change_schema: fns.change_schema },
        approval: { preview: true, remember: false },
        examples: [
          { args: { table: 'notes', type: { name: 'obj', props: { id: { type: { name: 'num', options: { whole: true } } }, text: { type: { name: 'text' } }, done: { type: { name: 'bool' } } } } }, note: 'Adds `done`, drops `due`.' },
          {
            args: {
              table: 'tasks',
              type: {
                name: 'obj',
                props: {
                  id: { type: { name: 'num', options: { whole: true } } },
                  title: { type: { name: 'text' } },
                  hours: { type: { name: 'num' } },
                  due: { type: { name: 'date' } },
                  note: { type: { name: 'optional', generic: { T: { name: 'text' } } } },
                  owner: { type: { name: 'optional', generic: { T: { name: 'text' } } } },
                },
              },
            },
            note: 'Keeps every column it lists and adds an optional `owner`, which existing rows leave empty (a column it leaves out, like `status`, is dropped).',
          },
        ],
        status: status('Changing {args.table}…', 'Changed {args.table}', 'Changing {args.table} failed'),
        // changes to one table in the same step run in the model's order (saved queries that write claim it too)
        parallelClaims: ['table:{args.table}'],
        effects: { mode: 'delete', free: true, registry: [{ thing: 'types', action: 'update' }] },
        tags: ['database', 'schema', 'write'],
        // any instance answers: it picks the database and forwards there with `on`
        routing: { to: 'any' },
      }),
    },
  }))
  .with(({ fns }) => ({
    context: {
      guide: context({
        description: 'How to keep a list or log of the person\'s own in a database table, and how to read and change data in the databases.',
        content: [
          '# Databases',
          '',
          'A database holds tables of rows that last. A fn arg that takes a table (`table`) takes the table\'s name as database/databases lists it (`tasks`), with the database\'s instance name (`main`) as `database`; never a fn\'s name. Every query is kept as a fn of the kind `database/query`, such as `database/main.tasks_create`, so it can be run again later by name.',
          '',
          '## Keeping something new (a list or log of any kind)',
          '',
          '1. Call database/databases ({}) to see the databases (their instance names, such as `main`) and the tables they have. If a fitting table exists, skip to step 3.',
          '2. Call database/create_table with the table\'s name and its row type. The row type is always {"name": "obj", "props": {<column>: {"type": <column type>}}}: "name" is the word "obj", and each column holds its type under "type". For example:',
          '   {"table": "notes", "database": "main", "type": {"name": "obj", "props": {"id": {"type": {"name": "num", "options": {"whole": true}}}, "text": {"type": {"name": "text"}}, "who": {"type": {"name": "optional", "generic": {"T": {"name": "text"}}}}, "due": {"type": {"name": "date"}}, "done": {"type": {"name": "bool"}}}}}',
          '   Column types: text, num (add "options": {"whole": true} for whole numbers), bool, date, timestamp, enum for fixed choices ({"name": "enum", "generic": {"V": {"name": "text"}}, "options": {"values": {"a": "a", "b": "b"}}}), and optional ({"name": "optional", "generic": {"T": …}}) for a column that may be empty. A whole-number `id` is the key and fills itself in.',
          '   The call waits for the person to approve; say what you are making and don\'t say it exists until the result comes back.',
          '3. Call database/table_fns_available with the table\'s name and database, such as {"table": "notes", "database": "main"}, to see its ready-made fns, then database/table_fns_generate with the same `table` and `database` and the names you need, usually ["create", "update", "remove", "selectPage"]. They are saved fns such as `database/main.notes_create`. Fns that add or change rows are offered only where database/databases says `writes` is true.',
          '4. Load the new fns (they are not in your tools yet) and call them with the args the signature table_fns_generate gave shows. `database/main.notes_create` adds a row (its args are the columns, such as {"text": "Call back", "due": "2026-11-24", "done": false}); `database/main.notes_selectPage` lists rows. Or run any of them without loading with database/run_query {"fn": "database/main.notes_create", "args": {…}}.',
          '',
          '## Reading and changing data',
          '',
          QUERY_STEPS,
          '- The hub writes every query: hub/records_types shows the hub\'s data and every database (each database is the source `database/<instance>`), and hub/records_get_query takes a detailed description in the exact table and field names with that `source`. It reuses or writes a query, saves it as a hub fn and runs it. For a time window give both ends ("between a start date and an end date").',
          '- hub/records_edit_query changes a saved query that is close but not right.',
          '- database/alter_table changes a table\'s columns: give the whole row type as it should be afterwards.',
          '',
          '## What to expect',
          '',
          RESULT_GUIDE,
          'Making or changing a table, and every query that writes, wait for the person\'s approval each time. If something is refused, tell the person the reason it gives.',
          'Never draw a chart yourself: rows a query reads are drawn for the person, and a system for saved views (when this chat has one) keeps them as a chart.',
        ].join('\n'),
        fns: [fns.databases, fns.run_query, fns.table_fns_available, fns.table_fns_generate, fns.create_table, fns.alter_table, hub.fns.records_types, hub.fns.records_get_query],
        tags: ['database'],
      }),
      // what every chat agent is told about databases, in its system prompt
      basics: context({
        title: 'Databases',
        description: 'Tables that keep the person\'s rows, each also a type; saved queries; the exact row-type shape for a new table.',
        summary: 'Keep lists and logs as database tables; the hub queries them (hub/records_types, hub/records_get_query). Load database/guide first.',
        content: [
          'A database (the database system) keeps **tables** of rows that last, for anything the person wants to keep and look up again (entries of any kind). A fn arg that takes a table takes the table\'s name as database/databases lists it (`tasks`), with the database\'s instance name (`main`) as `database`.',
          'Its tables are queried through the hub: every query is saved as a fn the person can run again by name. Before hub/records_get_query writes a new one from your description, search fns for a saved query by what it does.',
          `Before any query, call hub/records_types (no args first, then the types you need) to learn the types, their fields and where the data lives (the hub's data or which database: source \`database/<instance>\`). ${ASK_WHEN_AMBIGUOUS}`,
          'To keep something new: see the databases and their tables, and whether rows can be written there (`writes`), with database/databases; make a table with database/create_table (it waits for the person\'s approval); then make its ready-made fns to add, change, remove and list rows with database/table_fns_generate, and call those. Those fns are for your calls: the person adds an entry by telling you in the chat (or with a form, where this chat has forms) and sees the entries by asking you (or in a lasting view, where it has them). Say it to them that way, never as fn names to run.',
          'Writing and reading are different fns: to keep an entry call the table\'s add fn with values the person gave; to show entries (the person asks to see, list or check them, or you just added one and they want the list) call its list fn, which draws the rows for them. Never add, change or remove a row to show or test something: a made-up row is a lie in their data.',
          'A row type is always {"name": "obj", "props": {<column>: {"type": <column type>}}}: "name" is the word "obj", and each column holds its type under "type", such as {"name": "obj", "props": {"title": {"type": {"name": "text"}}, "due": {"type": {"name": "date"}}}}.',
          'Load database/guide before the first use: it has the column types and each step with its args.',
        ].join('\n'),
        fns: [fns.databases, hub.fns.records_types, hub.fns.records_get_query],
        tags: ['database'],
        inject: { into: [agents.startingWith(hub.fns.chat)] },
      }),
    },
  }));

/** The database contract's type. */
export type DatabaseContract = typeof database;
/** The query result attachment's data. */
export type ResultDataValue = Infer<typeof ResultData>;
