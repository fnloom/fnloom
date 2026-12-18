# Widgets

Saved views of a fn's table: charts, calendars, cards and tables with their controls and presets, kept to look at
again.

## What you can ask

- "Chart orders per week from the sales database as a line chart, and keep it."
- "Show my open tickets as cards, newest first."
- "Draw my saved revenue widget for this quarter."
- "Show my project plan as a gantt with dependency arrows, the critical path highlighted and tasks grouped by phase."
- "Draw my tasks as a graph coloured by state and sized by estimate, with overdue ones ringed."
- "Make it a stacked bar chart in our brand blue and orange, legend on top, the axis in dollars with the values on the bars."

## Charts

Fourteen chart families, each with styles to pick from. Two draw plans and links:

- **Timeline (gantt):** a bar per row from its start to its end. Optional columns turn it into a project plan:
  - `id` and `depends_on` (a JSON list or comma-separated ids): an arrow from each bar's end to its dependent's start.
  - `critical` (yes/no): bars and arrows on the critical path in a strong colour.
  - `progress` (0 to 1, or 0 to 100): the bar filled as far as it is done.
  - `due`: a due marker, red when the row ends after it or it passed while not done.
  - `parent` (or `group`, `phase`): rows listed under their group's heading; a row named like the group heads it.
  - A row that starts and ends together is a milestone; a today line shows when today is in the plan.
  - On a phone the chart scrolls sideways in its own box, with a fade at the edge, while the labels stay put.
- **Network:** a row per link from a source to a target. Optional columns: `kind` (parent, blocks, related,
  duplicate, or any other) styles each link, with a key under the chart; `state` colours the source node (done green,
  blocked red, cancelled grey), `estimate` sizes it, `overdue` rings it in red, and `name` labels it. A row with no
  target adds a node with no links.

Columns with these names are used on their own; any other column of the right kind can be chosen in a widget's
Settings, or asked for when the widget is made.

Any chart can be given its look: the series' colours, where the legend goes (top, bottom, right or hidden), the value
axis's title, number format (`$#,##0`, `0.0%`) and range, and values written on the bars, points or slices.

## What it needs

- A fn that returns a table to draw: a database query, an API request, a synced calendar. Install Database for SQL
  data.

## Events

What a hook can react to (Admin › Events turns each on or off): a widget saved, and a widget that no longer fits
its source (a column it draws was renamed or removed), told once a day per widget.

## Limits

- A proposed widget is a preview until the person saves it.
- It draws what its fn returns; refreshing a widget runs that fn again. A chart of totals needs a fn that already
  groups and totals (a query with the sum or count).
