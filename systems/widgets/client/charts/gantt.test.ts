/**
 * The gantt's and the network's channels for a project plan (tasks, dependencies, a critical path, progress, due
 * dates, groups; a task graph coloured by state, sized by estimate, ringed when overdue, edges by kind): the layout
 * maths in `families/gantt.ts`, the options the families build from the gallery's project samples, and the page's
 * label column, scroller and key.
 */
import { columnFacts, rankVisuals, VisualShape, type ResultTable } from '@fnloom/core';
import type { VisualPalette } from '@fnloom/sdk';
import { mount } from '@vue/test-utils';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { gallerySample } from '../../../../packages/web/src/components/tables/test/gallery.ts';
import { CHART_VISUALS, NETWORK_NAMES, TIMELINE_NAMES } from '../../shared/charts.ts';
import type { ChartDraw, ChartInput } from './chart-data.ts';
import ChartVisual from './ChartVisual.vue';
import { arrowHead, arrowPath, flagOf, fractions, ganttArrows, ganttLanes, groupSpan, idsOf, isLate, isMilestone, type GanttItem } from './families/gantt.ts';
import { categoryColours, edgeLook, network, nodeLooks, sizeOf } from './families/network.ts';
import { GANTT, ganttItems, groupHeadings, timeline } from './families/timeline.ts';

vi.mock('vue-echarts', async () => {
  const { defineComponent, h } = await import('vue');
  return {
    default: defineComponent({
      name: 'VChart',
      props: { option: { type: Object, required: true }, theme: { type: Object, default: undefined }, initOptions: { type: Object, default: undefined }, autoresize: Boolean },
      emits: ['click', 'datazoom'],
      setup: () => () => h('div', { 'data-testid': 'echarts' }),
    }),
  };
});

const PALETTE: VisualPalette = {
  series: ['#4b5fd0', '#d06a2c', '#1d8a62', '#c2408e', '#2283a8', '#9a8414', '#7a46b5', '#c8414a'],
  text: '#1d1f24', muted: '#5b5f69', grid: '#e2e3e7', surface: '#ffffff', up: '#25875a', down: '#c8414a', font: 'system-ui, sans-serif', dark: false,
};
const DAY = 86_400_000;

/** An item with only what a test says. */
function item(at: number, over: Partial<GanttItem> = {}): GanttItem {
  return { row: at, label: `T${String(at)}`, start: at * DAY, end: (at + 2) * DAY, key: `t${String(at)}`, dependsOn: [], critical: false, progress: null, due: null, group: null, lane: null, ...over };
}

/** A gallery sample's table. */
function sample(id: string): ResultTable {
  const found = gallerySample(id);
  if (found === undefined) { throw new Error(`no gallery sample ${id}`); }
  return found.table;
}

/** The input a family is built from: the default binding the hub ranks for the table. */
function inputOf(family: 'timeline' | 'network', table: ResultTable, style: string, over: Partial<ChartInput> = {}): ChartInput {
  const facts = columnFacts(table);
  const rank = rankVisuals([{ name: family, shape: VisualShape.parse(CHART_VISUALS[family].shape) }], facts, table)[0];
  if (rank === undefined) { throw new Error(`${family} does not draw it`); }
  return { table, facts, bind: rank.bind, style, palette: PALETTE, phone: false, shift: 0, ...over };
}

/** A built chart (never a problem here). */
function drawn(built: ReturnType<typeof timeline>): ChartDraw {
  if ('problem' in built) { throw new Error(built.problem); }
  return built;
}

/** Today, the way the project sample's days are written from it (its UTC midnight). */
function today(): number {
  const now = new Date(); now.setUTCHours(0, 0, 0, 0);
  return now.getTime();
}

const Series = z.object({ series: z.array(z.object({ type: z.string(), name: z.string().optional(), data: z.array(z.unknown()).optional(), markLine: z.object({ data: z.array(z.object({ xAxis: z.number() })) }).optional() })) });

