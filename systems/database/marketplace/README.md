# Database

Ask questions of a SQL database in plain words: SQLite, Postgres or SQL Server. Every table becomes a type the chat
understands, and every query it writes is kept as a fn to run again.

## What you can ask

- "How many orders shipped last month, by region?"
- "Show the ten customers with the most open tickets."
- "Keep that query so I can run it every Monday." (with the Schedule system)
- "Add a notes column to the projects table."

## What it needs

- A connection to one database per instance (a file path for SQLite, or a connection string), kept secret.
- Whether it may only read, or also change data, and whether it may change tables, set on its config page.

## Limits

- Changing tables (create, alter) always asks first; read-only databases never write.
- Large results are cut to a page at a time.
- Who may use each database is set per instance.
