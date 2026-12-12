import { BUILT_IN_ENTRIES, columnFacts, rankVisuals, VisualShape, type RankedEntry, type ResultColumn, type ResultTable } from '@fnloom/core';
import { VISUAL_DRILLABLE, VISUAL_IMAGE, type VisualImageExport, type VisualPalette } from '@fnloom/sdk';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import { z } from 'zod';
import { GALLERY } from '../../../../packages/web/src/components/tables/test/gallery.ts';
import { CHART_CONTRIBUTIONS, CHART_FAMILIES, CHART_VISUALS, isChartFamily, type ChartFamily } from '../../shared/charts.ts';
import { CHART_ALIASES, upgradeChartVisual } from '../../server/upgrade.ts';
import ChartVisual from './ChartVisual.vue';
import { CHART_ENTRIES } from './index.ts';
import { hasCycle } from './families/network.ts';
import { rings, sized, treeOf } from './families/hierarchy.ts';
import { packLanes } from './families/timeline.ts';
import { dayOf as calendarDay, periodOf } from './families/calendar.ts';
import { paretoOf, waterfallSteps } from './families/category.ts';
import { runningTotals, SHORT_TIME_LABELS, timeAxis, timeExtent, utcDay } from './families/time.ts';
import { SMOOTH } from './chart-data.ts';
import { density, ecdf, foldSlices, histogram, jitter, linearFit, movingAverage, OTHER_SLICE } from './maths.ts';
import VChart from 'vue-echarts';

// ECharts draws into a canvas or SVG a test DOM can't lay out; the stub keeps the option it is given and the events.
vi.mock('vue-echarts', async () => {
  const { defineComponent, h } = await import('vue');
  return {
    default: defineComponent({
      name: 'VChart',
      props: { option: { type: Object, required: true }, theme: { type: Object, default: undefined }, initOptions: { type: Object, default: undefined }, autoresize: Boolean },
      emits: ['click', 'datazoom'],
      setup(_props, { expose }) {
        expose({ getOption: () => ({ dataZoom: [{ startValue: Date.UTC(2026, 0, 2), endValue: Date.UTC(2026, 0, 4) }] }) });
        return () => h('div', { 'data-testid': 'echarts' });
      },
    }),
  };
});

afterEach(() => { vi.useRealTimers(); });

const PALETTE: VisualPalette = {
  series: ['#4b5fd0', '#d06a2c', '#1d8a62', '#c2408e', '#2283a8', '#9a8414', '#7a46b5', '#c8414a'],
  text: '#1d1f24', muted: '#5b5f69', grid: '#e2e3e7', surface: '#ffffff', up: '#25875a', down: '#c8414a', font: 'system-ui, sans-serif', dark: false,
};
const col = (name: string, kind: ResultColumn['kind']): ResultColumn => ({ name, kind, nullable: true });
const tableOf = (columns: ResultColumn[], rows: ResultTable['rows'], truncated = false): ResultTable => ({ columns, rows, offset: 0, truncated, sort: [] });

/** The registry as the hub lists it with widgets connected: the table and value cards, then every chart family. */
const ENTRIES: readonly RankedEntry[] = [...BUILT_IN_ENTRIES, ...CHART_FAMILIES.map((name) => ({ name, shape: VisualShape.parse(CHART_VISUALS[name].shape) }))];

