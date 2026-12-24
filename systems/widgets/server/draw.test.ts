/**
 * `widgets/draw`: a widget run once, a saved one by its fn name or a spec written inline, giving its result (drawn
 * live by the app) or its first chart as SVG (frozen into an export by the artifacts system), with when its data was
 * read; a fn that isn't a widget, a source that can't be read and a chart that can't draw the rows each say why.
 * Also the server-side drawing itself: a chart by its family builder through ECharts' SVG renderer, a table as a
 * picture of its first rows.
 */
import { Json, QualifiedName, ResultTable, WIDGET_KIND, jsonOf, mintId, type GinTypeDef, type RunSettled } from '@fnloom/core';
import { ginAs, hub, wireType } from '@fnloom/sdk';
import { testHub, type TestSystem } from '@fnloom/sdk/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { widgets } from '../shared/index.ts';
import { CHART_COLOURS, chartColoursOn } from '../shared/chart-options.ts';
import { DrawnWidget, type WidgetSpec } from '../shared/spec.ts';
import { widgetsEnv } from './env.ts';
import { createWidgetsImpl } from './impl.ts';
import { tableSvg, widgetSvg } from './svg.ts';

const SOURCE = QualifiedName.parse('database/main.sales_by_month');
const ARGS: GinTypeDef = { name: 'obj', props: {} };
const TABLE: ResultTable = {
  columns: [{ name: 'month', kind: 'text', nullable: false }, { name: 'total', kind: 'number', nullable: false }],
  rows: [['Jan', 120], ['Feb', 180], ['Mar', 90]], offset: 0, truncated: false, sort: [],
};
const SPEC: WidgetSpec = {
  title: 'Sales by month', source: SOURCE, args: {}, presets: [],
  visuals: [{ visual: 'category', style: 'bar', bind: { x: ['month'], y: ['total'] } }, { visual: 'table', style: 'table', bind: {} }],
};

let kit: TestSystem<'widgets', typeof widgets.defs> | undefined;
afterEach(async () => { await kit?.stop(); kit = undefined; });

const done = (result: Json): RunSettled => ({ status: 'done', result });

/** Serve widgets with a hub that declares the source (or fails it), keeps one saved widget and reads the rows. */
async function start(source: 'ok' | 'fails' = 'ok'): Promise<TestSystem<'widgets', typeof widgets.defs>> {
  const running = await testHub(widgets, createWidgetsImpl({ settings: widgetsEnv.parse() }), { config: {} });
  running.hub.fns.save({ kind: WIDGET_KIND, name: 'sales_by_month', description: 'Sales by month.', payload: jsonOf(SPEC) });
  running.hub.fns.save({ kind: 'database/query', name: 'not_a_widget', description: 'A query.', payload: null });
  running.hub.widgets.table(SOURCE, () => TABLE);
  running.hub.onCall = async (call) => {
    await running.hub.peer().call('child', { parent: call.parent, key: call.key, run: mintId('run') });
    if (call.fn === hub.fns.fns_get.name && JSON.stringify(call.args).includes(SOURCE)) {
      if (source === 'fails') { return { status: 'failed', error: { class: 'caller', message: 'No such fn.' } }; }
      return done(Json.parse({ fn: SOURCE, kind: 'database/query', description: 'Sales by month.', version: 1, available: true, args: ARGS, returns: wireType(ginAs(ResultTable)) }));
    }
    return running.hub.fns.settle(call) ?? running.hub.widgets.settle(call) ?? done(null);
  };
  kit = running;
  return running;
}

/** The drawn widget a call gave. */
async function draw(running: TestSystem<'widgets', typeof widgets.defs>, args: Json) {
  const outcome = await running.hub.run('widgets/draw', args);
  if (outcome.status !== 'done') { throw new Error(`draw ended ${JSON.stringify(outcome)}`); }
  return DrawnWidget.parse(outcome.result);
}

