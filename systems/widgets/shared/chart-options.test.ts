/**
 * Chart options as the widgets contract keeps them: the schema (and widgets saved before it), number formats, what a
 * chart resolves to for code that draws it elsewhere, and the authoring schema and check taking a chart's look.
 */
import type { GinTypeDef, ResultTable } from '@fnloom/core';
import { BUILT_IN_CONTRIBUTIONS, g, rankedVisuals, resultFacts, wireType } from '@fnloom/sdk';
import { LENIENT } from '@aeye/schema';
import { describe, expect, it } from 'vitest';
import { CHART_COLOURS, ChartOptions, chartLook, chartOptionProblems, formatNumber, readChartOptions } from './chart-options.ts';
import { CHART_CONTRIBUTIONS } from './charts.ts';
import { WidgetSpec } from './spec.ts';
import { checkWidget } from './widget-check.ts';
import { widgetProposalSchema } from './widget-schema.ts';

describe('number formats', () => {
  it('writes numbers as a spreadsheet format or a template says', () => {
    expect(formatNumber(1234.5, '#,##0')).toBe('1,235');
    expect(formatNumber(1234.5, '$#,##0.00')).toBe('$1,234.50');
    expect(formatNumber(-1234.5, '$#,##0')).toBe('-$1,235');
    expect(formatNumber(0.256, '0.0%')).toBe('25.6%');
    expect(formatNumber(0.5, '0%')).toBe('50%');
    expect(formatNumber(12_500, '#,##0,"k"')).toBe('13k');
    expect(formatNumber(2_500_000, '0.0,,"M"')).toBe('2.5M');
    expect(formatNumber(3, '0 "kg"')).toBe('3 kg');
    expect(formatNumber(1234, '[$€-407]#,##0')).toBe('€1,234');
    expect(formatNumber(-5, '[Red]0')).toBe('-5');
    expect(formatNumber(42, '{value} kg')).toBe('42 kg');
    expect(formatNumber(0.1 + 0.2, '{value}')).toBe('0.3');
    expect(formatNumber(-0.001, '0.0')).toBe('0.0');
    expect(formatNumber(7, 'General text')).toBe('7');
    expect(formatNumber(7, undefined)).toBe('7');
  });
});

describe('chart options', () => {
  it('takes colours, a legend place, an axis and labels, and nothing else', () => {
    expect(ChartOptions.parse({ colors: ['#123', '#a1b2c3'], legend: 'right', axis: { title: 'Spend', format: '$#,##0', min: 0, max: 100 }, labels: true })).toBeTruthy();
    expect(ChartOptions.safeParse({ colors: ['red'] }).success).toBe(false);
    expect(ChartOptions.safeParse({ legend: 'left' }).success).toBe(false);
    expect(ChartOptions.safeParse({ colors: [] }).success).toBe(false);
    expect(ChartOptions.safeParse({ axis: { step: 5 } }).success).toBe(false);
    expect(ChartOptions.safeParse({ theme: 'dark' }).success).toBe(false);
    expect(chartOptionProblems({ axis: { min: 5, max: 5 } })).toEqual(['the axis min (5) must be below its max (5)']);
    expect(chartOptionProblems({ axis: { min: 0, max: 5 } })).toEqual([]);
  });

  it('reads saved options as a look, and anything else as none', () => {
    expect(readChartOptions({ legend: 'none' })).toEqual({ legend: 'none' });
    expect(readChartOptions({})).toBeUndefined();
    expect(readChartOptions(undefined)).toBeUndefined();
    expect(readChartOptions({ legend: 'sideways' })).toBeUndefined();
  });

  it('keeps widgets saved before the options as they were, and new ones with them', () => {
    const old = { title: 'Sales', source: 'database/main.sales', args: {}, presets: [], visuals: [{ visual: 'category', style: 'bar', bind: { x: ['month'], y: ['total'] } }] };
    expect(WidgetSpec.parse(old)).toEqual(old);
    const styled = { ...old, visuals: [{ ...old.visuals[0], options: { colors: ['#2f6fdf'], legend: 'top', labels: true } }] };
    expect(WidgetSpec.parse(styled).visuals[0]?.options).toEqual({ colors: ['#2f6fdf'], legend: 'top', labels: true });
    expect(WidgetSpec.safeParse({ ...old, visuals: [{ ...old.visuals[0], options: { legend: 'left' } }] }).success).toBe(false);
  });
});