/** The ECharts series each style draws, in order (a dash for none: the style draws no ECharts series of its own). */
const SERIES: Readonly<Record<ChartFamily, Readonly<Record<string, readonly string[]>>>> = {
  part: { pie: ['pie'], doughnut: ['pie'], rose: ['pie'], half: ['pie'], funnel: ['funnel'], pyramid: ['funnel'], 'rose-area': ['pie'], total: ['pie'] },
  category: {
    bar: ['bar', 'bar'], stacked: ['bar', 'bar'], percent: ['bar', 'bar'], horizontal: ['bar', 'bar'], line: ['line', 'line'], area: ['line', 'line'], radar: ['radar'], polar: ['bar', 'bar'],
    pictorial: ['pictorialBar', 'pictorialBar'], 'stacked-horizontal': ['bar', 'bar'], labels: ['bar', 'bar'], smooth: ['line', 'line'], lollipop: ['bar', 'scatter'],
    waterfall: ['bar', 'bar', 'bar'], pareto: ['bar', 'line'], radial: ['bar', 'bar'], mixed: ['bar', 'line'],
  },
  time: {
    line: ['line', 'line'], smooth: ['line', 'line'], area: ['line', 'line'], stacked: ['line', 'line'], step: ['line', 'line'], bar: ['bar', 'bar'], river: ['themeRiver'],
    'stacked-bar': ['bar', 'bar'], 'percent-area': ['line', 'line'], points: ['scatter', 'scatter'], cumulative: ['line', 'line'], markers: ['line', 'line'], mixed: ['bar', 'line'], band: ['line', 'line', 'line'],
  },
  distribution: {
    scatter: ['scatter', 'scatter'], bubble: ['scatter', 'scatter'], ripple: ['effectScatter', 'effectScatter'], histogram: ['bar'], boxplot: ['boxplot', 'scatter'], parallel: ['parallel', 'parallel'],
    trend: ['scatter', 'scatter', 'line'], quadrants: ['scatter', 'scatter'], density: ['line', 'line'], ecdf: ['line', 'line'], strip: ['scatter', 'scatter'],
  },
  crosstab: { heatmap: ['heatmap'], cells: ['heatmap'], multiples: ['bar', 'bar'], punch: ['scatter'], grouped: ['bar', 'bar'], stacked: ['bar', 'bar'] },
  calendar: { month: ['heatmap', 'custom'], year: ['heatmap'], dots: ['scatter', 'custom'] },
  timeline: { gantt: ['custom', 'custom', 'custom', 'custom'], timeline: ['custom'], durations: ['bar'] },
  network: { force: ['graph'], circular: ['graph'], sankey: ['sankey'], chord: ['chord'], vertical: ['sankey'], adjacency: ['heatmap'], arc: ['graph'] },
  hierarchy: { tree: ['tree'], radial: ['tree'], treemap: ['treemap'], sunburst: ['sunburst'], vertical: ['tree'], flow: ['sankey'] },
  gauge: { gauge: ['gauge'], progress: ['gauge'], half: ['gauge'], bands: ['gauge'], bullet: ['bar', 'bar'] },
  finance: { candlestick: ['candlestick'], volume: ['candlestick', 'bar'], ohlc: ['custom'], close: ['line'], averages: ['candlestick', 'line', 'line'] },
  range: { dumbbell: ['lines', 'scatter', 'scatter'], bars: ['custom'], arrows: ['lines', 'scatter'], slope: ['line', 'line', 'line', 'line'], change: ['bar'] },
  profile: { radar: ['radar'], filled: ['radar'], circle: ['radar'] },
  progress: { bars: ['bar', 'bar'], rings: ['gauge', 'gauge', 'gauge', 'gauge'], bullet: ['bar', 'bar'] },
};

/**
 * Every family and style that existed before the charts moved into widgets (2026-11-29): saved widgets name these, so
 * each must still exist (or have an entry in `CHART_ALIASES`).
 */
const SAVED_NAMES: Readonly<Record<string, readonly string[]>> = {
  part: ['pie', 'doughnut', 'rose', 'half', 'funnel'],
  category: ['bar', 'stacked', 'percent', 'horizontal', 'line', 'area', 'radar', 'polar', 'pictorial'],
  time: ['line', 'smooth', 'area', 'stacked', 'step', 'bar', 'river'],
  distribution: ['scatter', 'bubble', 'pulse', 'histogram', 'boxplot', 'parallel'],
  crosstab: ['heatmap', 'cells', 'multiples'],
  calendar: ['month', 'year'],
  timeline: ['gantt', 'timeline'],
  network: ['force', 'circular', 'sankey', 'chord'],
  hierarchy: ['tree', 'radial', 'treemap', 'sunburst'],
  gauge: ['gauge', 'progress'],
  finance: ['candlestick', 'volume'],
};

const Drawn = z.object({ series: z.array(z.object({ type: z.string() })) });

function rankOf(family: string, table: ResultTable): ReturnType<typeof rankVisuals>[number] | undefined {
  return rankVisuals(ENTRIES, columnFacts(table), table).find((rank) => rank.visual === family);
}