describe('widgets/draw', () => {
  it('draws a saved widget\'s first chart as SVG, with when its data was read', async () => {
    const running = await start();
    const before = Date.now();
    const drawn = await draw(running, { widget: 'widgets/sales_by_month', format: 'svg', width: 640, height: 320 });
    expect(drawn.title).toBe('Sales by month');
    expect(drawn.svg).toMatch(/^<svg/);
    expect(drawn.svg).toContain('Feb');
    expect(drawn).toMatchObject({ width: 640, height: 320 });
    expect(drawn.readAt).toBeGreaterThanOrEqual(before);
  });

  it('gives an inline spec\'s result to draw live, with its args', async () => {
    const running = await start();
    const drawn = await draw(running, { spec: jsonOf(SPEC), format: 'result', args: {} });
    expect(drawn.result?.table.rows).toHaveLength(3);
    expect(drawn.svg).toBeUndefined();
  });

  it('draws a chart whose look says only some of its parts', async () => {
    const running = await start();
    const [chart, ...rest] = SPEC.visuals;
    if (chart === undefined) { throw new Error('no chart'); }
    const options = { legend: 'top' as const, axis: { format: '$#,##0' } };
    const spec = jsonOf({ ...SPEC, visuals: [{ ...chart, options }, ...rest] });
    expect((await draw(running, { spec, format: 'result' })).result?.visuals[0]?.options).toEqual(options);
    expect((await draw(running, { spec, format: 'svg' })).svg).toMatch(/\$\d+/);
  });

  it('says why instead of drawing: not a widget, unknown, an unreadable source; and refuses both or neither', async () => {
    const running = await start('fails');
    expect((await draw(running, { widget: 'database/not_a_widget', format: 'svg' })).problem).toMatch(/is not a widget/);
    expect((await draw(running, { widget: 'widgets/nope', format: 'svg' })).problem).toMatch(/not a widget you can use/);
    expect((await draw(running, { widget: 'widgets/sales_by_month', format: 'svg' })).problem).toMatch(/source database\/main\.sales_by_month could not be read/);
    expect(await running.hub.run('widgets/draw', { format: 'svg' })).toMatchObject({ status: 'invalid-input' });
    expect(await running.hub.run('widgets/draw', { widget: 'widgets/sales_by_month', spec: jsonOf(SPEC), format: 'svg' })).toMatchObject({ status: 'invalid-input' });
    expect(await running.hub.run('widgets/draw', { spec: { title: 'x' }, format: 'svg' })).toMatchObject({ status: 'invalid-input' });
  });
});

describe('drawing on the server', () => {
  const result = { title: 'Sales', table: TABLE, facts: { columns: [], rows: 3, whole: true }, source: { fn: SOURCE, run: mintId('run'), args: {} }, problems: [], controls: [], presets: [], actions: [], readOnly: false, summary: '' };

  it('draws a table as a picture of its first rows, saying when there are more', () => {
    const drawn = tableSvg({ ...TABLE, rows: Array.from({ length: 20 }, (_unused, index) => [`Month ${String(index)} with a very long name indeed`, index]) }, 300, 5);
    expect(drawn.svg).toContain('…and more rows');
    expect(drawn.svg).toContain('…');
    expect(drawn.height).toBe(24 * 7 + 2);
  });

  it('draws clear, in colours that read there, on a ground that isn\'t white paper', () => {
    const visuals = [{ visual: 'category', style: 'bar', bind: { x: ['month'], y: ['total'] } }];
    const ground = { background: '#0f172a', text: '#e2e8f0', muted: '#98a1b2', grid: '#3d4559' };
    const [paper, dark] = [widgetSvg({ ...result, visuals }, { width: 400, height: 200 }), widgetSvg({ ...result, visuals }, { width: 400, height: 200 }, ground)];
    expect('svg' in paper && paper.svg).toMatch(/fill="#ffffff"|fill="#fff"|fill="rgb\(255,255,255\)"/);
    expect('svg' in dark && dark.svg).toMatch(/#98a1b2/);
    expect('svg' in dark && dark.svg).not.toMatch(/#ffffff|"#fff"|#5b5f69/);
    expect(chartColoursOn('#ffffff')).toEqual(CHART_COLOURS);
    expect(chartColoursOn('#0f172a')).not.toEqual(CHART_COLOURS);
    expect(tableSvg(TABLE, 300, 5, ground).svg).not.toContain('#ffffff');
  });

  it('draws only the table when no chart is offered', () => {
    const drawn = widgetSvg({ ...result, visuals: [{ visual: 'table', style: 'table', bind: {} }] }, { width: 400, height: 200 });
    expect('svg' in drawn && drawn.svg).toContain('Jan');
  });
});
