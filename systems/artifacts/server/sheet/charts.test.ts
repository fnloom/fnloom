/**
 * Sheet charts' types and look: every `sheet_chart` type maps to a widgets category or part style, its colours,
 * legend, value axis and labels go into the widget spec as the chart visual's options (the grid, the sheet's PNG and
 * a ```widget fence all draw that spec), charts that can't draw their range as asked say why, and a sheet saved before
 * the options reads and charts as it did.
 */
import { mintId, type Json, type RunSettled } from '@fnloom/core';
import { chartLook, WidgetSpec } from '@fnloom/system-widgets';
import { testHub, type TestSystem } from '@fnloom/sdk/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { readWidgetFence } from '../../shared/embeds.ts';
import { artifacts } from '../../shared/index.ts';
import { chartVisual, emptyWorkbook, readWorkbook, SHEET_CHARTS, SheetChart, sheetChartOptions, sheetChartProblem, sheetChartSpec, type Workbook } from '../../shared/sheet.ts';
import { artifactsEnv } from '../env.ts';
import { createArtifactsImpl } from '../impl.ts';
import { RunUploads } from '../outputs.ts';
import { setChart } from './ops.ts';

/** A matcher for text holding a part, typed as what it stands in for. */
const containing = (part: string): unknown => expect.stringContaining(part);

const BOOK: Workbook = {
  sheets: [{ ...emptyWorkbook('Budget').sheets[0], name: 'Budget', cells: { A1: 'Month', B1: 'Plan', C1: 'Actual', A2: 'Jan', B2: 10, C2: 12, A3: 'Feb', B3: 20, C3: 18, A4: 'Mar', B4: 15, C4: 16 } }],
};

describe('sheet chart types', () => {
  it('maps every type to a widgets visual and style', () => {
    const mapped = Object.fromEntries(SHEET_CHARTS.map((type) => [type, chartVisual(type)]));
    expect(mapped).toEqual({
      bar: { visual: 'category', style: 'bar' }, stacked: { visual: 'category', style: 'stacked' }, percent: { visual: 'category', style: 'percent' },
      horizontal: { visual: 'category', style: 'horizontal' }, 'stacked-horizontal': { visual: 'category', style: 'stacked-horizontal' },
      line: { visual: 'category', style: 'line' }, smooth: { visual: 'category', style: 'smooth' }, area: { visual: 'category', style: 'area' },
      pie: { visual: 'part', style: 'pie' }, doughnut: { visual: 'part', style: 'doughnut' }, waterfall: { visual: 'category', style: 'waterfall' },
      pareto: { visual: 'category', style: 'pareto' }, mixed: { visual: 'category', style: 'mixed' }, radar: { visual: 'category', style: 'radar' },
      labels: { visual: 'category', style: 'labels' },
    });
  });

  it('binds a waterfall and a pareto to the first number column, the others to every one', () => {
    expect(sheetChartSpec('rec_1', 'A1:C4', 'waterfall', 'Steps').visuals[0]?.bind).toEqual({ x: ['c1'], y: ['c2'] });
    expect(sheetChartSpec('rec_1', 'A1:C4', 'pareto', 'Causes').visuals[0]?.bind).toEqual({ x: ['c1'], y: ['c2'] });
    expect(sheetChartSpec('rec_1', 'A1:C4', 'mixed', 'Both').visuals[0]?.bind).toEqual({ x: ['c1'], y: ['c2', 'c3'] });
  });

  it('says when a range can\'t draw a type as asked', () => {
    expect(sheetChartProblem({ type: 'mixed' }, { top: 1, left: 1, bottom: 4, right: 2 })).toContain('two number columns');
    expect(sheetChartProblem({ type: 'mixed' }, { top: 1, left: 1, bottom: 4, right: 3 })).toBeUndefined();
    expect(sheetChartProblem({ type: 'radar' }, { top: 1, left: 1, bottom: 3, right: 2 })).toContain('3 to 16 categories');
    expect(sheetChartProblem({ type: 'bar', axis: { min: 10, max: 5 } }, { top: 1, left: 1, bottom: 4, right: 2 })).toContain('below its max');
    expect(setChart(BOOK, 'Budget', { title: 'Both', range: 'A1:B4', type: 'mixed' }, false)).toMatchObject({ ok: false, problem: containing('two number columns') });
  });
});