describe('gantt channels: reading the cells', () => {
  it('reads ids from a JSON array, JSON text or a list in text', () => {
    expect(idsOf(['a', 2, null])).toEqual(['a', '2']);
    expect(idsOf('["x","y"]')).toEqual(['x', 'y']);
    expect(idsOf('api, screens;data')).toEqual(['api', 'screens', 'data']);
    expect(idsOf(7)).toEqual(['7']);
    expect(idsOf(null)).toEqual([]);
    expect(idsOf('')).toEqual([]);
  });

  it('reads a flag as yes from true, a non-zero number or yes-like text', () => {
    expect([true, false, 1, 0, 'Yes', 'critical', 'no', null].map((value) => flagOf(value))).toEqual([true, false, true, false, true, true, false, false]);
  });

  it('reads progress as fractions, as percentages when any is above 1, kept between 0 and 1', () => {
    expect(fractions([0, 0.5, 1, null])).toEqual([0, 0.5, 1, null]);
    expect(fractions([0, 50, 100, 120])).toEqual([0, 0.5, 1, 1]);
  });

  it('is late when it ends after its due date, or its due date has passed while not done', () => {
    const now = 10 * DAY;
    expect(isLate({ end: 8 * DAY, due: 7 * DAY, progress: 1 }, now)).toBe(true);
    expect(isLate({ end: 5 * DAY, due: 7 * DAY, progress: 0.5 }, now)).toBe(true);
    expect(isLate({ end: 5 * DAY, due: 7 * DAY, progress: 1 }, now)).toBe(false);
    expect(isLate({ end: 5 * DAY, due: 12 * DAY, progress: 0 }, now)).toBe(false);
    expect(isLate({ end: 5 * DAY, due: null, progress: 0 }, now)).toBe(false);
    expect(isMilestone({ start: DAY, end: DAY })).toBe(true);
    expect(isMilestone({ start: DAY, end: 2 * DAY })).toBe(false);
  });
});

describe('gantt layout', () => {
  it('lists rows with no group first, then each group under a heading; a row named like a group heads it', () => {
    const items = [
      item(0, { label: 'Plan', key: 'plan' }), item(1, { group: 'plan' }), item(2), item(3, { group: 'Ship' }), item(4, { group: 'plan' }),
    ];
    const { lanes, laneOf } = ganttLanes(items);
    expect(lanes.map((lane) => [lane.kind, lane.label, lane.nested, lane.items])).toEqual([
      ['row', 'T2', false, [2]],
      ['group', 'Plan', false, [0]], ['row', 'T1', true, [1]], ['row', 'T4', true, [4]],
      ['group', 'Ship', false, []], ['row', 'T3', true, [3]],
    ]);
    expect(laneOf).toEqual([1, 2, 0, 5, 3]);
    expect(groupHeadings(lanes)).toEqual([{ lane: 1, members: [1, 4], head: true }, { lane: 4, members: [3], head: false }]);
    expect(groupSpan(items, [1, 4])).toEqual({ start: DAY, end: 6 * DAY });
    expect(groupSpan(items, [])).toBeNull();
  });

  it('puts rows with the same lane value in one lane within their group', () => {
    const { lanes, laneOf } = ganttLanes([item(0, { lane: 'ann' }), item(1, { lane: 'bo' }), item(2, { lane: 'ann' })]);
    expect(lanes.map((lane) => [lane.label, lane.items])).toEqual([['ann', [0, 2]], ['bo', [1]]]);
    expect(laneOf).toEqual([0, 1, 0]);
  });

  it('draws an arrow from each row a row depends on, critical when both ends are, skipping unknown ids and itself', () => {
    const items = [
      item(0, { critical: true }), item(1, { dependsOn: ['t0'], critical: true }), item(2, { dependsOn: ['t0', 't1', 'gone', 't2', 't0'] }),
    ];
    expect(ganttArrows(items)).toEqual([{ from: 0, to: 1, critical: true }, { from: 0, to: 2, critical: false }, { from: 1, to: 2, critical: false }]);
  });

  it('routes an arrow out of a bar\'s end and into its dependent\'s start, around when the dependent starts first', () => {
    // room between: right, down, right into the start
    expect(arrowPath([100, 10], [140, 40], 8, 30)).toEqual([[100, 10], [108, 10], [108, 40], [140, 40]]);
    // the dependent starts before the end: back along the row boundary to just before its start
    expect(arrowPath([100, 10], [90, 40], 8, 30)).toEqual([[100, 10], [108, 10], [108, 25], [82, 25], [82, 40], [90, 40]]);
    // upwards too
    expect(arrowPath([100, 40], [90, 10], 8, 30)).toEqual([[100, 40], [108, 40], [108, 25], [82, 25], [82, 10], [90, 10]]);
    // in one lane, straight across
    expect(arrowPath([100, 10], [140, 10], 8, 30)).toEqual([[100, 10], [140, 10]]);
    expect(arrowHead([50, 20], 6)).toEqual([[50, 20], [44, 17], [44, 23]]);
  });
});