describe('chartLook', () => {
  it('says what a chart draws and its look, with the defaults filled in', () => {
    expect(chartLook({ visual: 'category', style: 'bar' })).toEqual({
      family: 'category', style: 'bar', kind: 'bar', horizontal: false, grouping: 'clustered', smooth: false, combo: false, colors: CHART_COLOURS, legend: 'none', axis: {}, labels: false,
    });
    expect(chartLook({ visual: 'category', style: 'bar' }, 3).legend).toBe('bottom');
    expect(chartLook({ visual: 'part', style: 'doughnut' })).toMatchObject({ kind: 'doughnut', legend: 'bottom' });
    expect(chartLook({ visual: 'category', style: 'stacked-horizontal' })).toMatchObject({ kind: 'bar', horizontal: true, grouping: 'stacked' });
    expect(chartLook({ visual: 'category', style: 'percent' })).toMatchObject({ kind: 'bar', grouping: 'percent' });
    expect(chartLook({ visual: 'category', style: 'smooth' })).toMatchObject({ kind: 'line', smooth: true });
    expect(chartLook({ visual: 'category', style: 'labels' })).toMatchObject({ kind: 'bar', labels: true });
    expect(chartLook({ visual: 'category', style: 'mixed' })).toMatchObject({ kind: 'bar', combo: true, legend: 'bottom' });
    expect(chartLook({ visual: 'category', style: 'waterfall' })).toMatchObject({ kind: 'bar', special: 'waterfall' });
    expect(chartLook({ visual: 'category', style: 'pareto' })).toMatchObject({ kind: 'bar', combo: true, special: 'pareto' });
    expect(chartLook({ visual: 'category', style: 'radar' }).kind).toBe('radar');
    expect(chartLook({ visual: 'time', style: 'stacked' })).toMatchObject({ kind: 'area', grouping: 'stacked' });
    expect(chartLook({ visual: 'network', style: 'force' }).kind).toBe('other');
    const styled = chartLook({ visual: 'category', style: 'labels', options: { colors: ['#111111'], legend: 'right', axis: { format: '0%' }, labels: false } }, 2);
    expect(styled).toMatchObject({ colors: ['#111111'], legend: 'right', axis: { format: '0%' }, labels: false });
    // a mistyped saved look is no look
    expect(chartLook({ visual: 'category', style: 'bar', options: { legend: 'left' } }).legend).toBe('none');
  });
});

describe('authoring a chart\'s look', () => {
  const TABLE: ResultTable = {
    columns: [{ name: 'owner', kind: 'text', nullable: false }, { name: 'open', kind: 'integer', nullable: false }],
    rows: [['ann', 3], ['bo', 5]], offset: 0, truncated: false, sort: [],
  };
  const FACTS = resultFacts(TABLE);
  const ENTRIES = [...BUILT_IN_CONTRIBUTIONS, ...CHART_CONTRIBUTIONS];
  const ARGS: GinTypeDef = wireType(g.obj({}));
  const ranked = rankedVisuals(ENTRIES, FACTS, TABLE).map((rank) => rank.rank);
  const proposal = widgetProposalSchema({ source: 'tasks/open_by_owner', args: ARGS, facts: FACTS, ranked, entries: ENTRIES, table: TABLE });
  const draft = { name: 'open_by_owner', description: 'Open tasks per owner.', title: 'Open tasks', more: ['table'], args: {}, presets: [] };

  it('takes a chart\'s look on the chosen visual and keeps it in the spec', () => {
    const options = { colors: ['#2f6fdf', '#f2a33a'], legend: 'top', axis: { title: 'Tasks', format: '#,##0', min: 0 }, labels: true };
    const { spec } = proposal.read({ ...draft, choice: { visual: 'category', style: 'bar', options } });
    expect(spec.visuals[0]).toEqual({ visual: 'category', style: 'bar', bind: { x: ['owner'], y: ['open'] }, options });
    expect(spec.visuals[1]).not.toHaveProperty('options');
  });

  it('refuses a look it can\'t draw', () => {
    const refused = (choice: object): boolean => !proposal.schema.render(LENIENT).parse({ ...draft, choice }, { inPlace: false }).ok;
    expect(refused({ visual: 'category', style: 'bar', options: { legend: 'left' } })).toBe(true);
    expect(refused({ visual: 'category', style: 'bar', options: { colors: ['blue'] } })).toBe(true);
    expect(refused({ visual: 'category', style: 'bar', options: { axis: { min: 9, max: 1 } } })).toBe(true);
    expect(refused({ visual: 'table', style: 'table', options: { legend: 'top' } })).toBe(true);
    expect(refused({ visual: 'category', style: 'bar', options: { legend: 'none' } })).toBe(false);
  });

  it('checks a saved look: an axis upside down, and options on a visual that isn\'t a chart', () => {
    const spec: WidgetSpec = {
      title: 'Open', source: 'tasks/open_by_owner', args: {}, presets: [],
      visuals: [{ visual: 'category', style: 'bar', bind: {}, options: { axis: { min: 4, max: 2 } } }, { visual: 'table', style: 'table', bind: {}, options: { legend: 'top' } }],
    };
    expect(checkWidget(spec, { args: ARGS, facts: FACTS, entries: ENTRIES, table: TABLE }).problems).toEqual([
      'Visual category: its options: the axis min (4) must be below its max (2).',
      'Visual table: options (colours, legend, axis, labels) are for charts only.',
    ]);
  });
});
