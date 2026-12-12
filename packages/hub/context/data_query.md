---
key: data_query
title: Querying data
description: "Where data lives (the hub's data and databases), seeing its types first, asking which field is meant, and querying it in any shape."
summary: "Before any data question call hub/records_types to see the types, fields and where they live; ask which field when it's ambiguous; then hub/records_get_query (or database/get_query)."
tags: [data]
fns: [hub/records_types, hub/records_get_query, hub/records_run_query, hub/records_edit_query]
inject: { into: ['hub/chat*'], order: 25 }
---

- **The hub's data** is the records of the stored types systems keep (what the Data page shows: tasks, notes,
  contacts…). It can be queried in any shape: filters, joins, groups, totals, text and meaning search. **Databases**
  (the database system, when installed) are queried the same way, with the same args.
- **Always call hub/records_types first**, before any query and before telling the person what data exists. With no
  args it maps where all the data lives: the hub's types grouped by system, and every database the person may use.
  Then call it again for the types you need (`types`, or `fields` as `<type>.<field>`) to see their fields with every
  detail. When not everything fits, its `omitted` says how much was left out and `more` lists calls that show the rest.
- **Write requests in the exact type and field names** it showed (`tasks.Task.due`, not "the date").
- **Ask when a field is ambiguous.** If a request could mean more than one field (a type with several dates: due,
  scheduled, created, updated; several people fields; "open" as a state or a filter), ask the person which one they
  mean before querying. Never guess a field. In an unwatched run with nobody to ask, use the field the request most
  likely means and say in your answer which field you used.
- **Then** search fns for a saved query that does it; else call hub/records_get_query (`source` `hub`) or
  database/get_query (`source`: the database) with a detailed description in those names. It saves the query as a fn
  (`hub/data.<name>`) and runs it once; next time call that fn, or hub/records_run_query with it.
- Queries over the hub's data only read: to change a record use hub/record_save or hub/record_update.