describe('the gantt drawn from a project plan', () => {
  const plan = sample('project-gantt');
  const now = today();

  it('binds the plan\'s channels by their column names, and other tables keep their binding', () => {
    expect(inputOf('timeline', plan, 'gantt').bind).toEqual({
      start: ['start'], end: ['end'], label: ['task'], id: ['id'], dependsOn: ['depends_on'], critical: ['critical'], progress: ['progress'], due: ['due'], group: ['parent'],
    });
    expect(inputOf('timeline', sample('timeline'), 'gantt').bind).toEqual({ start: ['start'], end: ['end'], label: ['task'] });
    expect(TIMELINE_NAMES.dependsOn).toContain('depends_on');
  });

  it('lists the phases as headings over their tasks, marks the late task and the critical ones', () => {
    const built = drawn(timeline(inputOf('timeline', plan, 'gantt', { now })));
    const side = built.side;
    expect(side?.rows.map((row) => `${row.header ? '# ' : row.nested ? '  ' : ''}${row.text}${row.late ? ' !' : ''}${row.critical ? ' *' : ''}`)).toEqual([
      '# Plan', '  Write the brief *', '  Research users', '  Design the screens *',
      '# Build', '  Build the API *', '  Build the screens !', '  Move the data', '  Test everything *', '  Write the help',
      '# Launch', '  Beta *', '  Release *',
    ]);
    expect(side?.top).toBe(GANTT.top);
    expect(built.height).toBe(GANTT.top + 13 * GANTT.row.desktop + GANTT.bottom.desktop);
  });

  it('draws group bands, arrows for every dependency, the bars with a today line, and due markers', () => {
    const built = drawn(timeline(inputOf('timeline', plan, 'gantt', { now })));
    const series = Series.parse(built.option).series;
    expect(series.map((s) => [s.type, s.name, s.data?.length])).toEqual([['custom', 'groups', 3], ['custom', 'arrows', 10], ['custom', 'bars', 13], ['custom', 'due', 2]]);
    expect(series[2]?.markLine?.data).toEqual([{ xAxis: now }]);
    const { items } = ganttItems(inputOf('timeline', plan, 'gantt'));
    const critical = ganttArrows(items).filter((arrow) => arrow.critical).map((arrow) => `${items[arrow.from]?.key ?? ''}>${items[arrow.to]?.key ?? ''}`);
    expect(critical).toEqual(['brief>design', 'design>api', 'api>tests', 'tests>beta', 'beta>release']);
    // a click on a bar opens its row; arrows and bands open nothing
    expect(built.rowOf?.({ seriesIndex: 2, dataIndex: 6 })).toBe(6);
    expect(built.rowOf?.({ seriesIndex: 1, dataIndex: 0 })).toBeUndefined();
  });

  it('leaves the today line out when today is outside the plan', () => {
    const built = drawn(timeline(inputOf('timeline', plan, 'gantt', { now: now + 400 * DAY })));
    expect(Series.parse(built.option).series[2]?.markLine).toBeUndefined();
  });

  it('scrolls sideways on a phone (a wider least width, no zoom) and draws its labels into a picture', () => {
    const desk = drawn(timeline(inputOf('timeline', plan, 'gantt', { now })));
    const phone = drawn(timeline(inputOf('timeline', plan, 'gantt', { now, phone: true })));
    expect(phone.minWidth).toBeGreaterThan(desk.minWidth ?? 0);
    expect(phone.side?.width).toBe(GANTT.side.phone);
    expect(phone.option.dataZoom).toBeUndefined();
    expect(desk.option.dataZoom).toBeDefined();
    const Picture = z.object({ grid: z.object({ left: z.number() }), yAxis: z.object({ data: z.array(z.string()), axisLabel: z.object({ show: z.boolean() }) }) });
    const picture = Picture.parse(desk.picture);
    expect([picture.grid.left, picture.yAxis.axisLabel.show, picture.yAxis.data[0]]).toEqual([GANTT.side.desktop, true, 'Plan']);
    expect(Picture.parse(desk.option).yAxis.axisLabel.show).toBe(false);
  });

  it('keeps the timeline and durations styles as they were', () => {
    expect(Series.parse(drawn(timeline(inputOf('timeline', plan, 'timeline', { now }))).option).series.map((s) => s.type)).toEqual(['custom']);
    expect(Series.parse(drawn(timeline(inputOf('timeline', plan, 'durations'))).option).series.map((s) => s.type)).toEqual(['bar']);
  });
});

