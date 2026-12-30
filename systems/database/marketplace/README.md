# Database

Ask questions of a SQL database in plain words: SQLite, Postgres or SQL Server. Every table becomes a type the chat
understands. The hub writes each query (its data query, the same one it uses for its own records and every other
source), the database runs it, and a query you keep is saved on the hub to run again, from a chat, a schedule or a
widget. The fns each table gets are made by the hub too.

## What you can ask

- "How many orders shipped last month, by region?"
- "Show the ten customers with the most open tickets."
- "Keep that query so I can run it every Monday." (with the Schedule system)
- "Add a notes column to the projects table."

## What it needs

- A connection to one database per instance (a file path for SQLite, or a connection string), kept secret.
- Whether it may only read, or also change data, and whether it may change tables, set on its config page.

## Events

What a hook can react to (Admin › Events turns each on or off): rows written through the hub (by a saved query or a
record change), and for admins, tables created or altered, a scan finding the tables changed (and whether that waits
for approval), those changes applied, and the database becoming unreachable or reachable again. Databases don't say
when rows change outside the hub: for "new rows in a table", run a query on a schedule.

## Limits

- Changing tables (create, alter) always asks first; read-only databases never write.
- Large results are cut to a page at a time; an admin sets the data query’s limits (Admin › Limits › Data query).
- A query that runs past its time, or whose run is cancelled, is stopped in the database itself (Postgres and SQL Server
  cancel it; SQLite runs each statement to the end), and a write stopped before it commits is rolled back. A write that
  doesn’t stop in time is reported as maybe written, never as failed.
- Who may use each database is set per instance.
