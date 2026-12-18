/**
 * A chart's look applied to the ECharts option its family builds (the browser's `ChartVisual` and the server's SVG
 * draw the same way): colours, the legend's place and the plot's room, the value axis's title, range and number
 * format, value labels on bars, lines and pies, and no change at all without options. Also the registry component
 * handing a visual's options to the chart, and a picture drawn with them.
 */
import { columnFacts, mintId, QualifiedName, RunId, type ResultColumn, type ResultTable, type VisualBinding } from '@fnloom/core';
import type { VisualPalette } from '@fnloom/sdk';
import { mount } from '@vue/test-utils';
import { describe, expect, it, vi } from 'vitest';
import VChart from 'vue-echarts';
import { z } from 'zod';
import type { ChartFamily } from '../../shared/charts.ts';
import type { ChartOptions } from '../../shared/chart-options.ts';
import { widgetSvg } from '../../server/svg.ts';
import { applyChartOptions, drawChart, markValue } from './chart-options.ts';
import type { ChartOption } from './echarts-setup.ts';
import ChartVisual from './ChartVisual.vue';
import { CHART_BUILDERS } from './families/index.ts';
import { CHART_ENTRIES } from './index.ts';

// ECharts draws into a canvas or SVG a test DOM can't lay out; the stub keeps the option it is given.
vi.mock('vue-echarts', async () => {
  const { defineComponent, h: draw } = await import('vue');
  return {
    default: defineComponent({
      name: 'VChart',
      props: { option: { type: Object, required: true }, theme: { type: Object, default: undefined }, initOptions: { type: Object, default: undefined }, autoresize: Boolean },
      setup() { return () => draw('div', { 'data-testid': 'echarts' }); },
    }),
  };
});

const PALETTE: VisualPalette = {
  series: ['#4b5fd0', '#d06a2c', '#1d8a62', '#c2408e'],
  text: '#1d1f24', muted: '#5b5f69', grid: '#e2e3e7', surface: '#ffffff', up: '#25875a', down: '#c8414a', font: 'system-ui, sans-serif', dark: false,
};
const col = (name: string, kind: ResultColumn['kind']): ResultColumn => ({ name, kind, nullable: false });
const TABLE: ResultTable = {
  columns: [col('month', 'text'), col('plan', 'number'), col('actual', 'number')],
  rows: [['Jan', 1200, 1350], ['Feb', 2400, 2100], ['Mar', 1800, 1900]], offset: 0, truncated: false, sort: [],
};
const BARS: VisualBinding = { x: ['month'], y: ['plan', 'actual'] };
const SLICES: VisualBinding = { itemName: ['month'], value: ['plan'] };

/** The parts of an option these tests read. */
const Axis = z.object({ type: z.string().optional(), name: z.string().optional(), min: z.number().optional(), max: z.number().optional(), axisLabel: z.object({ formatter: z.unknown().optional() }).loose().optional() }).loose();
const Option = z.object({
  color: z.array(z.string()).optional(),
  legend: z.object({ show: z.boolean().optional(), top: z.unknown().optional(), bottom: z.unknown().optional(), right: z.unknown().optional(), orient: z.string().optional() }).loose().optional(),
  grid: z.object({ top: z.number().optional(), bottom: z.number().optional(), right: z.number().optional(), left: z.number().optional() }).loose().optional(),
  xAxis: z.union([Axis, z.array(Axis)]).optional(),
  yAxis: z.union([Axis, z.array(Axis)]).optional(),
  tooltip: z.object({ valueFormatter: z.unknown().optional() }).loose().optional(),
  series: z.array(z.object({ type: z.string(), center: z.unknown().optional(), label: z.object({ show: z.boolean().optional(), position: z.string().optional(), formatter: z.unknown().optional() }).loose().optional(), itemStyle: z.object({ color: z.unknown().optional() }).loose().optional() }).loose()),
}).loose();

function built(family: ChartFamily, style: string, bind: VisualBinding, options?: ChartOptions, phone = false): z.infer<typeof Option> {
  const drawn = drawChart(family, { table: TABLE, facts: columnFacts(TABLE), bind, style, palette: PALETTE, phone, shift: 0 }, options);
  if ('problem' in drawn) { throw new Error(drawn.problem); }
  return Option.parse(drawn.option);
}

const firstAxis = (axis: z.infer<typeof Option>['yAxis']): z.infer<typeof Axis> | undefined => (Array.isArray(axis) ? axis[0] : axis);
const Formatter = z.custom<(value: unknown) => unknown>((value) => typeof value === 'function');
const formatted = (formatter: unknown, value: unknown): string => { const parsed = Formatter.safeParse(formatter); return parsed.success ? String(parsed.data(value)) : 'no formatter'; };

