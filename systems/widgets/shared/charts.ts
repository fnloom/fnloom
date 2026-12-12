/**
 * Every chart a result can be drawn with: all charts and visuals are defined there and nowhere else: the widgets system's contributions to the hub's visual registry (`HUB_VISUALS`).
 * Each family declares the data it draws as a `VisualShape` (channels, rules, size strategy, claims, styles, priority),
 * so the hub, `make_widget`'s agent and the browser judge a fit and rank it with core's `rankVisuals`, the same way as
 * the table and value cards every result has without widgets. The client (`client/charts/`) draws them with ECharts.
 *
 * Fourteen families, each with a style picker, use every ECharts 6.1.0 series but `map` (geography needs map data the
 * app would have to ship); `lines` draws on a cartesian grid (the ranges' arrows and dumbbells). Family and style names
 * are stored in saved widgets (`WidgetVisual`): never rename one without an alias (`server/upgrade.ts`).
 */
import type { ColumnKind, ContributionDecl, VisualShapeInput } from '@fnloom/core';
import { channel, visual } from '@fnloom/sdk';

const NUM: ColumnKind[] = ['integer', 'number'];
const TIME: ColumnKind[] = ['date', 'datetime'];
const CAT: ColumnKind[] = ['text', 'boolean'];
const KEY: ColumnKind[] = ['text', 'boolean', 'date', 'datetime'];
/** Keys matched up and never shown: a row's id. */
const ID: ColumnKind[] = ['text', 'integer', 'uuid'];
/** A list of ids: a JSON array, or text separated by commas. */
const LIST: ColumnKind[] = ['json', 'text', 'integer', 'uuid'];
/** A yes or no: a boolean, or text (yes/true/1), or a number (non-zero). */
const FLAG: ColumnKind[] = ['boolean', 'text', 'integer'];

/**
 * The column names the timeline's optional channels bind by default (case and separators ignored), so a table of
 * tasks or a project plan draws its arrows, critical path and progress without a binding, and other tables are
 * unchanged.
 */
export const TIMELINE_NAMES = {
  id: ['id', 'key', 'task_id', 'taskId'],
  dependsOn: ['depends_on', 'dependencies', 'deps', 'blocked_by', 'predecessors', 'depends'],
  critical: ['critical', 'is_critical', 'on_critical_path', 'critical_path'],
  progress: ['progress', 'percent_done', 'percent_complete', 'done_percent', 'complete', 'completion'],
  due: ['due', 'due_date', 'due_at', 'deadline'],
  group: ['group', 'parent', 'parent_name', 'phase', 'epic', 'stage_group'],
} as const satisfies Record<string, readonly string[]>;

/** The column names the network's node and edge channels bind by default. */
export const NETWORK_NAMES = {
  kind: ['kind', 'relation', 'edge_kind', 'link_kind', 'edge_type', 'link_type'],
  name: ['name', 'title', 'source_name', 'node_name'],
  color: ['state', 'status', 'color', 'colour', 'category'],
  size: ['size', 'estimate', 'estimate_hours', 'effort', 'points'],
  flag: ['flag', 'overdue', 'late', 'flagged', 'alert'],
} as const satisfies Record<string, readonly string[]>;

/** The most slices a part-to-whole chart draws before folding the rest into "Other". */
export const PART_TO_WHOLE_MAX_SLICES = 20;
/** The most categories on one axis before a category chart draws the first ones and says so. */
export const CATEGORY_COMFORT = 50;
/** The most axes a radar reads well with (and the fewest that make a shape). */
export const RADAR_AXES = { min: 3, max: 16 } as const;
/** The most series a grouped or stacked bar chart keeps apart by colour. */
export const SERIES_COMFORT = 12;
/** The most rows a slope chart or rings draw before they tangle. */
export const SLOPE_MAX = 20;
export const RINGS_MAX = 6;

/** The chart families, in registry order (after the hub's table and value cards). */
export const CHART_FAMILIES = [
  'part', 'category', 'time', 'distribution', 'crosstab', 'calendar', 'timeline', 'network', 'hierarchy', 'gauge', 'finance', 'range', 'profile', 'progress',
] as const;
export type ChartFamily = (typeof CHART_FAMILIES)[number];

/** A chart family: its switcher label and icon (from the web app's icon set), one line about it, and its shape. */
export interface ChartVisual {
  readonly label: string;
  readonly icon: string;
  readonly description: string;
  readonly shape: VisualShapeInput;
}

