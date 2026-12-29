**A store of the system's own.** Some systems keep working tables of their own: a timer's queue, an index of the
copies they keep, vectors they manage themselves. That is a **store**: the system's private SQL database, declared in
its contract and opened by the SDK wherever the admin placed it. Each question below is its own context item.

### When should a system keep a store instead of hub records?

Data people see, search and share stays in hub records (**Stored types and the data system**): the hub checks,
versions, shares and searches them, and shows them on the Data page. A store is for what only the system's code
reads: a queue of work, an index, bookkeeping, vectors it searches itself. Nobody browses a store, and the hub never
searches it. Files the system keeps for itself (keys, a cache, copies too big for a table) stay in its data folder
(`ctx.dataDir`, **Config, events, lifecycle and data**), and a store can index them. Never keep a SQLite file of your
own in the data folder: a store is that database, placed, migrated, backed up and moved by the hub.

### How do I declare a store in a system's contract?

```ts
export const notes = system('notes', { description: 'Keeps notes and finds them by meaning.' })
  .with({ store: store({ description: 'Notes and their embeddings.', vectors: true }) });
```

- `description`: what the store holds, shown when the system is installed and on its Storage panel.
- `vectors`: whether it keeps vectors (`ctx.store.vectors(name)`); an external database must then be able to hold
  them (pgvector, SQL Server 2025).
- `engines`: the engines it may run on (default all: `sqlite`, `postgres`, `sqlserver`).

A contract declares at most one store. Its tables come from the migrations the server hands to `serve`.

### Where does a system's store live?

**Where it lives is the admin's choice**, made when the system is installed: with the system (the default: SQLite
with sqlite-vec in its data folder), on the hub (SQLite in the hub's data folder; the system's statements go over
its link), or in an external Postgres or SQL Server database, in a schema the admin names. The hub tells the system
in its welcome; the system's code is the same in every placement, so never branch on where the store is.

### What happens to a system's store when an admin moves it?

A move (Admin › Systems › <system> › Storage, or `fnloom system store move`) holds calls to the system, gives runs
still going a minute to finish (then asks the admin to cancel them or keep waiting), closes the store and copies it: a
SQLite copy between the hub and the system, or, to or from Postgres or SQL Server, the same migrations on an empty
schema and then every table and vector set copied in pages, with row counts checked. The copy runs in the system's
own process (it reaches its file, the external database and the hub's file), and the store opens on its new side
before calls go again; the old copy is kept as a backup until the admin deletes it. A move that fails part-way leaves
the store where it was.

What this means for an author:

- Nothing in the system's code changes for a move: `ctx.store` waits while it happens and then runs on the new side.
- Keep what a store holds in its tables and vector sets. Files the system writes beside it stay where they are.
- A store with vectors can't move to an engine that can't hold them (no pgvector, SQL Server before 2025, or a vector
  set larger than the engine takes: 1998 numbers on SQL Server, 8192 on SQLite, 16000 on Postgres), and the move is
  refused before it starts. Pick vector sizes every engine you list in `engines` takes.
- When the system is removed, its store is kept by default (listed as orphaned) and picked up again when the
  instance comes back; the admin can delete it with the removal instead.

### How do I write a store's tables and migrations?

The server writes the tables as a TypeScript interface (Kysely's view of them) and an ordered list of
`migration(id, up)`, forward only; ids never change once shipped:

```ts
export interface NotesDb extends StoreDb {
  notes: { id: string; title: string; tags: string[] | null; created_at: Date };
}

export const migrations = [
  migration('001-notes', async (db) => {
    await db.schema.createTable('notes')
      .addColumn('id', 'text', (c) => c.primaryKey())
      .addColumn('title', 'text', (c) => c.notNull())
      .addColumn('created_at', t.timestamp(), (c) => c.notNull())
      .execute();
    await db.vectors.create('note_text', { dimensions: 1024 });
  }),
  migration('002-tags', async (db) => {
    await db.schema.alterTable('notes').addColumn('tags', t.json()).execute();
  }),
];
```

- `t.json()`, `t.timestamp()` and `t.bool()` are the column types engines disagree on; each becomes the engine's own
  (`jsonb`, `timestamptz`, `boolean` on Postgres; text, milliseconds and 0 or 1 on SQLite) and is read back as the
  system wrote it (the parsed value, a `Date`, a boolean). Every other type (`text`, `integer`, `real`) is written as
  Kysely takes it.
- `db.vectors.create(name, { dimensions })` makes a set of vectors (sqlite-vec `vec0`, pgvector, `VECTOR(n)`).
- What ran is recorded inside the store, each id with a checksum of its code. A migration changed or removed after it
  ran is refused, and the system stays down with that error: add a new migration instead.
- A SQLite store is snapshotted before pending migrations run (the last three kept); a migration that fails puts the
  snapshot back and the system reports its store `failed`.

### How does a migration handle what differs between engines?

A migration knows its engine (`db.engine`), for what `t` doesn't cover: an identity column (`autoIncrement()` on
SQLite, `generatedByDefaultAsIdentity()` on Postgres, `identity()` on SQL Server), or long text that SQL Server must
index or call `nvarchar(max)`. Keys and anything indexed are `varchar(n)`; times as numbers are `bigint`, which
Postgres reads back as text, so parse them with `z.coerce.number()`.

### What does a system with a store need before it takes calls?

**`serve` takes the migrations, and nothing runs until the store is ready.** Hand them to `serve` with
`store: { migrations }`. The store opens where the hub says and its pending migrations run before the system takes a
call or runs `started`; until then the hub holds calls to it (fn runs, hooks, firings, authoring) for up to two minutes,
then refuses them with "<system> is getting its storage ready". A system with a store lists `better-sqlite3` and
`sqlite-vec` in its `system.json` `server.external` (and `pg`, or `tedious` and `tarn`, to run on an external
database): they carry native code, so the installer fetches them beside the bundle. A system the hub runs from its
source folder gets the Postgres and SQL Server drivers from the hub instead, which installs them into its drivers
folder when the store is placed there (they are not in the base install); the versions it installs are the ones the
system's `server.external` names.

### How does a fn read and write its system's store?

**In code it is `ctx.store`**: Kysely over the tables (typed when the implementation is `contract.implement<NotesDb>`),
plus `vectors(name)`. Transactions carry vectors too:

```ts
export const createImpl = () => notes.implement<NotesDb>({
  fns: {
    add: {
      async run({ title, body }, ctx) {
        const id = crypto.randomUUID();
        await ctx.store.transaction().execute(async (tx) => {
          await tx.insertInto('notes').values({ id, title, tags: null, created_at: new Date() }).execute();
          await tx.vectors('note_text').upsert(id, await embed(ctx, body));
        });
        return ctx.done({ id });
      },
    },
  },
});
```

`ctx.store` is one object for the system's whole life, so code may keep it (a timer or a queue set up in
`started`): each statement waits while the store is being opened, migrated or moved, as a held call does, and then
runs on the connection open at that moment, on whichever side and engine the store is on.

