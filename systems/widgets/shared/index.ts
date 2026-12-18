/**
 * The widgets system's contract (`shared/`), after product's widget plan (build-8-widgets-design.md is binding). A
 * widget is a saved view of a read fn that returns a `ResultTable`: the visuals it switches between, a plan per source
 * argument (a chip, pinned or hidden), presets, the range args a chart drives, the paging args its buffered pager
 * drives, a drill and the row actions it narrows (`WidgetSpec` in `@fnloom/core`).
 *
 * - **The kind** `widgets/widget`: a saved widget is a fn of this kind, kept in the hub (`hub/fns_save`), never here. A
 *   run calls its source as a child run with the resolved args and the first window, checks the bindings against the
 *   real columns, and returns a `WidgetResult` the app draws.
 * - **make_widget** is an authoring fn: an agent on `ctx.ai()` reads the source and a real sample, then proposes a
 *   widget against a strict schema built for that source. It never saves; the chat shows the proposal with its preview
 *   and a Save button.
 * - **save_widget** is the person's Save (`visibility: 'user'`): it keeps the proposal as a `widgets/widget` fn.
 * - **The charts** (`charts.ts`): every chart family a result can be drawn with, contributed to the hub's visual
 *   registry (`hub/visuals`) with its shape; the hub and web app keep only the table and value cards.
 * - **The client** (`client/`) draws the charts with ECharts (bundled here), a proposal's card with Save and a saved
 *   widget's result (keeping the look picked in its Settings) through the result-renderer slot, and owns the saved
 *   widgets' page (`/s/widgets/saved`).
 */
import { DrawnWidget, DrawWidgetArgs, MakeWidgetArgs, SaveWidgetArgs, WIDGET_KIND, WIDGETS_SYSTEM, WidgetProposal, WidgetSpec } from './spec.ts';
import { agents, context, fn, g, ginAs, hub, kind, system, type Infer } from '@fnloom/sdk';
import { CHART_CONTRIBUTIONS } from './charts.ts';
import { widgetsEvents } from './events.ts';

export { CHART_CONTRIBUTIONS, CHART_FAMILIES, CHART_VISUALS, isChartFamily, type ChartFamily, type ChartVisual } from './charts.ts';

/** A saved widget, as gin (`WidgetSpec`'s type). */
export const WidgetPayload = ginAs(WidgetSpec);

/** What `save_widget` gives: the widget fn, its version, and whether it is new. */
export const SavedWidget = g.obj({ fn: g.fnName(), version: g.num({ min: 1, whole: true }), created: g.bool() });

/**
 * A widget over a saved query that counts open tasks by stage (columns `stage`, `count`), as the examples write it.
 * A count needs a source that aggregates: `hub/records_table` gives one row per record and never counts.
 */
export const TASKS_BY_STAGE: WidgetSpec = {
  title: 'Open tasks by stage',
  source: 'database/main.open_tasks_by_stage',
  visuals: [{ visual: 'category', style: 'bar', bind: { x: ['stage'], y: ['count'] } }, { visual: 'table', style: 'table', bind: {} }],
  args: {},
  presets: [],
};

const status = {
  active: { one: 'Drawing {fn}…', many: 'Drawing {n} widgets…' },
  retry: { one: 'Drawing {fn} again…', many: 'Drawing {n} widgets again…' },
  done: { one: 'Drew {output.title}', many: 'Drew {n} widgets' },
  failed: { one: 'Drawing {fn} failed', many: '{n} widgets failed' },
};

/** What callers of `make_widget` read. */
const MAKE_USAGE = [
  'Use it when the person wants to keep a chart, table, calendar or cards of some rows to look at again ("a chart of my sales by month I can open any time"), or to change a widget they have.',
  'Not needed just to show rows once: a fn that returns a table is already drawn for the person when it runs.',
  '`source` is a fn that only reads and returns a table, by its name as your tools and search hits spell it: a saved query (`database/main.sales_by_month`), a table\'s generated selectPage fn, or hub/records_table. Find it first (a search, or hub/records_get_query to make the query); if none exists, make it first.',
  'A chart of totals or counts by something needs a source that already groups and totals (a query that does the sum or count): a source that gives one row per item can\'t be charted as totals.',
  '`request` says what to show in the person\'s words: the measure, what it is grouped by, the chart type, how it should look when they say (colours, where the legend goes, the value axis\'s title, number format and range, values written on the bars), the filters they want to change and any named presets ("This month").',
  '`args` is ONE JSON object (never a list or a string) of the source\'s own args by name, used to read a sample: give a value for every required arg, and leave out optional ones such as `sort`, `limit` and `offset` (the widget plans them).',
  '`fns` lists other fns to offer as a row action or a click-through, only when the person asks for one. `widget` is the widget to change, by its name (`widgets/sales_by_month`).',
  'Set `show` to true when the person asked to see it now ("show me", "chart my …"): the proposal opens drawn; false opens it collapsed.',
  'What comes back is a proposal (its name, title, what it shows and a preview), not a saved widget: the person presses Save under it in the chat. Tell them to press Save; don\'t say it is saved. Once saved it is a fn `widgets/<name>` they can open again from the Widgets page or by running it.',
  'If it fails, read the reason (a source that does not read or return a table, a required arg missing from `args`) and fix that, or tell the person.',
].join(' ');