/** The first gallery sample of a family that offers a style. */
function sampleFor(family: ChartFamily, style: string): ResultTable {
  const found = GALLERY.find((sample) => sample.family === family && rankOf(family, sample.table)?.styles.includes(style) === true);
  if (found === undefined) { throw new Error(`no gallery sample offers ${family} ${style}`); }
  return found.table;
}

function draw(family: ChartFamily, style: string, table = sampleFor(family, style), provide: Record<symbol, unknown> = {}): ReturnType<typeof mount<typeof ChartVisual>> {
  const rank = rankOf(family, table);
  if (rank === undefined) { throw new Error(`${family} does not rank.`); }
  return mount(ChartVisual, { props: { family, chartStyle: style, table, title: family, facts: columnFacts(table), bind: rank.bind, palette: PALETTE }, global: { provide } });
}

function seriesTypes(wrapper: ReturnType<typeof draw>): string[] {
  return Drawn.parse(wrapper.getComponent(VChart).props('option')).series.map((s) => s.type);
}

describe('the chart families (widgets owns every chart)', () => {
  it('contributes every family to hub/visuals with its shape, in registry order, and registers a component for each', () => {
    expect(CHART_CONTRIBUTIONS.map((c) => [c.registry, c.name])).toEqual(CHART_FAMILIES.map((name) => ['hub/visuals', name]));
    expect(CHART_CONTRIBUTIONS.every((c) => c.shape !== undefined && c.icon !== undefined)).toBe(true);
    expect(Object.keys(CHART_ENTRIES)).toEqual([...CHART_FAMILIES]);
    expect(CHART_FAMILIES.reduce((n, family) => n + (CHART_VISUALS[family].shape.styles?.length ?? 0), 0)).toBe(96);
  });

  it('keeps every family and style name a saved widget may store', () => {
    for (const [family, styles] of Object.entries(SAVED_NAMES)) {
      const upgraded = styles.map((style) => upgradeChartVisual({ visual: family, style, bind: {} }));
      for (const visual of upgraded) {
        const styles = isChartFamily(visual.visual) ? CHART_VISUALS[visual.visual].shape.styles ?? [] : [];
        expect([visual.visual, visual.style, styles.some((s) => s.name === visual.style)]).toEqual([visual.visual, visual.style, true]);
      }
    }
    expect(upgradeChartVisual({ visual: 'old', style: 'a', bind: {} }, { old: { visual: 'part', styles: { a: 'pie' } } })).toEqual({ visual: 'part', style: 'pie', bind: {} });
    expect(CHART_ALIASES).toEqual({ distribution: { styles: { pulse: 'ripple' } } });
    expect(upgradeChartVisual({ visual: 'distribution', style: 'pulse', bind: {} })).toEqual({ visual: 'distribution', style: 'ripple', bind: {} });
  });

  for (const family of CHART_FAMILIES) {
    it(`${family}: the gallery offers every style, and each draws its ECharts series`, () => {
      const offered = new Set(GALLERY.filter((sample) => sample.family === family).flatMap((sample) => rankOf(family, sample.table)?.styles ?? []));
      expect([...offered].sort()).toEqual((CHART_VISUALS[family].shape.styles ?? []).map((s) => s.name).sort());
      expect(Object.keys(SERIES[family]).sort()).toEqual([...offered].sort());
      for (const [style, types] of Object.entries(SERIES[family])) {
        expect([style, seriesTypes(draw(family, style))]).toEqual([style, types]);
      }
    });
  }
});

