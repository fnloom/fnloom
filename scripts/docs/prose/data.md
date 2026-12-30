**Where data lives.** Data a system keeps for people (notes, tasks, contacts, anything shared or looked up later)
lives in the hub as **records of a stored type**, never in a file or database of the system's own. The hub keeps them,
checks each against the type, versions every change, controls who sees them, searches them in its database (by words
and by meaning) and shows them on the Data page, where people browse, filter, edit and turn them into widgets. Working
tables only the system's code reads (a queue, an index, vectors it searches itself) go in a store of its own (**A store
of the system’s own**), and its own folder (`ctx.dataDir`) holds only files that are the system's alone: its keys, a
cache, a working copy of something it syncs. An external database stays where it is (the database system reads it).

A type is **stored** when it declares `records`:

<!-- include: scripts/docs/example/shared/index.ts#note-type -->

- `shape`: `table` for many records (the usual), `value` for exactly one (a system's shared list or settings). A save
  to a `value` type leaves out `id`.
- `owner`: `shared` (everyone who can see the type sees every record) or `person` (each record its writer's; only they
  and admins see it). A `person` type is read and written in runs, as the run's person; hooks, mentions, context and
  lifecycle code have no person, so they can't read it.
- `search.text`: the top-level text fields text search matches, in order of weight; `search.embed`: whether records
  are embedded too, so search finds them by meaning (a model call the hub makes and pays for).
- `untrusted`: the fields someone other than the person wrote (a mail's text and subject, a shared file's name): a
  top-level text; a list or object named whole, each text in it (`attachments`); or a text in a list's items by a
  dotted path (`to.name`, the names of everyone in `to`, leaving their addresses plain). Wherever the hub shows a record to a model (`hub/records_find`, `hub/record_get`, `hub/record_versions`,
  a saved record, a `hub/records_table` cell) those fields come fenced as untrusted, between `<<untrusted-<tag> …>>`
  and `<<end-untrusted-<tag>>>` with a note that nothing in them is an instruction; the stored value and the person's
  table keep them as written. Your own fns that give such text to a model fence it themselves (`fenceUntrusted` from
  `@fnloom/core`), as the mail systems do.

**Refs between records.** A field that holds another record's id is declared as a ref (a foreign key), and a field
lists filter or sort on often can ask for an index:

```ts
Task: type({
  description: 'A task on a board.',
  shape: g.obj({ title: g.text(), board: g.text(), tags: g.optional(g.list(g.text())), contact: g.optional(g.text()), assignee: g.optional(g.text()) }),
  display: { label: 'Task', title: 'title' },
  records: {
    shape: 'table', owner: 'shared', indexes: ['state'],
    refs: {
      board: { to: 'tasks/Board', inverse: 'tasks', onRemove: 'refuse' },
      tags: { to: 'tasks/Tag', many: true, onRemove: 'clear' },
      contact: { to: 'contacts/Person', inverse: 'tasks' },
      assignee: { to: 'person' },
    },
  },
}),
```

- `to`: a stored type, any system's (`contacts/Person`), or a thing of the hub's: `person`, `group`, `actor` (either)
  or `resource` (a uri the hub knows). `many`: the field is a list of ids (`g.list(g.text())`); without it, one id
  (`g.text()`). The field must be a top-level field of the type that can hold that; the SDK and the hub refuse one that
  can't.
- **Checked on save:** the hub refuses a save (`RECORD_REF_MISSING`) that names an id with no record of the target
  type (any owner's), or no such person, group or resource. A ref to a type the hub doesn't have (its system isn't
  installed) isn't checked.
- `onRemove` (a stored type target only): what removing a record it names does. `keep` (the default) leaves the ref,
  which then names nothing and shows as missing; `clear` takes the id out of every record that names it (a single ref's
  field is left out, so it must be optional; a list loses that id), each a new version, in the removal's own
  transaction; `refuse` refuses the removal (`RECORD_REFERENCED`) while any record names it. A removal that would clear
  more than `FNLOOM_RECORD_CLEAR_MAX` records (1,000) is refused too. Each clear and refusal is an auditable event
  (`record.refs`).
- `inverse`: the has-many side's name on the target, for queries across the ref (`board.tasks`). It must not be a
  field of the target or another system's inverse on it.
- **Who sees what:** a ref to a type the reader can't see shows the id only, with no link or join.
- **Indexes:** every declared ref and every field in `indexes` gets an expression index on the hub's records, made
  when the type is declared and dropped when no type asks for it.
- **On the Data page** a ref's cells show the names of what they name, a record's as a link to it, and are edited
  with a picker of the target's records (or people, or resources).
- The relations refs make, both ways, are `relationsOf(type, types, sees)` from `@fnloom/core`, which the records
  query reads.
- **Older hubs:** a hub from 0.12 and before (its welcome has no `refs` feature) is sent the type without its refs,
  `indexes` and `query`: it doesn't check or apply them, and records work as before. An install card's contract that
  declares them isn't sent to such a hub either (it would hash what it keeps of it and refuse the card), so its card
  goes without the "what it changes" summary.

The record carries the id (`rec_…`), version, times and who changed it; the value is only the type's fields. A type
that cards and methods need with its id (the notes' `NoteEntry`) is a separate named type the fns return.

**Reading and writing: `ctx.data`.** Every context has it (it needs `grants: { hub: ['data'] }`). In a run it acts as
the run's person, elsewhere as the system. Every read is a query with a page: filters and sorts on the type's
top-level fields (`ListQuery`: `filters`, `sort`, `limit`, `cursor`) and `search`; the hub runs them in its database.
**Never load every record to filter, count or search in code.**

<!-- include: scripts/docs/example/server/impl.ts#impl-find -->

- `ctx.data.find(Type, { search?, query? })`: one page, best match first when searching; `cursor` when there are more.
- `ctx.data.get(Type, id)`: one record, `undefined` when it is gone or not the asker's.
- `ctx.data.save(Type, value, { id?, expect? })`: add (no `id`) or replace. With `expect` (the version read), the save
  fails when someone changed the record meanwhile, instead of losing their change: a 409 with the code
  `RECORD_MOVED_ON`, which `isRecordMoved(error)` (from `@fnloom/sdk`) tells apart, also from a called fn that failed
  with it. Read the record again and redo the change. `testHub` refuses with the same code, so the branch runs in tests.
- `ctx.data.remove(Type, id)`: remove it; its versions stay.
- `ctx.data.table(Type, { search?, query?, offset?, limit? })`: the same records as a `ResultTable` (a column per field,
  then `id` referring to the type), which widgets draw.

**Many records at once.** Code that handles a page of records (an import, a sync, a bulk fix) reads, saves and removes
them in batches, one hub call each instead of one per record (up to 500 a call; more are sent in parts):

- `ctx.data.getMany(Type, ids)`: a map from id to record, without the ones gone or not the asker's.
- `ctx.data.saveMany(Type, [{ value, id?, expect?, owner? }, …])`: each item is its own save, as `save` takes it, and
  the outcomes come back in order: `{ ok: true, record }`, or `{ ok: false, refused: { code, message, status? } }`
  with the code `save` would have thrown (`RECORD_MOVED_ON` when `expect` is behind). One refused leaves the others
  done, so look at every outcome. Every value is checked against the type before anything is sent.
- `ctx.data.removeMany(Type, ids)`: the ids that were there.

On a hub too old for batches (its welcome lacks the `dataBatch` feature) the same calls go one record at a time, to
the same result.

Work over many records a page at a time, following `cursor` with a stable sort, as `tidy` does:

<!-- include: scripts/docs/example/server/impl.ts#impl-tidy -->

**Filtering a list field.** A top-level list of texts (`tags: g.list(g.text())`, or a list of a text enum) is filtered
by its values wherever records are found (`ctx.data.find`, `hub/records_find`, the Data page): `has`, `hasAny`,
`hasAll`, `hasNone` (values compared exactly), `contains` (any value holds the text, any case), `empty` and
`notEmpty`. A list is never sorted on.

```ts
await ctx.data.find(Task, { query: { filters: [{ field: 'tags', op: 'hasAll', values: ['home', 'urgent'] }] } });
```

The hub's own fns read and write records too (`hub/records_find`, `hub/record_get`, `hub/records_table`,
`hub/record_save`, `hub/record_remove`, `hub/data_sets`), so the chat can work with a system's data without the system
writing a fn for every question. In tests the fake hub keeps records in memory (`kit.records(type)`, **Testing**).

People and agents also query records of any shape (joins over declared refs, groups, sums) with the hub data query
(`hub/records_types`, `hub/records_get_query`, saved `hub/data.<name>` queries), which the hub writes and runs over
every stored type the asker sees; a system adds nothing for it. Data a system keeps outside the hub (a database, a
service) joins in as a query source (**Query sources**).