/** The saved widgets' page segment (`/s/widgets/saved`). */
export const WIDGETS_PAGE = 'saved';

/** The widgets system's contract. */
export const widgets = system(WIDGETS_SYSTEM, {
  description: 'Saved views of a fn\'s table (charts, calendars, cards, tables) with their controls, presets, drill and row actions, proposed in the chat and kept by the person.',
  about: [
    'Widgets: lasting views of rows (a chart, a table, a calendar or cards) the person can open again, with chips to change filters and dates.',
    'Its one fn for you is widgets/make_widget: give it a fn that returns a table (a saved query, a table\'s list fn, hub/records_table) and what to show, and it proposes a widget with a preview; the person keeps it by pressing Save in the chat.',
    'It defines the fn kind `widgets/widget`: a saved widget is a fn `widgets/<name>` that reads its source again each time it runs, so the view stays current; saved ones are listed on the person\'s Widgets page.',
    'Reach for it when the person wants a chart or view to keep and come back to. Never draw a chart yourself (no ASCII art or text bars): a fn\'s table is drawn for the person when it runs, and widgets keep such a view.',
    'It only reads: changing data is the source system\'s fns. Load the context item `widgets/guide` before the first use.',
  ].join(' '),
  groups: [{ name: 'widgets', title: 'Widgets', description: 'Propose a widget over a fn that returns a table, and keep it when the person presses Save.' }],
  // make_widget's agent is on a model; saved widgets are hub fns; runs read sources, the visual registry and row actions
  // events: it tells the hub of widgets saved, and of ones that no longer fit their source
  grants: { hub: ['ai', 'fns', 'events'], calls: ['hub/fns_get', 'hub/fns_save', 'hub/read_table', 'hub/visuals', 'hub/row_actions'] },
  // the saved widgets, searched by the hub, each opened in a new chat (was the Data page's Widgets tab, /data/widgets)
  pages: [{ segment: WIDGETS_PAGE, title: 'Widgets', description: 'Saved views of data. Open one in a chat to run it with its controls and actions.', icon: 'grid', component: 'WidgetsPage' }],
  // every chart a result can be drawn with (charts.ts), drawn by the client's ECharts; the hub keeps only the table and value cards
  contributes: [...CHART_CONTRIBUTIONS],
})
  .with({
    events: widgetsEvents,
    kinds: {
      widget: kind({
        description: 'A saved widget, kept as a fn (`widgets/<name>`): running it reads its source fn\'s table again with the widget\'s args and draws it for the person, with its chart types, chips, presets, click-through and row actions.',
        applicability: 'A view of a fn\'s rows the person will look at again (open tasks by stage, sales by month, this week\'s events). Proposed by widgets/make_widget and kept when the person presses Save; never written by hand.',
        payload: WidgetPayload,
        // a widget only reads; its row actions ask for themselves
        approveChanges: false,
        status,
        // a widget is drawn for the person: never folded into a group or the Dense line
        ungrouped: true,
      }),
    },
    fns: {
      make_widget: fn({
        group: 'widgets',
        description: 'Propose a widget, a lasting chart, calendar, cards or table view with its controls and presets, over a fn that returns a table. It shows the person a preview with a Save button; it saves nothing itself.',
        instructions: MAKE_USAGE,
        args: ginAs(MakeWidgetArgs),
        returns: ginAs(WidgetProposal),
        deps: { getFn: hub.fns.fns_get, readTable: hub.fns.read_table, visuals: hub.fns.visuals, rowActions: hub.fns.row_actions },
        examples: [
          {
            args: { source: 'database/main.sales_by_month', request: 'Sales by month as a line chart, with a control for the region and presets for this year and last year.', show: true },
            note: 'The person asked to see it: the proposal opens with its chart drawn.',
          },
          {
            args: { source: 'hub/records_table', request: 'My open tasks as cards, only tasks/Task records.', args: { type: 'tasks/Task' }, show: false },
            note: 'A pinned record type over one row per record (records_table never counts; a count by stage needs a query that aggregates); the proposal opens collapsed.',
          },
          {
            args: { source: 'database/main.sales_by_region', request: 'Same widget, but over sales by region as a pie.', widget: 'widgets/sales_by_month', show: true },
            note: 'Changing a widget to another source: allowed when every arg it plans exists in the new source.',
          },
          {
            args: { source: 'database/main.sales_by_category', request: 'Sales per category as bars, with chips for the start and end dates, opening on this month.', args: { from: '2026-11-01', to: '2026-11-30' }, show: true },
            note: 'A source with required date params: `args` gives one value for each, to read a sample; optional ones like sort are left out.',
          },
        ],
        status: {
          active: { one: 'Making a widget…', many: 'Making {n} widgets…' },
          retry: { one: 'Making the widget again…', many: 'Making {n} widgets again…' },
          done: { one: 'Proposed {output.spec.title}', many: 'Proposed {n} widgets' },
          failed: { one: 'Making a widget failed', many: '{n} widgets failed' },
        },
        // the agent is a model call of the run; it reads its source and keeps nothing
        effects: { mode: 'read' },
        // the proposal's preview and its Save button are for the person: never folded into a group or the Dense line
        ungrouped: true,
        tags: ['widgets', 'read'],
      }),
      draw: fn({
        group: 'widgets',
        description: 'Run a widget once, a saved one by its fn name or a spec written inline, and give its result to draw live, or its first chart as an SVG picture, with when its data was read.',
        instructions: 'Code and people use it (the artifacts system draws a widget embedded in a document live in the app with format "result", and freezes it into an export with format "svg"); the model makes widgets with widgets/make_widget. Give `widget` (a saved widget fn, `widgets/sales_by_month`) or `spec`, not both. `args` are the widget\'s own args (its chips). A widget whose source can\'t be read, or whose chart can\'t draw the rows, comes back with `problem` saying why instead of a picture.',
        args: ginAs(DrawWidgetArgs),
        returns: ginAs(DrawnWidget),
        deps: { getFn: hub.fns.fns_get, readTable: hub.fns.read_table, visuals: hub.fns.visuals, rowActions: hub.fns.row_actions },
        examples: [
          { args: { widget: 'widgets/sales_by_month', format: 'svg', width: 800, height: 400 }, note: 'A saved widget\'s first chart, frozen as SVG for a PDF.' },
          { args: { spec: TASKS_BY_STAGE, format: 'result' }, note: 'A widget written inline, drawn live.' },
        ],
        status: {
          active: { one: 'Drawing a widget…', many: 'Drawing {n} widgets…' },
          retry: { one: 'Drawing a widget again…', many: 'Drawing {n} widgets again…' },
          done: { one: 'Drew {output.title}', many: 'Drew {n} widgets' },
          failed: { one: 'Drawing a widget failed', many: '{n} widgets failed' },
        },
        // it only reads its source; people and code call it, the model makes widgets with make_widget
        effects: { mode: 'read' },
        visibility: 'user',
        display: 'hidden',
        tags: ['widgets', 'read'],
      }),
      save_widget: fn({
        group: 'widgets',
        description: 'Keep a proposed widget as a `widgets/widget` fn of the person, or save over the widget it changes.',
        instructions: 'The person presses Save under a proposal; the model never calls it. `replace` saves over that widget (its owner only).',
        args: ginAs(SaveWidgetArgs),
        returns: SavedWidget,
        deps: { saveFn: hub.fns.fns_save, getFn: hub.fns.fns_get },
        examples: [{
          args: { name: 'open_tasks_by_stage', description: 'Open tasks counted by stage, as bars.', spec: TASKS_BY_STAGE },
          result: { fn: 'widgets/open_tasks_by_stage', version: 1, created: true },
        }],
        // the person saves it from under the proposal; the model doesn't
        visibility: 'user',
        status: {
          active: { one: 'Saving {args.name}…', many: 'Saving {n} widgets…' },
          retry: { one: 'Saving {args.name} again…', many: 'Saving {n} widgets again…' },
          done: { one: 'Saved {output.fn}', many: 'Saved {n} widgets' },
          failed: { one: 'Saving {args.name} failed', many: '{n} widgets were not saved' },
        },
        effects: { mode: 'write', free: true, registry: [{ thing: 'fns', action: 'create', kind: WIDGET_KIND }] },
        ungrouped: true,
        tags: ['widgets', 'write'],
      }),
    },
  })
  .with(({ fns }) => ({
    context: {
      guide: context({
        description: 'How to keep a chart, table, calendar or cards of some rows as a widget the person can open again.',
        content: [
          '# Widgets',
          '',
          'When a fn that returns a table runs, the app draws its rows for the person (a table, or a chart that fits the columns). Never draw a chart yourself in text. A widget keeps such a view: it is saved as a fn `widgets/<name>` that reads its source again each time, so it stays current.',
          '',
          '## Making one',
          '',
          '1. Find the source: a fn that only reads and returns a table. Usually a saved database query (search fns for one by what it reads, or make one with hub/records_get_query), a table\'s generated selectPage fn, or hub/records_table.',
          '   For totals or counts by something (sales per month, tasks per person), the source must already do the sum or count: ask hub/records_get_query for "total amount per month between a start date and an end date". A source that gives one row per item can only be shown as a list, table, cards or calendar.',
          '2. Call widgets/make_widget with `source`, `request` (what to show, in the person\'s words), `args` (one JSON object with a sample value for each required arg of the source, such as {"from": "2026-11-01", "to": "2026-11-30"}; leave out sort, limit and offset), and `show` (true when they want to see it now).',
          '   Example: {"source": "database/main.sales_by_month", "request": "Sales per month as a line chart, opening on this year", "args": {"from": "2026-01-01", "to": "2026-12-31"}, "show": true}',
          '   The chart\'s look goes in `request` too when the person asks for it: its colours, where the legend goes (top, bottom, right or hidden), the value axis\'s title, number format ($ or %) and range, and values written on the bars or slices. Otherwise each chart picks good defaults.',
          '3. It comes back as a proposal with a preview and a Save button. Tell the person to press Save if they want to keep it; until they do, nothing is saved.',
          '',
          '## Plans and graphs',
          '',
          'A gantt with dependencies needs a source with one row per task: a start and an end date, a name, and (each optional) an id, the ids it depends on (a JSON list or comma-separated text), whether it is on the critical path (yes/no), progress (0 to 1 or 0 to 100), a due date, and a group (a parent or phase). Columns named id, depends_on, critical, progress, due and parent are bound on their own; ask for "a gantt with dependency arrows and the critical path" in `request`. A row whose start and end are the same is a milestone; a today line is drawn when today is in the plan.',
          '   Example: {"source": "database/main.project_plan", "request": "My project as a gantt with dependency arrows, the critical path highlighted and tasks grouped by phase", "args": {}, "show": true}',
          'A graph of tasks needs one row per link: from, to, and (each optional) the link\'s kind (parent, blocks, related, duplicate), and the From task\'s state (colours it), estimate (sizes it), overdue (a red ring) and name. A row with an empty to adds a task with no links. Ask for "a graph coloured by state, sized by estimate".',
          '',
          '## Afterwards',
          '',
          'A saved widget is listed on the person\'s Widgets page, and running `widgets/<name>` draws it again with its chips. To change one, call widgets/make_widget again with `widget` set to it and what to change.',
          'A widget only reads. Its rows may offer actions (mark done, edit) that are the source table\'s own fns, and those ask for approval as usual. A widget does not refresh or notify anyone on its own when it is not open.',
        ].join('\n'),
        fns: [fns.make_widget],
        tags: ['widgets'],
      }),
      // what every chat agent is told about widgets, in its system prompt
      basics: context({
        title: 'Widgets',
        description: 'Keeping a chart, table, calendar or cards of some rows as a widget the person can open again.',
        summary: 'To keep a chart or view of rows, call widgets/make_widget; the person keeps it by pressing Save.',
        content: [
          'A **widget** (the widgets system) is a lasting view of rows (a chart, a table, a calendar or cards) the person can open again. To keep one, call widgets/make_widget with a fn that returns a table as its `source` and what to show; it proposes the widget with a preview, and the person keeps it by pressing Save. Until they do, nothing is saved.',
          'A saved widget is a fn `widgets/<name>`, listed on the person\'s Widgets page; it reads its source again each time, so it stays current. For something the person keeps track of, a widget is the way to see its entries.',
          'A widget only reads, and it refreshes or notifies no one on its own. Never draw a chart in text. Load widgets/guide before the first one.',
        ].join('\n'),
        fns: [fns.make_widget],
        tags: ['widgets'],
        inject: { into: [agents.startingWith(hub.fns.chat)] },
      }),
    },
  }));

/** The widgets contract's type. */
export type WidgetsContract = typeof widgets;
/** What `save_widget` gives. */
export type SavedWidgetValue = Infer<typeof SavedWidget>;
export * from './spec.ts';
export * from './chart-options.ts';