describe('ranking with every chart', () => {
  it('ranks by coverage, then priority, and hides what cannot draw', () => {
    const byStage = tableOf([col('stage', 'text'), col('count', 'integer')], [['todo', 3], ['doing', 2], ['done', 5]]);
    const ranked = rankVisuals(ENTRIES, columnFacts(byStage), byStage).map((rank) => rank.visual);
    expect(ranked.slice(0, 2)).toEqual(['part', 'category']);
    expect(ranked).toContain('table');
    // one measure: no range, no profile, no gauge (three rows), no progress (no known range)
    expect(ranked).not.toEqual(expect.arrayContaining(['gauge']));
    for (const never of ['gauge', 'range', 'profile', 'progress', 'finance', 'network']) { expect(ranked).not.toContain(never); }
  });

  it('never binds opaque columns, and prefers a date key as a time series', () => {
    const daily = tableOf([col('id', 'uuid'), col('day', 'date'), col('total', 'number')], [
      ['0b6f3c1e-9a52-4c1e-8f2a-1d2e3f4a5b6c', '2026-11-01', 4], ['1b6f3c1e-9a52-4c1e-8f2a-1d2e3f4a5b6c', '2026-11-02', 6],
    ]);
    const [best] = rankVisuals(ENTRIES, columnFacts(daily), daily);
    expect(best?.visual).toBe('time');
    expect(Object.values(best?.bind ?? {}).flat()).not.toContain('id');
  });

  it('never binds a column with a value per row (free text) as a series', () => {
    const notes = tableOf([col('title', 'text'), col('body', 'text'), col('words', 'integer')], [['Plan the trip', 'Book the cabin.', 6], ['Groceries', 'Milk, eggs.', 3], ['Old idea', 'A garden.', 5]]);
    expect(rankOf('category', notes)?.bind).toEqual({ x: ['title'], y: ['words'] });
  });

  it('withholds whole-only styles and visuals from a page', () => {
    const page = tableOf([col('k', 'text'), col('v', 'integer')], [['a', 1], ['b', 2]], true);
    const ranks = rankVisuals(ENTRIES, columnFacts(page), page);
    expect(ranks.map((rank) => rank.visual)).not.toContain('part');
    expect(ranks.find((rank) => rank.visual === 'category')?.styles).not.toEqual(expect.arrayContaining(['percent']));
    expect(ranks.find((rank) => rank.visual === 'category')?.styles).not.toContain('pareto');
  });

  it('offers a style only when its own constraints hold (measures, series, categories)', () => {
    const two = tableOf([col('k', 'text'), col('a', 'integer'), col('b', 'integer')], [['x', 1, 2], ['y', 3, 1], ['z', 2, 2]]);
    const styles = rankOf('category', two)?.styles ?? [];
    expect(styles).toContain('mixed');
    expect(styles).not.toContain('waterfall');
    expect(styles).not.toContain('lollipop');
    const one = tableOf([col('k', 'text'), col('a', 'integer')], [['x', 1], ['y', -3]]);
    const oneStyles = rankOf('category', one)?.styles ?? [];
    expect(oneStyles).toEqual(expect.arrayContaining(['waterfall', 'lollipop']));
    // a fall: no pareto; two categories: no radar
    expect(oneStyles).not.toContain('pareto');
    expect(oneStyles).not.toContain('radar');
    expect(oneStyles).not.toContain('mixed');
  });

  it('ranks the new families below the classic chart for the same columns, and only where they draw', () => {
    const before = GALLERY.find((sample) => sample.id === 'range')?.table ?? tableOf([], []);
    const ranked = rankVisuals(ENTRIES, columnFacts(before), before).map((rank) => rank.visual);
    expect(ranked.indexOf('category')).toBeLessThan(ranked.indexOf('range'));
    const players = GALLERY.find((sample) => sample.id === 'profile')?.table ?? tableOf([], []);
    expect(rankVisuals(ENTRIES, columnFacts(players), players).map((rank) => rank.visual)).toContain('profile');
    // a profile needs three measures
    expect(rankOf('profile', before)).toBeUndefined();
    // progress needs a target or a declared range
    expect(rankOf('progress', tableOf([col('k', 'text'), col('v', 'integer')], [['a', 1]]))).toBeUndefined();
    const bounded = { ...col('v', 'number'), type: { name: 'num', options: { min: 0, max: 100 } } } satisfies ResultColumn;
    const facts = columnFacts(tableOf([col('k', 'text'), bounded], [['a', 40]]), (column) => (column.name === 'v' ? { bound: { min: 0, max: 100 } } : {}));
    expect(rankVisuals(ENTRIES, facts).map((rank) => rank.visual)).toContain('progress');
  });

  it('without widgets, a result is a table or value cards', () => {
    const byStage = tableOf([col('stage', 'text'), col('count', 'integer')], [['todo', 3]]);
    expect(rankVisuals(BUILT_IN_ENTRIES, columnFacts(byStage), byStage).map((rank) => rank.visual)).toEqual(['value', 'table']);
  });
});