describe('the network drawn from a task graph', () => {
  const graph = sample('task-network');

  it('binds state, estimate, overdue and kind by name, before the weight', () => {
    expect(inputOf('network', graph, 'force').bind).toEqual({ source: ['task'], target: ['to'], kind: ['kind'], color: ['state'], size: ['estimate'], flag: ['overdue'] });
    expect(inputOf('network', sample('network'), 'force').bind).toEqual({ source: ['from'], target: ['to'], value: ['calls'] });
    expect(NETWORK_NAMES.color).toContain('state');
  });

  it('colours a state by what it says, sizes by area and styles each edge kind', () => {
    expect(categoryColours(['done', 'Blocked', 'cancelled', 'active', 'todo', 'waiting'], PALETTE)).toEqual([PALETTE.up, PALETTE.down, PALETTE.muted, PALETTE.series[0], PALETTE.series[1], PALETTE.series[3]]);
    expect([sizeOf(null, 10), sizeOf(10, 10), sizeOf(2.5, 10)]).toEqual([10, 42, 26]);
    expect(edgeLook('parent', 0, PALETTE)).toEqual({ line: 'solid', colour: PALETTE.muted, arrow: false, width: 2 });
    expect(edgeLook('blocks', 1, PALETTE)).toMatchObject({ line: 'solid', arrow: true });
    expect(edgeLook('related', 2, PALETTE)).toMatchObject({ line: 'dashed', arrow: false });
    expect(edgeLook('duplicate', 3, PALETTE)).toMatchObject({ line: 'dotted', arrow: false });
    expect(edgeLook('custom', 4, PALETTE)).toMatchObject({ line: 'dashed', arrow: true });
  });

  it('draws every task as a node (one with no links too), coloured by state, sized by estimate, ringed when overdue', () => {
    const input = inputOf('network', graph, 'force');
    const looks = nodeLooks(input);
    expect(looks.get('Build the screens')).toEqual({ name: null, color: 'active', size: 16, flag: true });
    const built = drawn(network(input));
    const Graph = z.object({
      legend: z.object({ data: z.array(z.string()) }),
      series: z.array(z.object({
        categories: z.array(z.object({ name: z.string(), itemStyle: z.object({ color: z.string() }) })),
        data: z.array(z.object({ name: z.string(), symbolSize: z.number(), category: z.number().optional(), itemStyle: z.object({ borderColor: z.string(), borderWidth: z.number() }) })),
        links: z.array(z.object({ source: z.string(), target: z.string(), symbol: z.array(z.string()), lineStyle: z.object({ type: z.string() }) })),
      })),
    });
    const option = Graph.parse(built.option);
    const [series] = option.series;
    expect(option.legend.data).toEqual(['done', 'active', 'todo', 'waiting', 'cancelled']);
    expect(series?.categories.map((c) => [c.name, c.itemStyle.color])).toEqual([['done', PALETTE.up], ['active', PALETTE.series[0]], ['todo', PALETTE.series[1]], ['waiting', PALETTE.series[3]], ['cancelled', PALETTE.muted]]);
    expect(series?.data.map((node) => node.name)).toContain('Release');
    expect(series?.data.length).toBe(12);
    const node = (name: string) => series?.data.find((one) => one.name === name);
    expect(node('Build the screens')?.itemStyle).toEqual({ borderColor: PALETTE.down, borderWidth: 3 });
    expect(node('Build the API')?.itemStyle.borderColor).toBe(PALETTE.surface);
    expect(node('Build the API')?.symbolSize).toBeGreaterThan(node('Beta')?.symbolSize ?? Infinity);
    expect(series?.links.map((link) => link.lineStyle.type)).toEqual(expect.arrayContaining(['solid', 'dashed', 'dotted']));
    expect(built.key?.map((entry) => [entry.label, entry.line, entry.arrow])).toEqual([['parent', 'solid', false], ['blocks', 'solid', true], ['related', 'dashed', false], ['duplicate', 'dotted', false]]);
    // a node opens the first row it is the From of; an edge its own row
    expect(built.rowOf?.({ dataType: 'node', name: 'Beta' })).toBe(12);
    expect(built.rowOf?.({ dataType: 'edge', dataIndex: 3 })).toBe(3);
  });
});