/** Only one measure and no series: the styles that draw a single sequence (a waterfall, a pareto). */
const ONE_MEASURE = { y: { max: 1 }, series: { max: 0 } } as const;
/** Two or more measures and no series: the styles that draw the first measure differently from the rest. */
const MEASURES = { y: { min: 2 }, series: { max: 0 } } as const;

/** Every chart family's declared shape. */
export const CHART_VISUALS: Readonly<Record<ChartFamily, ChartVisual>> = {
  part: {
    label: 'Part of a whole', icon: 'pie', description: 'Slices of a whole: one per category, sized by a measure.',
    shape: {
      channels: [channel('itemName', 'Slice', KEY, { role: 'group' }), channel('value', 'Size', NUM, { role: 'measure' })], rows: { min: 1, max: 100 }, whole: true, size: 'partition',
      rules: [{ rule: 'non-negative', channel: 'value' }],
      styles: [
        { name: 'pie', label: 'Pie' }, { name: 'doughnut', label: 'Doughnut' }, { name: 'rose', label: 'Rose' }, { name: 'half', label: 'Half doughnut' }, { name: 'funnel', label: 'Funnel' },
        { name: 'pyramid', label: 'Pyramid' }, { name: 'rose-area', label: 'Rose (by area)' }, { name: 'total', label: 'Doughnut with total' },
      ],
      priority: { band: 'encoded', terms: ['low-cardinality', 'enum-key', 'many-categories'] },
    },
  },
  category: {
    label: 'Bars', icon: 'chart', description: 'Measures per category, with an optional second key as series.',
    shape: {
      channels: [channel('x', 'Category', KEY, { role: 'group' }), channel('y', 'Values', NUM, { many: true, role: 'measure' }), channel('series', 'Series', CAT, { required: false, role: 'group' })],
      rows: { min: 1, max: CATEGORY_COMFORT }, whole: false, size: 'top-n',
      styles: [
        { name: 'bar', label: 'Bars' }, { name: 'stacked', label: 'Stacked' }, { name: 'percent', label: '100%', whole: true }, { name: 'horizontal', label: 'Horizontal' },
        { name: 'line', label: 'Line' }, { name: 'area', label: 'Area' },
        { name: 'radar', label: 'Radar', rules: [{ rule: 'distinct', channel: 'x', min: RADAR_AXES.min, max: RADAR_AXES.max }] },
        { name: 'polar', label: 'Polar bars' }, { name: 'pictorial', label: 'Pictorial' },
        { name: 'stacked-horizontal', label: 'Stacked horizontal' }, { name: 'labels', label: 'Bars with values' }, { name: 'smooth', label: 'Smooth line' },
        { name: 'lollipop', label: 'Lollipops', columns: ONE_MEASURE },
        { name: 'waterfall', label: 'Waterfall', columns: ONE_MEASURE },
        { name: 'pareto', label: 'Pareto', whole: true, columns: ONE_MEASURE, rules: [{ rule: 'non-negative', channel: 'y' }] },
        { name: 'radial', label: 'Radial bars', rules: [{ rule: 'distinct', channel: 'x', max: SERIES_COMFORT }] },
        { name: 'mixed', label: 'Bars and line', columns: MEASURES },
      ],
      priority: { band: 'encoded', terms: ['low-cardinality', 'enum-key', 'high-null'] },
    },
  },
  time: {
    label: 'Over time', icon: 'line', description: 'Measures along a date axis, zoomable; zooming can set the from/to args.',
    shape: {
      channels: [channel('x', 'Date', TIME, { role: 'group' }), channel('y', 'Values', NUM, { many: true, role: 'measure' }), channel('series', 'Series', CAT, { required: false, role: 'group' })],
      rows: { min: 2 }, whole: false, size: 'window', claims: [{ claim: 'range', channel: 'x' }],
      styles: [
        { name: 'line', label: 'Line' }, { name: 'smooth', label: 'Smooth' }, { name: 'area', label: 'Area' }, { name: 'stacked', label: 'Stacked area' },
        { name: 'step', label: 'Step' }, { name: 'bar', label: 'Bars' }, { name: 'river', label: 'Stream', needs: ['series'] },
        { name: 'stacked-bar', label: 'Stacked bars' }, { name: 'percent-area', label: '100% area', whole: true }, { name: 'points', label: 'Points' },
        { name: 'cumulative', label: 'Running total', whole: true }, { name: 'markers', label: 'Highs and lows' },
        { name: 'mixed', label: 'Bars and line', columns: MEASURES },
        { name: 'band', label: 'Range band', columns: { y: { min: 2, max: 2 }, series: { max: 0 } } },
      ],
      priority: { band: 'time-encoded', terms: ['temporal-key', 'high-null'] },
    },
  },
  distribution: {
    label: 'Distribution', icon: 'scatter', description: 'How numbers spread: points, bubbles, bins, boxes, curves or parallel axes.',
    shape: {
      channels: [
        channel('x', 'X', NUM), channel('y', 'Y', NUM, { required: false }), channel('size', 'Size', NUM, { required: false }),
        channel('group', 'Group', CAT, { required: false }), channel('dims', 'More axes', NUM, { required: false, many: true, min: 1 }),
      ],
      rows: { min: 2, max: 5000 }, whole: false,
      styles: [
        { name: 'scatter', label: 'Points', needs: ['y'] }, { name: 'bubble', label: 'Bubbles', needs: ['y', 'size'] }, { name: 'ripple', label: 'Rippling points', needs: ['y'] },
        { name: 'histogram', label: 'Histogram', whole: true }, { name: 'boxplot', label: 'Box plot', whole: true }, { name: 'parallel', label: 'Parallel axes', needs: ['y', 'dims'] },
        { name: 'trend', label: 'Points with trend line', needs: ['y'] }, { name: 'quadrants', label: 'Quadrants', needs: ['y'] },
        { name: 'density', label: 'Density curve', whole: true }, { name: 'ecdf', label: 'Cumulative share', whole: true },
        { name: 'strip', label: 'Strip plot', rules: [{ rule: 'distinct', channel: 'group', max: SERIES_COMFORT }] },
      ],
      priority: { band: 'structural', terms: ['high-null'] },
    },
  },
  crosstab: {
    label: 'Cross-tab', icon: 'heatmap', description: 'A measure for each pair of two keys: a heatmap, value cells, a punch card or bars.',
    shape: {
      channels: [channel('x', 'Columns', KEY, { role: 'group' }), channel('y', 'Rows', KEY, { role: 'group' }), channel('value', 'Value', NUM, { role: 'measure' })],
      rows: { min: 2 }, whole: false, size: 'top-n',
      rules: [{ rule: 'distinct-columns', channels: ['x', 'y'] }, { rule: 'distinct', channel: 'x', max: CATEGORY_COMFORT }, { rule: 'distinct', channel: 'y', max: CATEGORY_COMFORT }],
      styles: [
        { name: 'heatmap', label: 'Heatmap' }, { name: 'cells', label: 'Value cells' }, { name: 'multiples', label: 'Small charts' },
        { name: 'punch', label: 'Punch card', rules: [{ rule: 'non-negative', channel: 'value' }] },
        { name: 'grouped', label: 'Grouped bars', rules: [{ rule: 'distinct', channel: 'y', max: SERIES_COMFORT }] },
        { name: 'stacked', label: 'Stacked bars', rules: [{ rule: 'distinct', channel: 'y', max: SERIES_COMFORT }] },
      ],
      priority: { band: 'encoded', terms: ['low-cardinality'] },
    },
  },
  calendar: {
    label: 'Calendar', icon: 'calendar', description: 'Days on a calendar, shaded by a measure; the month shown can set the from/to args.',
    shape: {
      channels: [channel('time', 'Date', TIME, { role: 'group' }), channel('value', 'Intensity', NUM, { required: false, role: 'measure' }), channel('label', 'Label', CAT, { required: false })],
      rows: { min: 1 }, whole: false, claims: [{ claim: 'range', channel: 'time' }],
      styles: [{ name: 'month', label: 'Month' }, { name: 'year', label: 'Year' }, { name: 'dots', label: 'Dots', needs: ['value'], rules: [{ rule: 'non-negative', channel: 'value' }] }],
      priority: { band: 'structural', terms: ['temporal-key'] },
    },
  },
  timeline: {
    label: 'Timeline', icon: 'timeline',
    description: 'Bars from a start to an end date, one row each: a gantt chart. Optional channels draw a project plan: id and dependsOn (ids of the rows it waits for) draw arrows from a bar\'s end to its dependent\'s start, critical (yes/no) puts bars and arrows on the critical path in a strong colour, progress (0 to 1, or 0 to 100) fills the bar so far, due marks a due date (red when late), group heads the rows of each group (a parent, a phase); a row whose start and end are the same is a milestone. A today line is drawn when today is in view.',
    shape: {
      channels: [
        channel('start', 'Start', TIME), channel('end', 'End', TIME), channel('label', 'Label', CAT),
        channel('id', 'Id', ID, { required: false, ref: true, names: TIMELINE_NAMES.id }),
        channel('dependsOn', 'Depends on (ids)', LIST, { required: false, ref: true, names: TIMELINE_NAMES.dependsOn }),
        channel('critical', 'Critical', FLAG, { required: false, names: TIMELINE_NAMES.critical }),
        channel('progress', 'Progress', NUM, { required: false, names: TIMELINE_NAMES.progress }),
        channel('due', 'Due', TIME, { required: false, names: TIMELINE_NAMES.due }),
        channel('group', 'Group', KEY, { required: false, names: TIMELINE_NAMES.group }),
        channel('series', 'Lane', CAT, { required: false }),
      ],
      rows: { min: 1, max: 500 }, whole: false, size: 'window', rules: [{ rule: 'distinct-columns', channels: ['start', 'end'] }], claims: [{ claim: 'range', channel: 'start' }],
      styles: [{ name: 'gantt', label: 'Gantt' }, { name: 'timeline', label: 'Timeline' }, { name: 'durations', label: 'Durations' }],
      priority: { band: 'time-encoded', terms: [] },
    },
  },
  network: {
    label: 'Network', icon: 'graph',
    description: 'Links between things: each row is an edge from a source to a target. Optional channels: kind styles each edge by its kind (parent, blocks, related, duplicate, or any other), and the source node of each row takes name (the words shown for it), color (a category such as a state), size (a number such as an estimate) and flag (yes/no: a red ring, such as overdue). A row with an empty target adds its source as a node with no links.',
    shape: {
      channels: [
        channel('source', 'From', CAT), channel('target', 'To', CAT),
        // the named channels bind before the weight, so an estimate column sizes nodes rather than weighing edges
        channel('kind', 'Edge kind', CAT, { required: false, names: NETWORK_NAMES.kind }),
        channel('name', 'Node name', CAT, { required: false, names: NETWORK_NAMES.name }),
        channel('color', 'Node colour', KEY, { required: false, names: NETWORK_NAMES.color }),
        channel('size', 'Node size', NUM, { required: false, names: NETWORK_NAMES.size }),
        channel('flag', 'Node ring', FLAG, { required: false, names: NETWORK_NAMES.flag }),
        channel('value', 'Weight', NUM, { required: false, role: 'measure' }),
      ],
      rows: { min: 1, max: 2000 }, whole: true, rules: [{ rule: 'distinct-columns', channels: ['source', 'target'] }],
      styles: [
        { name: 'force', label: 'Graph' }, { name: 'circular', label: 'Circle' }, { name: 'sankey', label: 'Flow' }, { name: 'chord', label: 'Chord' },
        { name: 'vertical', label: 'Flow, top to bottom' },
        { name: 'adjacency', label: 'Matrix', rules: [{ rule: 'distinct', channel: 'source', max: 40 }, { rule: 'distinct', channel: 'target', max: 40 }] },
        { name: 'arc', label: 'Arcs', rules: [{ rule: 'distinct', channel: 'source', max: 60 }, { rule: 'distinct', channel: 'target', max: 60 }] },
      ],
      priority: { band: 'structural', terms: [] },
    },
  },
  hierarchy: {
    label: 'Hierarchy', icon: 'tree', description: 'A tree from a name and its parent column, sized by a measure.',
    shape: {
      channels: [channel('name', 'Name', CAT), channel('parent', 'Parent', CAT), channel('value', 'Size', NUM, { required: false, role: 'measure' })],
      rows: { min: 2, max: 5000 }, whole: true, rules: [{ rule: 'distinct-columns', channels: ['name', 'parent'] }, { rule: 'links', from: 'name', to: 'parent' }],
      styles: [
        { name: 'tree', label: 'Tree' }, { name: 'radial', label: 'Radial tree' }, { name: 'treemap', label: 'Treemap' }, { name: 'sunburst', label: 'Sunburst' },
        { name: 'vertical', label: 'Top-down tree' }, { name: 'flow', label: 'Flow' },
      ],
      priority: { band: 'structural', terms: [] },
    },
  },
  gauge: {
    label: 'Gauge', icon: 'gauge', description: 'One value against its known range.',
    shape: {
      channels: [channel('value', 'Value', NUM, { role: 'measure' }), channel('max', 'Maximum', NUM, { required: false })], rows: { min: 1, max: 1 }, whole: true,
      rules: [{ rule: 'bounded', channel: 'value' }],
      styles: [{ name: 'gauge', label: 'Gauge' }, { name: 'progress', label: 'Progress ring' }, { name: 'half', label: 'Half dial' }, { name: 'bands', label: 'Dial with bands' }, { name: 'bullet', label: 'Bullet bar' }],
      priority: { band: 'encoded', terms: [] },
    },
  },
  finance: {
    label: 'Candlestick', icon: 'candles', description: 'Open, high, low and close per period, with optional volume.',
    shape: {
      channels: [channel('x', 'Period', KEY, { role: 'group' }), channel('open', 'Open', NUM), channel('close', 'Close', NUM), channel('low', 'Low', NUM), channel('high', 'High', NUM), channel('volume', 'Volume', NUM, { required: false })],
      rows: { min: 2 }, whole: false, size: 'window', claims: [{ claim: 'range', channel: 'x' }],
      styles: [
        { name: 'candlestick', label: 'Candles' }, { name: 'volume', label: 'Candles and volume', needs: ['volume'] },
        { name: 'ohlc', label: 'OHLC bars' }, { name: 'close', label: 'Close line' }, { name: 'averages', label: 'Candles and averages' },
      ],
      priority: { band: 'time-encoded', terms: ['temporal-key'] },
    },
  },
  range: {
    label: 'Ranges', icon: 'range', description: 'Two values per category: where each starts and ends, or before and after.',
    shape: {
      channels: [channel('x', 'Category', KEY, { role: 'group' }), channel('from', 'From', NUM, { role: 'measure' }), channel('to', 'To', NUM, { role: 'measure' })],
      rows: { min: 1, max: CATEGORY_COMFORT }, whole: false, size: 'top-n', rules: [{ rule: 'distinct-columns', channels: ['from', 'to'] }],
      styles: [
        { name: 'dumbbell', label: 'Dumbbells' }, { name: 'bars', label: 'Floating bars' }, { name: 'arrows', label: 'Arrows' },
        { name: 'slope', label: 'Slope', rules: [{ rule: 'distinct', channel: 'x', max: SLOPE_MAX }] }, { name: 'change', label: 'Change' },
      ],
      priority: { band: 'structural', terms: ['low-cardinality', 'high-null'] },
    },
  },
  profile: {
    label: 'Profiles', icon: 'radar', description: 'Each row as a shape across three or more measures, on a radar.',
    shape: {
      channels: [channel('name', 'Name', CAT, { role: 'group' }), channel('values', 'Measures', NUM, { many: true, min: RADAR_AXES.min, role: 'measure' })],
      rows: { min: 1, max: SERIES_COMFORT }, whole: false,
      styles: [{ name: 'radar', label: 'Radar' }, { name: 'filled', label: 'Filled radar' }, { name: 'circle', label: 'Round radar' }],
      priority: { band: 'structural', terms: ['high-null'] },
    },
  },
  progress: {
    label: 'Progress', icon: 'progress', description: 'How far each row is towards its target or its known maximum.',
    shape: {
      channels: [channel('label', 'Label', KEY, { role: 'group' }), channel('value', 'Value', NUM, { role: 'measure' }), channel('max', 'Target', NUM, { required: false })],
      rows: { min: 1, max: 20 }, whole: false, rules: [{ rule: 'bounded', channel: 'value' }, { rule: 'non-negative', channel: 'value' }],
      styles: [
        { name: 'bars', label: 'Progress bars' }, { name: 'rings', label: 'Rings', rules: [{ rule: 'distinct', channel: 'label', max: RINGS_MAX }] },
        { name: 'bullet', label: 'Bullets', needs: ['max'] },
      ],
      priority: { band: 'structural', terms: ['low-cardinality'] },
    },
  },
};

/** Every chart family as a contribution to `HUB_VISUALS`, in registry order (the contract's `contributes`). */
export const CHART_CONTRIBUTIONS: readonly ContributionDecl[] = CHART_FAMILIES.map((name) => {
  const chart = CHART_VISUALS[name];
  return visual({ name, label: chart.label, description: chart.description, icon: chart.icon, shape: chart.shape });
});

/** Whether a visual's name is one of the chart families. */
export function isChartFamily(name: string): name is ChartFamily {
  return Object.hasOwn(CHART_VISUALS, name);
}
