A system whose data lives outside the hub (a database, a service's tables) can let people query it the way they query
the hub's own records, with the hub data query (`hub/records_types`, `hub/records_get_query`, saved `hub/data.<name>`
queries, drill-down, the Data page's tables). It becomes a **query source**: it declares a query type for each of its
queryable types, and checks and runs the queries the hub writes over them.

**The hub is the only query author.** People and agents ask in words; the hub's authoring agent writes the query
against the declared types, checks it, saves it, pages it, limits it and keeps it as a fn. A source never writes,
edits or saves a query: it says what it can't run, and runs what it is given. A system with its own chat fns over its
data still hands the writing to the hub's pipeline (`@fnloom/sdk/query`), as the database system's `get_query` does.

### Declaring queryable types: `TypeDecl.query`

A type is queryable when its declaration carries a `QueryTypeDecl` (`@fnloom/core`'s `query-source.ts`) in `query`:

- `def`: the type's `@aeye/query` `TypeDef` as JSON: its fields with their field types, relations by name (joins),
  indexes, identity and an estimate of its row count. Its `name` is the type's name in queries (a table's, `orders`).
  The hub parses it with `@aeye/query` and checks every query against it; the backing (how a field is read, which
  table it is) stays in the system.
- `visibility`: who sees each field, by name: `user` (people only), `llm` (models only), `query` (only queries use
  it: an internal id). A field it leaves out is everyone's.
- `option`: `{ label, description? }`, the fields that label a record in search, pickers and mentions.
- `describe`: an `@aeye/query` expression that reads a record as text in the person's own words.

The manifest carries the declarations, so the hub knows every source's types without asking; they show in
`hub/records_types` beside the hub's own stored types, one source per system instance, each person seeing the types
whose audience lets them in (a `user` field is left out of what models read). The database system declares
one per table after each scan (`systems/database/server/catalog.ts`: the engine's type of the table, its title column
as `option.label`).

### Checking and running: `impl.query`

The implementation's `query: { validate, run }` (`QueryImpl` in `@fnloom/sdk`) serves the two link calls. Having it
makes the system's hello say the `query` feature (`QUERY_FEATURE`), so a hub that doesn't know query sources, or a
system without it, never sends either.

Before calling either, the hub has already checked the query against the declared types (`@aeye/query`): it only
reads, its joins chain at most two deep (four per select), every type and field it names is one the asker may see,
and a saved query whose types changed since it was written is refused as stale. Before a run, the hub's cost estimate
(the declared row counts) must be under the admin's cost limit (Admin › Limits › Data query).

- `validate(request, ctx)` → `string[]`: the source's own checks, one problem per line (none: it can run it). The
  request is `{ query, as }`: the query (`@aeye/query` `QueryDef` JSON) and who it is for. Refuse here what only the
  source knows: not configured yet, a person it isn't shared with, a function its dialect lacks, a write on a read-only
  database. The hub calls it on each draft the authoring agent tries, and again before every run.
- `run(request, ctx)` → `QueryRows` (`{ columns, rows }`: the column names once, then each row in column order). The
  request adds:
  - `params`: the values of the query's params, bound by name. The page is a param too (`limit`, `offset`): the hub
    pages every call (50 rows when a call gives no limit, at most 500), so the query arrives already paged;
  - `includeTotal`: count the whole result too (`@aeye/query`'s `includeTotal`, a `$total` column among the rows);
  - `maxRows`: answer at most this many rows (the page and one more, so the hub knows there is a next page);
  - `timeout`: how long it may take, in ms (the admin's time limit); stop it and throw past it. The hub stops waiting
    a moment after it anyway, and answers the person that the query ran too long;
  - `as`: `{ user, run? }`, the person it runs for (and their run). Apply the source's own audience and row rules as
    that person; never run it with more than they may see.

  Compile it the source's own way, read only: the database system parses it with `parseQueryRequest`, emits SQL for
  its dialect with its engine's `toSQL(query, dialect, { params, includeTotal })` over its own backings, and reads it
  in a read-only transaction. Throw to refuse (the person sees the message).

`ctx` is the system context: the config, the data folder, `ctx.data` as the system. Only an instance connected now
whose hello says `query` is a source: one that is not is left out of `hub/records_types`, and a run that needs it is
refused (`QUERY_SOURCE_GONE`, try again once it is connected).

One query reads one source for now: the hub's records, or one system instance's types. Queries across sources are a
later step.

### The worked example: the database system

`systems/database/server` is the query source to copy. `catalog.ts` declares each scanned table's `query` (the engine
type, the title column); `impl.ts`'s `query` checks a request with `sourceProblems` (configured, `mayUse` on the
database's audience for `request.as.user`, `compileQuery(engine, query, { readOnly: true })`) and runs it compiled for
the database's own dialect (SQLite, Postgres, SQL Server), its rows cut to `maxRows`, refused past `timeout`:

```ts
system.implement({
  fns: { … },
  query: {
    validate: (request) => Promise.resolve(sourceProblems(request.query, request.as.user)),
    async run(request) {
      const problems = sourceProblems(request.query, request.as.user);
      if (problems.length > 0) { throw new Error(problems.join(' ')); }
      const parsed = parseQueryRequest(engine, { query: request.query });
      if (parsed.query === null) { throw new Error('The query could not be read.'); }
      const emitted = engine.toSQL(parsed.query.toJSON(), dialect, { params: request.params, includeTotal: request.includeTotal });
      const read = await withTimeout(db.read({ sql: emitted.sql, params: emitted.params }), request.timeout);
      return { columns: read.columns, rows: read.rows.slice(0, request.maxRows) };
    },
  },
});
```

### Testing a source

`FakeHub` asks the connected system as the hub would: `hub.queryValidate({ query, as })` answers `{ problems }`, and
`hub.queryRun({ query, params, includeTotal, maxRows, timeout, as })` answers the rows (or rejects with the source's
refusal). Test what the source decides: a good query runs, a field it doesn't have and a write are problems, a person
it isn't shared with is refused by both, rows stop at `maxRows`. `systems/database/server/link.test.ts` does each.