describe('chart options over a family\'s option', () => {
  it('draws exactly as before without options', () => {
    const cases: Array<[ChartFamily, string, VisualBinding]> = [['category', 'bar', BARS], ['category', 'waterfall', { x: ['month'], y: ['plan'] }], ['part', 'pie', SLICES]];
    for (const [family, style, bind] of cases) {
      const input = { table: TABLE, facts: columnFacts(TABLE), bind, style, palette: PALETTE, phone: false, shift: 0 };
      const plain = CHART_BUILDERS[family](input);
      const drawn = drawChart(family, input, undefined);
      expect('option' in drawn && 'option' in plain ? drawn.option : undefined).toEqual('option' in plain ? plain.option : 'none');
      expect(JSON.stringify(drawChart(family, input, {}))).toBe(JSON.stringify(plain));
    }
  });

  it('colours the series in the chosen colours (a waterfall\'s rises and falls too)', () => {
    expect(built('category', 'bar', BARS, { colors: ['#111111', '#222222'] }).color).toEqual(['#111111', '#222222']);
    const steps = built('category', 'waterfall', { x: ['month'], y: ['plan'] }, { colors: ['#00aa00', '#aa0000'] });
    expect(steps.series.map((series) => series.itemStyle?.color)).toEqual(['transparent', '#00aa00', '#aa0000']);
  });

  it('moves or hides the legend, and the plot\'s room with it', () => {
    const plain = built('category', 'bar', BARS);
    expect(plain.legend).toMatchObject({ show: true, bottom: 0 });
    const top = built('category', 'bar', BARS, { legend: 'top' });
    expect(top.legend).toMatchObject({ show: true, top: 0 });
    expect(top.legend).not.toHaveProperty('bottom');
    expect(top.grid?.top).toBe((plain.grid?.top ?? 0) + 28);
    expect(top.grid?.bottom).toBe((plain.grid?.bottom ?? 0) - 28);
    const right = built('category', 'bar', BARS, { legend: 'right' });
    expect(right.legend).toMatchObject({ show: true, right: 0, orient: 'vertical', top: 'middle' });
    expect(right.grid?.right).toBe((plain.grid?.right ?? 0) + 140);
    // a phone has no room beside the plot: the legend goes under it
    const phone = built('category', 'bar', BARS, { legend: 'right' }, true);
    expect(phone.legend).toMatchObject({ show: true, bottom: 0 });
    expect(phone.grid?.right).toBe(plain.grid?.right);
    expect(built('category', 'bar', BARS, { legend: 'none' }).legend).toMatchObject({ show: false });
    // one series has no legend by default: asking for one shows it
    expect(built('category', 'bar', { x: ['month'], y: ['plan'] }, { legend: 'bottom' }).legend).toMatchObject({ show: true, bottom: 0 });
    expect(built('part', 'pie', SLICES, { legend: 'right' }).series[0]?.center).toEqual(['42%', '46%']);
  });

  it('titles, bounds and formats the value axis, sideways too', () => {
    const tall = built('category', 'bar', BARS, { axis: { title: 'Spend', format: '$#,##0', min: 0, max: 3000 } });
    const value = firstAxis(tall.yAxis);
    expect(value).toMatchObject({ type: 'value', name: 'Spend', min: 0, max: 3000 });
    expect(formatted(value?.axisLabel?.formatter, 2500)).toBe('$2,500');
    expect(formatted(tall.tooltip?.valueFormatter, 1200)).toBe('$1,200');
    expect(firstAxis(tall.xAxis)).not.toHaveProperty('name');
    const wide = built('category', 'horizontal', BARS, { axis: { title: 'Spend', format: '0.0%' } });
    expect(firstAxis(wide.xAxis)).toMatchObject({ type: 'value', name: 'Spend' });
    expect(formatted(firstAxis(wide.xAxis)?.axisLabel?.formatter, 0.25)).toBe('25.0%');
    // bars with a line: the first value axis
    const mixed = built('category', 'mixed', BARS, { axis: { max: 5000 } });
    expect(Array.isArray(mixed.yAxis) ? mixed.yAxis.map((axis) => axis.max) : []).toEqual([5000, undefined]);
  });

  it('writes values on bars, lines and pies, or none, in the axis\'s format', () => {
    const bars = built('category', 'bar', BARS, { labels: true, axis: { format: '#,##0' } });
    expect(bars.series.map((series) => series.label?.position)).toEqual(['top', 'top']);
    expect(formatted(bars.series[0]?.label?.formatter, { value: ['Jan', 1200, 1350], encode: { x: [0], y: [1] } })).toBe('1,200');
    expect(built('category', 'stacked', BARS, { labels: true }).series.map((series) => series.label?.position)).toEqual(['inside', 'inside']);
    expect(built('category', 'horizontal', BARS, { labels: true }).series.map((series) => series.label?.position)).toEqual(['right', 'right']);
    expect(built('category', 'line', BARS, { labels: true }).series.every((series) => series.label?.show === true)).toBe(true);
    expect(built('category', 'labels', BARS, { labels: false }).series.every((series) => series.label?.show === false)).toBe(true);
    const valued = built('category', 'labels', BARS, { axis: { format: '$#,##0' } });
    expect(formatted(valued.series[1]?.label?.formatter, { value: ['Feb', 2400, 2100], encode: { x: [0], y: [2] } })).toBe('$2,100');
    const pie = built('part', 'pie', SLICES, { labels: true, axis: { format: '$#,##0' } }, true);
    expect(pie.series[0]?.label?.show).toBe(true);
    expect(formatted(pie.series[0]?.label?.formatter, { name: 'Jan', value: ['Jan', 1200] })).toBe('Jan: $1,200');
    expect(built('part', 'doughnut', SLICES, { labels: false }).series[0]?.label?.show).toBe(false);
    // a waterfall's invisible base takes no label
    const steps = built('category', 'waterfall', { x: ['month'], y: ['plan'] }, { labels: true });
    expect(steps.series.map((series) => series.label?.show)).toEqual([undefined, true, true]);
    expect(steps.series.map((series) => series.label?.position)).toEqual([undefined, 'top', 'top']);
  });

  it('reads the number a mark stands for', () => {
    expect(markValue({ value: 5 })).toBe(5);
    expect(markValue({ value: ['Jan', 1, 2], encode: { x: [0], y: [2] } })).toBe(2);
    expect(markValue({ value: ['Jan', 7], encode: { y: [0], x: [1] } })).toBe(7);
    expect(markValue({ value: [Date.UTC(2026, 0, 1), 9], encode: { x: [0], y: [1] } })).toBe(9);
    expect(markValue('x')).toBeUndefined();
  });

  it('writes a 100% chart\'s shares as percentages, and other numbers plainly', () => {
    const shares = built('category', 'percent', BARS, { labels: true });
    expect(formatted(shares.series[0]?.label?.formatter, { value: ['Jan', 47.06, 52.94], encode: { x: [0], y: [1] } })).toBe('47%');
    const tenths = built('category', 'percent', BARS, { labels: true, axis: { format: '0.0%' } });
    expect(formatted(firstAxis(tenths.yAxis)?.axisLabel?.formatter, 40)).toBe('40.0%');
    const plainLabels = built('category', 'bar', BARS, { labels: true });
    expect(formatted(plainLabels.series[0]?.label?.formatter, { value: ['Jan', 1234.567, 1], encode: { x: [0], y: [1] } })).toBe('1,234.57');
  });

  it('leaves the option it was given as it was', () => {
    const option: ChartOption = { legend: { show: true, bottom: 0 }, series: [{ type: 'bar' }] };
    const copy = JSON.stringify(option);
    applyChartOptions(option, { legend: 'top', labels: true, colors: ['#123456'] }, { palette: PALETTE, phone: false });
    expect(JSON.stringify(option)).toBe(copy);
  });
});

