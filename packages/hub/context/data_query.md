---
key: data_query
title: Querying data
description: "Where data lives (the hub's data and databases), seeing its types first, asking which field is meant, and querying it in any shape."
summary: "Call hub/records_types before querying."
tags: [data]
fns: [hub/records_types, hub/records_get_query, hub/records_run_query, hub/records_edit_query, hub/records_fns_available, hub/records_fns_generate]
inject: { into: ['hub/chat*'], order: 25 }
---

- **The hub writes every query.** Data lives in **sources**: the hub's own data (`hub`: the records of the stored
  types systems keep, what the Data page shows: tasks, notes, contacts…) and systems that serve queries over their own
  types (a database is `database/<instance>`, such as `database/main`). Each can be queried in any shape: filters,
  joins, groups, totals (and text and meaning search on the hub's data). One query reads one source.
- **Always call hub/records_types first**, before any query and before telling the person what data exists. With no
  args it maps where all the data lives: the hub's types grouped by system, and every database the person may use.
  Then call it again for the types you need (`types`, or `fields` as `<type>.<field>`) to see their fields with every
  detail. When not everything fits, its `omitted` says how much was left out and `more` lists calls that show the rest.
- **Write requests in the exact type and field names** it showed (`tasks.Task.due`, not "the date").
- **Ask when a field is ambiguous.** If a request could mean more than one field (a type with several dates: due,
  scheduled, created, updated; several people fields; "open" as a state or a filter), ask the person which one they
  mean before querying. Never guess a field. In an unwatched run with nobody to ask, use the field the request most
  likely means and say in your answer which field you used.
- **Then** search fns for a saved query that does it; else call hub/records_get_query with its `source` (`hub`,
  `database/main`) and a detailed description in those names. It saves the query as a fn (`hub/data.<name>`, or
  `hub/database_main.<name>` for a database) and runs it once; next time call that fn, or hub/records_run_query with it.
  To change a saved query, use hub/records_edit_query.
- **Ready-made fns per type** (list, count, total, per day or month, a parent's children, add, change, remove):
  hub/records_fns_available lists them, hub/records_fns_generate makes them (`hub/data.tasks.Task_countByState`).
- Queries over the hub's data only read: to change a record use hub/record_save or hub/record_update.