describe('drawing', () => {
  it('draws a family\'s registry component in the style picked (a style is never read as CSS)', () => {
    const table = sampleFor('gauge', 'bands');
    const rank = rankOf('gauge', table);
    const component = CHART_ENTRIES.gauge.component;
    const wrapper = mount(component, { props: { table, facts: columnFacts(table), bind: rank?.bind ?? {}, style: 'bands', palette: PALETTE, title: 'Done', system: { online: true, send: {}, run: {} } } });
    expect(wrapper.get('[data-testid=chart-visual]').attributes()).toMatchObject({ 'data-family': 'gauge', 'data-style': 'bands' });
  });

  it('drills into the row a mark stands for, and not for a mark that stands for many', async () => {
    const bars = draw('category', 'bar');
    bars.getComponent(VChart).vm.$emit('click', { seriesIndex: 0, dataIndex: 2 });
    expect(bars.emitted('drill')).toEqual([[2]]);
    const flow = draw('network', 'force');
    flow.getComponent(VChart).vm.$emit('click', { dataType: 'node', dataIndex: 0 });
    flow.getComponent(VChart).vm.$emit('click', { dataType: 'edge', dataIndex: 1 });
    expect(flow.emitted('drill')).toEqual([[1]]);
    await flushPromises();
  });

  it('marks don’t point when a click opens nothing (no drill, no row menu)', () => {
    const still = draw('category', 'bar', undefined, { [VISUAL_DRILLABLE]: ref(false) });
    const Cursors = z.object({ series: z.array(z.object({ cursor: z.string().optional() })) });
    expect(Cursors.parse(still.getComponent(VChart).props('option')).series.every((s) => s.cursor === 'default')).toBe(true);
  });

  it('offers its image export to the result view while drawn, and takes it back when gone', () => {
    const set = vi.fn<(exporter: VisualImageExport | undefined) => void>();
    const chart = draw('part', 'pie', undefined, { [VISUAL_IMAGE]: { set } });
    expect(typeof set.mock.calls.at(-1)?.[0]).toBe('function');
    chart.unmount();
    expect(set.mock.calls.at(-1)?.[0]).toBeUndefined();
  });

  it('sets the range from a zoomed time axis, debounced, as days', () => {
    vi.useFakeTimers();
    const chart = draw('time', 'line');
    chart.getComponent(VChart).vm.$emit('datazoom', {});
    chart.getComponent(VChart).vm.$emit('datazoom', {});
    vi.runAllTimers();
    expect(chart.emitted('range')).toEqual([[{ from: '2026-01-02', to: '2026-01-04' }]]);
  });

  it('pages a calendar by month from the latest, setting the range to the month shown', async () => {
    const chart = draw('calendar', 'month');
    expect(chart.get('[data-testid=chart-period]').text()).toContain('2026');
    await chart.get('[data-testid=chart-period-earlier]').trigger('click');
    expect(chart.emitted('range')).toEqual([[{ from: '2026-01-01', to: '2026-01-31' }]]);
    expect(periodOf('2026-03-15', true, 1)).toMatchObject({ range: '2025', from: '2025-01-01', to: '2025-12-31' });
  });

  it('puts instants on the viewer\'s calendar days, dates as written', () => {
    // 04:30 UTC on 8 November is the evening of the 7th in Los Angeles, the 8th in Tokyo
    expect(calendarDay('2026-11-08T04:30:00Z', 'America/Los_Angeles')).toBe('2026-11-07');
    expect(calendarDay(Date.parse('2026-11-08T04:30:00Z'), 'Asia/Tokyo')).toBe('2026-11-08');
    expect(calendarDay('2026-11-08T04:30:00Z', 'UTC')).toBe('2026-11-08');
    // the night London falls back (25 October 2026): 23:30 UTC is 23:30 GMT, the 25th; an hour earlier was BST, still the 25th
    expect(calendarDay('2026-10-25T23:30:00Z', 'Europe/London')).toBe('2026-10-25');
    expect(calendarDay('2026-10-24T23:30:00Z', 'Europe/London')).toBe('2026-10-25');
    // a date is its own day in any zone
    expect(calendarDay('2026-11-08', 'America/Los_Angeles')).toBe('2026-11-08');
    expect(calendarDay('not a date', 'UTC')).toBeUndefined();
  });

  it('says why a flow can’t draw links that loop, and picks canvas for many marks', () => {
    const loop = tableOf([col('from', 'text'), col('to', 'text')], [['a', 'b'], ['b', 'a']]);
    expect(draw('network', 'sankey', loop).get('[data-testid=chart-problem]').text()).toContain('loop');
    expect(hasCycle([{ source: 'a', target: 'b' }])).toBe(false);
    const many = tableOf([col('x', 'number'), col('y', 'number')], Array.from({ length: 2500 }, (_, i) => [i, i % 7]));
    expect(draw('distribution', 'scatter', many).get('[data-testid=chart-visual]').attributes('data-renderer')).toBe('canvas');
  });

  it('names series, axes and tooltip dimensions by the humanized column names, an own label as it is; values stay', () => {
    const Labelled = z.object({
      dataset: z.unknown(), series: z.array(z.object({ name: z.string().optional() })),
      xAxis: z.object({ name: z.string().optional() }).optional(), yAxis: z.object({ name: z.string().optional() }).optional(),
    });
    const optionOf = (wrapper: ReturnType<typeof draw>) => Labelled.parse(wrapper.getComponent(VChart).props('option'));
    const sales = tableOf([col('store_id', 'text'), { ...col('total_sales', 'integer'), label: 'sales (all)' }, col('refundCount', 'integer')], [['oslo_1', 12, 1], ['lima_2', 3, 0]]);
    expect(optionOf(draw('category', 'bar', sales)).series.map((series) => series.name)).toEqual(['sales (all)', 'Refund count']);
    const pie = optionOf(draw('part', 'pie', tableOf([col('store_id', 'text'), col('order_count', 'integer')], [['oslo_1', 12], ['lima_2', 3]])));
    expect(pie.dataset).toMatchObject({ dimensions: [{ name: 'store_id', displayName: 'Store ID' }, { name: 'order_count', displayName: 'Order count' }], source: [['oslo_1', 12], ['lima_2', 3]] });
    expect(pie.series[0]?.name).toBe('Order count');
    const scatter = optionOf(draw('distribution', 'scatter', tableOf([col('unit_price', 'number'), col('qty_sold', 'number')], [[1, 2], [2, 3], [3, 1], [4, 5]])));
    expect([scatter.xAxis?.name, scatter.yAxis?.name]).toEqual(['Unit price', 'Qty sold']);
  });
});