describe('the page around a gantt and a network', () => {
  const props = (family: 'timeline' | 'network', table: ResultTable, chartStyle: string) => {
    const input = inputOf(family, table, chartStyle);
    return { family, chartStyle, table, title: 'Plan', facts: input.facts, bind: input.bind, palette: PALETTE };
  };

  it('draws the gantt\'s labels in a column beside a sideways scroller, each label on its lane', () => {
    const page = mount(ChartVisual, { props: props('timeline', sample('project-gantt'), 'gantt') });
    expect(page.find('[data-testid=chart-sided]').exists()).toBe(true);
    const labels = page.findAll('[data-testid=chart-side] li');
    expect(labels.length).toBe(13);
    expect(labels[0]?.classes()).toContain('header');
    expect(labels[1]?.classes()).toEqual(expect.arrayContaining(['nested', 'critical']));
    expect(labels[1]?.attributes('style')).toContain('calc(var(--side-top) + 1 * var(--side-row))');
    expect(page.findAll('[data-testid=chart-side-late]').length).toBe(1);
    expect(page.find('[data-testid=chart-scroller] [data-testid=echarts]').exists()).toBe(true);
  });

  it('keys a network\'s edge kinds under it, and draws other charts as before', () => {
    const graph = mount(ChartVisual, { props: props('network', sample('task-network'), 'force') });
    expect(graph.findAll('[data-testid=chart-key] li').map((li) => li.text())).toEqual(['parent', 'blocks', 'related', 'duplicate']);
    const plain = mount(ChartVisual, { props: props('timeline', sample('timeline'), 'durations') });
    expect(plain.find('[data-testid=chart-sided]').exists()).toBe(false);
    expect(plain.find('[data-testid=chart-key]').exists()).toBe(false);
  });
});
