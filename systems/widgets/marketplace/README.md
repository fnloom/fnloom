# Widgets

Saved views of a fn's table: charts, calendars, cards and tables with their controls and presets, kept to look at
again.

## What you can ask

- "Chart orders per week from the sales database as a line chart, and keep it."
- "Show my open tickets as cards, newest first."
- "Draw my saved revenue widget for this quarter."

## What it needs

- A fn that returns a table to draw: a database query, an API request, a synced calendar. Install Database for SQL
  data.

## Limits

- A proposed widget is a preview until the person saves it.
- It draws what its fn returns; refreshing a widget runs that fn again. A chart of totals needs a fn that already
  groups and totals (a query with the sum or count).