Inside a transaction, use its `tx` for every statement: the store is one connection, so a statement on `ctx.store`
waits for the transaction to end. On the hub, a transaction holds the store's file for itself under a lease (30
seconds between statements); one that goes quiet longer is rolled back. Keep transactions short, and never wait on a
person or a model inside one.

On the hub, one statement reads at most 100,000 rows (and about 64 MB); a read past either is refused with
`STORE_TOO_MANY_ROWS`, so read big tables in parts: a `where` on an indexed column, or `limit` and `offset`. Rows
come a page at a time over the link, so a result bigger than one link frame is fine: `execute()` gathers the pages,
and `stream()` hands rows on as each page comes. A read outside a transaction runs beside the hub's own work, and
one that runs past a minute is refused with `STATEMENT_TIMEOUT`: give its `where` an index.

### How does a system keep vectors in its store and find the nearest ones?

Declare the store with `vectors: true`, and make each set in a migration with `db.vectors.create(name, { dimensions })`
(a name of lowercase letters, digits and underscores). Then `ctx.store.vectors(name)` (or `tx.vectors(name)` in a
transaction) has three methods, each keyed by a string the system chooses (usually a row's id):

- `upsert(key, vector)` adds or replaces one vector; a vector of another size than its set is refused.
- `remove(keys)` removes one key or a list of them.
- `nearest(vector, { k?, keys? })` gives the `k` nearest (default 10, at most 4096), each `{ key, distance, score }`:
  cosine distance, and `score` as a similarity from 0 to 1. `keys` limits the search to those keys.

Make the vectors with the hub's embedders (`ctx.llm.embed(texts)`), never by calling a model provider directly.
Every engine computes cosine distance the same way, so the results don't change when the store moves.

### How do I type the tables of one part of a system on their own?

`storeTables<IndexTables>(ctx.store)` is Kysely's query builders over the store's executor (and
`storeTables<IndexTables>(tx)` inside a transaction), typed by that part's interface (an index, a queue) whatever
`implement<Db>` says, with no cast.

### How do I run a work queue in a system's store?

`storeWorkBackend(ctx.store)` is `@ayepi/work`'s Queue, Store and PubSub over the store, to spread into `createWork`;
its tables are `workMigrations('002-work')`, listed with the system's own migrations:

```ts
export const migrations = [migration('001-notes', ...), ...workMigrations('002-work')];

const backend = storeWorkBackend(ctx.store);
const work = createWork({ work: [due] as const, ...backend });
```

It keeps `@ayepi/sqlite`'s semantics in SQL every engine and the hub's guard take: leases with redelivery (a lapsed
lease comes back as the next attempt), a claim no two workers can both win, dedupe keys, dead letters
(`backend.queue.dead()`), keys with a time to live, an atomic `setIfNotExists` and `increment`. Its queue moves with
the store. PubSub stays in the process (an instance is one process). The engine counts an item's delay from when it
was enqueued and writes it to the store a moment later; wait for its `queued` event (`onEvent`) before moving a
test's clock on. `workTables(ctx.store)` reads the tables themselves. Testing a store and its work queue is in
**Testing**.