describe('chart options in the components', () => {
  it('ChartVisual draws with the options it is given', () => {
    const wrapper = mount(ChartVisual, { props: { family: 'category', chartStyle: 'bar', table: TABLE, title: 'Plan', facts: columnFacts(TABLE), bind: BARS, palette: PALETTE, options: { colors: ['#123456'], legend: 'none' } } });
    expect(Option.parse(wrapper.getComponent(VChart).props('option'))).toMatchObject({ color: ['#123456'], legend: { show: false } });
  });

  it('the registry component hands a visual\'s options to the chart', () => {
    const component = CHART_ENTRIES.category.component;
    const wrapper = mount(component, { props: { table: TABLE, facts: columnFacts(TABLE), bind: BARS, style: 'stacked', palette: PALETTE, title: 'Plan', system: { online: true, send: {}, run: {} }, options: { legend: 'top', axis: { title: 'Spend' } } } });
    const option = Option.parse(wrapper.getComponent(VChart).props('option'));
    expect(option.legend).toMatchObject({ top: 0 });
    expect(firstAxis(option.yAxis)?.name).toBe('Spend');
    expect(wrapper.find('[data-testid="chart-visual"]').attributes('data-style')).toBe('stacked');
  });
});

describe('a picture drawn with the options', () => {
  it('draws the chart\'s SVG in its colours, with its axis title', () => {
    const result = {
      title: 'Plan', table: TABLE, facts: columnFacts(TABLE), controls: [], presets: [], problems: [], actions: [], readOnly: false, summary: 'Plan by month.',
      source: { fn: QualifiedName.parse('database/main.plan'), run: RunId.parse(mintId('run')), args: {} },
      visuals: [{ visual: 'category', style: 'bar', bind: BARS, options: { colors: ['#0a7d33', '#e0457b'], axis: { title: 'Spend in dollars', format: '$#,##0' }, labels: true } }],
    };
    const picture = widgetSvg(result, { width: 640, height: 320 });
    const svg = 'svg' in picture ? picture.svg : '';
    expect(svg).toContain('#0a7d33');
    expect(svg).toContain('#e0457b');
    expect(svg).toContain('Spend in dollars');
    expect(svg).toContain('$1,200');
  });
});