describe('browser maths', () => {
  it('bins numbers on round edges, folds small slices into Other, and builds a tree from parents', () => {
    const bins = histogram([1, 2, 2, 3, 9]);
    expect(bins.reduce((n, b) => n + b.count, 0)).toBe(5);
    expect(bins[0]?.from).toBe(0);
    expect(histogram([4, 4])).toEqual([{ from: 4, to: 4, count: 2 }]);
    const slices = Array.from({ length: 25 }, (_, i) => ({ name: `s${String(i)}`, value: i + 1, row: i }));
    const folded = foldSlices(slices);
    expect(folded).toHaveLength(20);
    expect(folded.at(-1)).toEqual({ name: OTHER_SLICE, value: 21, row: undefined });
    const roots = treeOf([{ name: 'a', parent: null, value: null }, { name: 'b', parent: 'a', value: 2 }, { name: 'c', parent: 'c', value: 1 }]);
    expect(roots.map((r) => [r.name, r.children.length])).toEqual([['a', 1], ['c', 0]]);
  });

  it('sizes a sunburst so branches hold their children and rings start below one root', () => {
    const tree = sized(treeOf([{ name: 'All', parent: null, value: 0 }, { name: 'Docs', parent: 'All', value: 3 }, { name: 'Code', parent: 'All', value: 5 }, { name: 'Tests', parent: 'Code', value: 2 }, { name: 'Lib', parent: 'Code', value: 4 }]));
    expect(tree[0]?.value).toBe(9);
    expect(rings(tree).map((node) => [node.name, node.value])).toEqual([['Docs', 3], ['Code', 6]]);
    expect(rings([{ name: 'a', row: 0, children: [] }, { name: 'b', row: 1, children: [] }]).map((node) => node.name)).toEqual(['a', 'b']);
  });

  it('packs timeline items into as few lanes as fit without overlap', () => {
    expect(packLanes([{ start: 0, end: 5 }, { start: 4, end: 9 }, { start: 6, end: 8 }, { start: null, end: 3 }])).toEqual([0, 1, 0, 0]);
  });

  it('steps a waterfall from the running total, orders a pareto and keeps running totals', () => {
    expect(waterfallSteps([10, -4, 6])).toEqual({ base: [0, 6, 6], rise: [10, null, 6], fall: [null, 4, null], total: 12 });
    expect(paretoOf([2, 5, 3])).toEqual({ order: [1, 2, 0], share: [50, 80, 100] });
    expect(runningTotals([['a', 1, null], ['b', 2, 3]])).toEqual([['a', 1, 0], ['b', 3, 3]]);
  });

  it('fits a line, shapes a density, shares a cumulative curve, averages a window and nudges points the same way', () => {
    expect(linearFit([{ x: 0, y: 1 }, { x: 2, y: 5 }])).toMatchObject({ slope: 2, intercept: 1, points: [{ x: 0, y: 1 }, { x: 2, y: 5 }] });
    expect(linearFit([{ x: 1, y: 1 }, { x: 1, y: 2 }])).toBeUndefined();
    const curve = density([1, 2, 2, 3]);
    expect(curve).toHaveLength(60);
    const area = curve.reduce((sum, p, i) => sum + p.y * (i === 0 ? 0 : p.x - (curve[i - 1]?.x ?? p.x)), 0);
    expect(area).toBeGreaterThan(0.9);
    expect(ecdf([3, 1, 1, 2])).toEqual([{ x: 1, y: 0.5 }, { x: 2, y: 0.75 }, { x: 3, y: 1 }]);
    expect(movingAverage([1, 2, 3, null, 5], 2)).toEqual([null, 1.5, 2.5, null, null]);
    expect(jitter(3)).toBe(jitter(3));
    expect(Math.abs(jitter(7))).toBeLessThanOrEqual(0.5);
  });

  it('ends a time axis at the first and last days (bars half a step past), on UTC days, with every day labelled as a date', () => {
    const jan1 = Date.UTC(2026, 0, 1); const jan3 = Date.UTC(2026, 0, 3);
    expect(utcDay('2026-01-01', true)).toBe(jan1);
    expect(utcDay('2026-01-01', false)).toBe('2026-01-01');
    const extent = timeExtent(['2026-01-03', '2026-01-01', '2026-01-02', null]);
    expect(extent).toEqual({ min: jan1, max: jan3, step: 86_400_000 });
    expect(timeAxis(true, extent)).toMatchObject({ min: jan1, max: jan3, axisLabel: { formatter: SHORT_TIME_LABELS } });
    expect(timeAxis(true, extent, true)).toMatchObject({ min: jan1 - 43_200_000, max: jan3 + 43_200_000 });
    const Axis = z.object({ xAxis: z.object({ min: z.number(), max: z.number() }), dataset: z.object({ source: z.array(z.array(z.unknown())) }) });
    const bars = Axis.parse(draw('time', 'bar').getComponent(VChart).props('option'));
    expect(bars.xAxis.min).toBeLessThan(jan1);
    expect(bars.dataset.source[0]?.[0]).toBe(jan1);
  });

  it('smooths every smoothed line without swinging past its points', () => {
    const Lines = z.object({ series: z.array(z.object({ type: z.string(), smooth: z.unknown().optional(), smoothMonotone: z.string().optional() })) });
    for (const [family, style] of [['category', 'smooth'], ['category', 'mixed'], ['time', 'smooth'], ['time', 'mixed'], ['finance', 'averages']] as const) {
      const smoothed = Lines.parse(draw(family, style).getComponent(VChart).props('option')).series.filter((series) => series.smooth !== undefined && series.smooth !== false);
      expect(smoothed.length, `${family} ${style}`).toBeGreaterThan(0);
      expect(smoothed.every((series) => series.smoothMonotone === SMOOTH.smoothMonotone), `${family} ${style}`).toBe(true);
    }
  });

  it('draws a month as a wall calendar: a row per week, every day numbered, shaded by the measure', () => {
    const Month = z.object({ calendar: z.object({ orient: z.string() }), visualMap: z.object({ dimension: z.number() }), series: z.array(z.object({ type: z.string(), data: z.array(z.unknown()) })) });
    const month = Month.parse(draw('calendar', 'month').getComponent(VChart).props('option'));
    expect(month.calendar.orient).toBe('vertical');
    expect(month.visualMap.dimension).toBe(1);
    expect(month.series[1]?.data).toHaveLength(28);
  });
});