describe('sheet chart look', () => {
  const look = { colors: ['#2f6fdf', '#f2a33a'], legend: 'top' as const, axis: { title: 'Spend', format: '$#,##0', min: 0 }, labels: true };

  it('keeps the look on the sheet and puts it into the widget spec as the chart visual\'s options', () => {
    const set = setChart(BOOK, 'Budget', { title: 'Plan v actual', range: 'A1:C4', type: 'stacked', ...look }, false);
    expect(set.ok).toBe(true);
    const chart = set.ok ? set.book.sheets[0]?.charts?.[0] : undefined;
    expect(chart).toEqual({ title: 'Plan v actual', range: 'A1:C4', type: 'stacked', ...look });
    const options = chart === undefined ? undefined : sheetChartOptions(chart);
    expect(options).toEqual(look);
    const spec = WidgetSpec.parse(sheetChartSpec('rec_1', 'Budget!A1:C4', 'stacked', 'Plan v actual', options));
    expect(spec.visuals[0]).toMatchObject({ visual: 'category', style: 'stacked', options: look });
    expect(spec.visuals[1]).toEqual({ visual: 'table', style: 'table', bind: {} });
    expect(chartLook(spec.visuals[0] ?? { visual: '', style: '' }, 2)).toMatchObject({ kind: 'bar', grouping: 'stacked', colors: look.colors, legend: 'top', labels: true, axis: look.axis });
  });

  it('reads a sheet saved before the options, and draws its charts with no options', () => {
    const old = readWorkbook('{"sheets": [{"name": "A", "cells": {"A1": "x", "B1": "y"}, "charts": [{"title": "T", "range": "A1:B3", "type": "bar"}]}]}');
    expect(old.ok).toBe(true);
    const chart = old.ok ? old.book.sheets[0]?.charts?.[0] : undefined;
    expect(chart === undefined ? 'none' : sheetChartOptions(chart)).toBeUndefined();
    expect(sheetChartSpec('rec_1', 'A1:B3', 'bar', 'T').visuals[0]).not.toHaveProperty('options');
    expect(SheetChart.safeParse({ title: 'T', range: 'A1:B3', type: 'bar', legend: 'left' }).success).toBe(false);
  });

  it('reads the look in a sheet chart fence', () => {
    const fence = readWidgetFence(JSON.stringify({ sheet: 'rec_01JDOC0000000000000000000', range: 'Budget!A1:C4', chart: 'pareto', colors: ['#123456'], legend: 'none', labels: false }));
    expect(fence.ok && 'spec' in fence.embed ? fence.embed.spec.visuals[0] : undefined).toMatchObject({ visual: 'category', style: 'pareto', options: { colors: ['#123456'], legend: 'none', labels: false } });
    const bad = readWidgetFence(JSON.stringify({ sheet: 'rec_01JDOC0000000000000000000', range: 'A1:B3', legend: 'left' }));
    expect(bad).toMatchObject({ ok: false, problem: containing('"legend"?: "top" | "bottom" | "right" | "none"') });
  });
});

type Kit = TestSystem<'artifacts', (typeof artifacts)['defs']>;
let kit: Kit | undefined;
afterEach(async () => { await kit?.stop(); kit = undefined; });
const done = (result: Json): RunSettled => ({ status: 'done', result });
const DrawArgs = z.object({ spec: z.object({ visuals: z.array(z.object({ visual: z.string(), style: z.string(), bind: z.record(z.string(), z.array(z.string())), options: z.unknown().optional() })) }) });

describe('artifacts/sheet_chart', () => {
  it('takes the types and look, keeps them, and draws the sheet\'s picture with them', async () => {
    const uploads = new RunUploads('.harness-test/artifacts-charts');
    const mermaid = { check: () => Promise.resolve({ ok: true as const, type: 'flowchart-v2' }) };
    kit = await testHub(artifacts, createArtifactsImpl({ settings: artifactsEnv.parse(), mermaid, uploads }), { serve: { files: uploads.factory } });
    const running = kit;
    const drawn: unknown[] = [];
    running.hub.onCall = async (call) => {
      await running.hub.peer().call('child', { parent: call.parent, key: call.key, run: mintId('run') });
      if (call.fn === 'widgets/draw') {
        drawn.push(call.args);
        return done({ title: 'Chart', svg: '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="200"><rect width="400" height="200"/></svg>', width: 400, height: 200, readAt: 1_700_000_000_000 });
      }
      return running.hub.fns.settle(call) ?? done(null);
    };
    const id = (await running.call('create', { kind: 'sheet', title: 'Budget', source: '' })).result.artifact.id;
    await running.call('sheet_set', { id, range: 'A1', values: [['Month', 'Plan', 'Actual'], ['Jan', 10, 12], ['Feb', 20, 18], ['Mar', 15, 16]] });
    await running.call('sheet_chart', { id, title: 'Plan v actual', range: 'A1:C4', type: 'stacked-horizontal', colors: ['#2f6fdf', '#f2a33a'], legend: 'right', axis: { title: 'Spend', format: '$#,##0' }, labels: true });
    await running.call('sheet_chart', { id, title: 'Steps', range: 'A1:B4', type: 'waterfall' });
    const radar = (await running.run('sheet_chart', { id, title: 'Radar', range: 'A1:B3', type: 'radar' })).outcome;
    expect(JSON.stringify(radar)).toContain('3 to 16 categories');
    const outline = await running.call('sheet_outline', { id });
    expect(outline.result.sheets[0]?.charts).toEqual([{ title: 'Plan v actual', type: 'stacked-horizontal', range: 'A1:C4' }, { title: 'Steps', type: 'waterfall', range: 'A1:B4' }]);
    // the picture is kept as a hub resource after the charts are drawn; only the charts' draw calls matter here
    await running.run('render', { id });
    const visuals = drawn.map((args) => DrawArgs.parse(args).spec.visuals[0]);
    expect(visuals).toEqual([
      { visual: 'category', style: 'stacked-horizontal', bind: { x: ['c1'], y: ['c2', 'c3'] }, options: { colors: ['#2f6fdf', '#f2a33a'], legend: 'right', axis: { title: 'Spend', format: '$#,##0' }, labels: true } },
      { visual: 'category', style: 'waterfall', bind: { x: ['c1'], y: ['c2'] } },
    ]);
  }, 60_000);
});
