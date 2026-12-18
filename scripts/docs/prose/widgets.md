A fn that returns a `ResultTable` (a database query, `hub/records_table`, any fn of that shape) is drawn by the result
view, which offers every **visual** that can draw it. The hub and the web app have only two of their own, the table and
the value cards (`BUILT_IN_CONTRIBUTIONS`); every chart is a system's contribution to `hub/visuals`. The bundled
widgets system contributes the chart families (part of a whole, bars, over time, distribution, cross-tab, calendar,
timeline, network, hierarchy, gauge, candlestick, ranges, profiles, progress: about a hundred styles over every ECharts
series but the map), each with a style picker, and draws them with the ECharts its client bundles; while it is not
connected, a result is a table or value cards. Any other system may add its own the same way. A **widget** is a saved
view of such a fn, kept by the widgets system: the visuals to switch between, a plan per argument, presets, the actions
on each row and what a click opens.

**How a fit is judged.** Every visual declares the data it draws as a **shape**: its channels (`channel(name, label,
kinds, { required, many, min, role })`: the column kinds each takes, and whether it wants a `group` key or a
`measure`), how many rows it draws, whether it only tells the truth about a whole result (`whole`: a pie of one page
lies), rules over the values (`distinct`, `non-negative`, `bounded`, `distinct-columns`, `links`), how it stays honest
when the result is bigger (`size`), its styles, the args it drives (`claims`: a time axis sets a range) and its
priority. A style may ask for more than its visual does: `needs` (channels bound), `columns` (how many columns a
channel binds: a waterfall draws one measure and no series) and `rules` of its own (a radar needs three to sixteen
categories); a style that can't draw the data is not in the picker (`styleProblems`). Column facts come from the source and the rows: a source may declare a column's `role` (the database knows a
GROUP BY key from an aggregate) and `key`; `resultFacts(table)` works out the rest (numeric, temporal, opaque ids that
are never drawn, distinct counts, ranges) and adds the column's gin facts (an enum's members, a number's range,
`ginTypeFacts`). Visuals are ranked in one order everywhere (`rankedVisuals`): the most columns drawn first, then
priority, then registry order. A visual that can't draw the data is not offered.

**Your own chart.** A system adds a visual by declaring it in `contributes` with `visual(...)` and drawing it in
`client({ visuals: { [HUB_VISUALS]: { name: { component } } } })`, as the widgets system does for its charts. Draw it
with ECharts: add `echarts` (an exact version) to the system's `package.json` and import only the charts and
components it uses from `echarts/core`; the client build bundles it with the system (only `vue` and `@fnloom/sdk` are
shared with the chat). The component gets `VisualView`: the `table`, its `facts`, the columns bound to each channel
(`bind`, complete), the `style` picked, the theme's `palette` (`visualTheme(palette)` is an ECharts theme matching the
widgets system's charts; draw again when the palette changes), the result's `title`, the page's row `opener` and the
look the result asks of it (`options`, as the system that draws the visual defines them; the widgets system's charts
take `ChartOptions`). It
emits `drill(rowIndex)` when a bar, slice or point is clicked and `range({ from, to })` when the person zooms a time
axis (`VISUAL_EMITS`). While it draws it may offer the result view's Export image: `inject(VISUAL_IMAGE)` and set a
PNG/SVG exporter, cleared on unmount; `inject(VISUAL_DRILLABLE)` says whether a click drills. There is no SDK chart wrapper: use ECharts as it is documented. A `veto`
beside the component may refuse a fit the shape allows. Test that it is offered for its data with `kit.visuals(table)`.

<!-- include: scripts/docs/samples/charts.ts#visual -->

<!-- include: scripts/docs/samples/charts.ts#component -->

<!-- include: scripts/docs/samples/charts.ts#client -->

**Widgets.** A widget is a fn of the widgets system's kind `widgets/widget` whose payload is a `WidgetSpec` (its
contract and helpers are the widgets system's own, in `systems/widgets/shared`, not the SDK's): its `source` (a read fn returning a table), its `visuals` (each `{ visual, style, bind, options? }`; a channel left
out takes the default binding; a chart's `options` are its look, `ChartOptions`: `colors` (the series' colours in
order), `legend` (`top`, `bottom`, `right` or `none`), `axis` (the value axis's `title`, number `format` such as
`$#,##0` or `0.0%`, `min`, `max`) and `labels` (values on the marks); `chartLook(visual)` resolves them with the
chart's mark, direction and grouping for code that draws the same chart elsewhere), a plan per source arg (`args`: a chip with a label, choices with their own words and a
default, `pinned` to a value, or `hidden` when the arg has a default), `presets` (named chips that set several args),
the `range` args a time or calendar visual drives, the `paging` args (`limit` and `offset`, `WINDOW_ARGS`, which the
buffered pager drives), `actions`, a `drill` and `live`. Values may be relative dates (`today-7d`,
`startOf(month)`), resolved each time it runs, so a saved widget stays current. Its args are the source's minus the
pinned ones, the paging and range args optional; the paging and range args are found with `pagingOf` and `rangeOf`. A
run calls the source as a child run and returns a `WidgetResult`, which is core's `ShownResult` (what the app's result
view draws for any shown result: the rows, offered visuals, pager, range, row actions, drill, live) with the chips and
presets the widgets client draws in the result view's `controls` slot (`ResultControls`); bindings that no longer fit
are listed as problems, never a failure. A widget may move to another source when every arg it plans exists there with
a compatible type. Versions,
visibility, review and search come free, as for any fn. Rows that came from a write are read-only.

**Row actions** are derived, never listed by hand: each method of a row's type (a column's `ref`) is offered, labelled
from its name (`actionLabel`), with a form for the args left after binding (`rowActionOptions`); a widget may also
bind any fn's args to columns. Anything that is not a read asks after its form (`confirmOf`); a widget can add a
confirm, never remove one. What follows is derived (`deriveThen`): rows returned open as a new level, a write
refreshes, else a status line. A click on a bar, slice or row runs the widget's `drill` (its args from the row,
`boundArgs`), else the drill its rows declare (`ResultTable.drill`: a fn that reads the rows behind one group, with
the source's args and the clicked row's group key columns as `group`, paged by `limit` / `offset`), else opens the
row's action menu. A drill opens in a modal as a widget of its own, a table first. A saved database query that groups
rows declares its drill on its own (`database/drill_down`, through `@aeye/query`'s `drillDown`); a NULL group or an
"Other" slice opens nothing. Give a stored type methods to make its records actionable.

**Making widgets.** People ask in the chat ("show my open tasks by owner as bars"). `widgets/make_widget` is an agent
fn handed the source: it reads a sample (`hub/read_table`) and proposes against a strict schema built for that call
(the widgets system's `widgetProposalSchema`): only the visuals that draw the sample, each style an enum, each channel's columns an enum of
the columns it may bind, a typed plan for exactly the source's unclaimed args. A broken widget can't be spelled. The
chat shows the proposal drawn as it will be; the person presses Save (`widgets/save_widget`). The agent never saves.
