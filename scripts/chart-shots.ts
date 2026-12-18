/**
 * `npm run charts:shots`: a real-browser picture of every chart the widgets system draws, in every style, light and
 * dark, at a desktop and a phone width. It builds the web app and the widgets client, serves them with the web app's
 * mock hub (which gets a "Chart styles" chat of one widget result per family and style, made from the chart gallery's
 * sample tables and ranked as the hub would), signs in, and shoots each result view. Shots go to
 * `ui-tests/shots/chart-styles/<viewport>-<scheme>/`, with contact sheets (`sheet-<viewport>-<scheme>-<n>.png`) to look
 * through quickly. Nothing else needs to be running.
 *
 * With `FNLOOM_SHOTS_LOOKS=true` it shoots charts drawn with a look instead (`ChartOptions`: colours, legend places,
 * value axis titles, formats and ranges, value labels) over a budget-like table, to `ui-tests/shots/chart-looks/`
 * (or `FNLOOM_SHOTS_OUT`).
 *
 *   npm run charts:shots
 *   FNLOOM_SHOTS_NO_BUILD=true FNLOOM_SHOTS_ONLY=range,progress npm run charts:shots
 *   FNLOOM_SHOTS_LOOKS=true FNLOOM_SHOTS_OUT=.shots/charts npm run charts:shots
 */
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { env } from '@ayepi/env';
import { BUILT_IN_ENTRIES, Json, rankVisuals, VisualShape, type ResultColumn, type ResultTable } from '@fnloom/core';
import { resultFacts } from '@fnloom/sdk';
import { CHART_FAMILIES, CHART_VISUALS, isChartFamily } from '@fnloom/system-widgets/charts';
import puppeteer, { type Page } from 'puppeteer';
import { build, preview } from 'vite';
import { z } from 'zod';
import { buildWidgetsClient } from '../packages/web/e2e/mockBuild6.ts';
import { MOCK_ADMIN, serveMockHub, type MockResultsChat } from '../packages/web/e2e/mockHub.ts';
import { GALLERY } from '../packages/web/src/components/tables/test/gallery.ts';

const shotsEnv = env({
  FNLOOM_SHOTS_HUB_PORT: z.number().int().default(4491),
  FNLOOM_SHOTS_WEB_PORT: z.number().int().default(4490),
  /** Serve the builds already there. */
  FNLOOM_SHOTS_NO_BUILD: z.boolean().default(false),
  /** Only these families (comma-separated); empty: every family. */
  FNLOOM_SHOTS_ONLY: z.string().default(''),
  /** Shoot charts drawn with a look (colours, legend, axis, labels) instead of every style. */
  FNLOOM_SHOTS_LOOKS: z.boolean().default(false),
  /** Where the shots go, instead of `ui-tests/shots/chart-styles/` (or `chart-looks/`). */
  FNLOOM_SHOTS_OUT: z.string().default(''),
});
const settings = shotsEnv.parse();
const only = new Set(settings.FNLOOM_SHOTS_ONLY.split(',').map((name) => name.trim()).filter((name) => name !== ''));
const web = fileURLToPath(new URL('../packages/web/', import.meta.url));
const OUT = settings.FNLOOM_SHOTS_OUT === '' ? fileURLToPath(new URL(`../ui-tests/shots/${settings.FNLOOM_SHOTS_LOOKS ? 'chart-looks' : 'chart-styles'}/`, import.meta.url)) : resolve(settings.FNLOOM_SHOTS_OUT);
const TITLE = 'Chart styles';
const VIEWPORTS = { desktop: { width: 1280, height: 900, isMobile: false, hasTouch: false }, phone: { width: 390, height: 844, isMobile: true, hasTouch: true } } as const;
const SCHEMES = ['light', 'dark'] as const;

/** One shot to take: its file name, the family and style it draws, and the widget result that draws it. */
interface Shot { readonly name: string; readonly drawn: string; readonly result: Json }

/** A widget result per chart family and style the gallery's samples offer, ranked as the hub ranks them. */
function shots(): Shot[] {
  const entries = [...BUILT_IN_ENTRIES, ...CHART_FAMILIES.map((name) => ({ name, shape: VisualShape.parse(CHART_VISUALS[name].shape) }))];
  const done = new Set<string>();
  return GALLERY.flatMap((sample): Shot[] => {
    if (!isChartFamily(sample.family) || (only.size > 0 && !only.has(sample.family))) { return []; }
    const chart = CHART_VISUALS[sample.family];
    const facts = resultFacts(sample.table);
    const rank = rankVisuals(entries, facts, sample.table).find((r) => r.visual === sample.family);
    return (rank?.styles ?? []).flatMap((style): Shot[] => {
      const key = `${sample.family}-${style}`;
      if (done.has(key)) { return []; }
      done.add(key);
      const label = chart.shape.styles?.find((s) => s.name === style)?.label ?? style;
      return [{
        name: key, drawn: key,
        result: Json.parse({
          title: `${chart.label}: ${label}`, table: sample.table, facts, source: { fn: 'database/shop.sample', run: 'run_shots', args: {} },
          visuals: [{ visual: sample.family, style, bind: rank?.bind ?? {} }, { visual: 'table', style: 'table', bind: {} }],
          problems: [], controls: [], presets: [], actions: [], readOnly: false, summary: `${chart.label} (${label}), ${String(sample.table.rows.length)} rows`,
        }),
      }];
    });
  });
}

const col = (name: string, kind: ResultColumn['kind']): ResultColumn => ({ name, kind, nullable: false });
const tableOf = (columns: ResultColumn[], rows: ResultTable['rows']): ResultTable => ({ columns, rows, offset: 0, truncated: false, sort: [] });
const BUDGET = tableOf([col('month', 'text'), col('plan', 'number'), col('actual', 'number')], [
  ['Jan', 12_000, 13_400], ['Feb', 14_500, 13_900], ['Mar', 13_200, 15_800], ['Apr', 16_000, 15_100], ['May', 17_500, 18_900], ['Jun', 16_800, 17_200],
]);
const STEPS = tableOf([col('step', 'text'), col('change', 'number')], [['Opening', 40_000], ['Sales', 25_000], ['Refunds', -8_000], ['Costs', -17_000], ['Grants', 10_000]]);
const CAUSES = tableOf([col('cause', 'text'), col('complaints', 'integer')], [['Late', 42], ['Broken', 23], ['Wrong size', 14], ['Missing', 9], ['Other', 4]]);
const TEAMS = tableOf([col('team', 'text'), col('spend', 'number')], [['Design', 18_000], ['Build', 42_000], ['Sales', 26_000], ['Support', 12_000], ['Ops', 9_000]]);
const SCORES = tableOf([col('skill', 'text'), col('ann', 'number'), col('bo', 'number')], [['Speed', 7, 5], ['Care', 9, 6], ['Ideas', 6, 8], ['Teamwork', 8, 9], ['Focus', 5, 7]]);
const BRAND = ['#0b6e4f', '#f2a541', '#c8553d', '#2d7dd2', '#6c4ab6'];

/** Charts drawn with a look: each family and style with the options a person would ask for. */
const LOOKS: ReadonlyArray<{ readonly title: string; readonly table: ResultTable; readonly visual: string; readonly style: string; readonly bind: Record<string, string[]>; readonly options: Json }> = [
  { title: 'Plan v actual, stacked, legend on top', table: BUDGET, visual: 'category', style: 'stacked', bind: { x: ['month'], y: ['plan', 'actual'] }, options: { colors: BRAND.slice(0, 2), legend: 'top', axis: { title: 'Spend', format: '$#,##0,"k"' }, labels: true } },
  { title: 'Plan v actual, sideways, legend right', table: BUDGET, visual: 'category', style: 'horizontal', bind: { x: ['month'], y: ['plan', 'actual'] }, options: { colors: ['#2d7dd2', '#c8553d'], legend: 'right', axis: { format: '$#,##0' }, labels: true } },
  { title: 'Actual, smooth line, axis 10k to 20k', table: BUDGET, visual: 'category', style: 'smooth', bind: { x: ['month'], y: ['actual'] }, options: { colors: ['#6c4ab6'], legend: 'none', axis: { title: 'Actual ($)', format: '#,##0', min: 10_000, max: 20_000 }, labels: true } },
  { title: 'Cash steps, waterfall', table: STEPS, visual: 'category', style: 'waterfall', bind: { x: ['step'], y: ['change'] }, options: { colors: ['#0b6e4f', '#c8553d'], axis: { format: '$#,##0' }, labels: true } },
  { title: 'Complaints, pareto', table: CAUSES, visual: 'category', style: 'pareto', bind: { x: ['cause'], y: ['complaints'] }, options: { colors: ['#2d7dd2', '#f2a541'], legend: 'top', axis: { title: 'Complaints' } } },
  { title: 'Plan as bars, actual as a line', table: BUDGET, visual: 'category', style: 'mixed', bind: { x: ['month'], y: ['plan', 'actual'] }, options: { colors: ['#9bc1bc', '#c8553d'], legend: 'top', axis: { title: 'Spend', format: '$#,##0' } } },
  { title: 'Spend by team, doughnut', table: TEAMS, visual: 'part', style: 'doughnut', bind: { itemName: ['team'], value: ['spend'] }, options: { colors: BRAND, legend: 'right', axis: { format: '$#,##0' }, labels: true } },
  { title: 'Spend by team, pie without labels', table: TEAMS, visual: 'part', style: 'pie', bind: { itemName: ['team'], value: ['spend'] }, options: { colors: BRAND, legend: 'bottom', labels: false } },
  { title: 'Plan v actual, 100%', table: BUDGET, visual: 'category', style: 'percent', bind: { x: ['month'], y: ['plan', 'actual'] }, options: { colors: ['#0b6e4f', '#f2a541'], legend: 'top', labels: true } },
  { title: 'Skills, radar', table: SCORES, visual: 'category', style: 'radar', bind: { x: ['skill'], y: ['ann', 'bo'] }, options: { colors: ['#c8553d', '#2d7dd2'], legend: 'right' } },
];

/** The looks as widget results. */
function looks(): Shot[] {
  return LOOKS.map((look, index): Shot => ({
    name: `look-${String(index + 1).padStart(2, '0')}-${look.visual}-${look.style}`, drawn: `${look.visual}-${look.style}`,
    result: Json.parse({
      title: look.title, table: look.table, facts: resultFacts(look.table), source: { fn: 'database/shop.sample', run: 'run_shots', args: {} },
      visuals: [{ visual: look.visual, style: look.style, bind: look.bind, options: look.options }, { visual: 'table', style: 'table', bind: {} }],
      problems: [], controls: [], presets: [], actions: [], readOnly: false, summary: `${look.title}, ${String(look.table.rows.length)} rows`,
    }),
  }));
}

/** Sign in through the sign-in page. */
async function signIn(page: Page, base: string): Promise<void> {
  await page.goto(new URL('/sign-in', base).toString(), { waitUntil: 'networkidle0' });
  await page.waitForSelector('[data-testid="sign-in-form"]');
  await page.type('input[type="email"]', MOCK_ADMIN.email);
  await page.type('input[type="password"]', MOCK_ADMIN.password);
  await page.click('button[type="submit"]');
  await page.waitForFunction(() => location.pathname !== '/sign-in', { timeout: 20_000 });
}

/** Contact sheets of a folder's shots, a few per page, shot full-page. */
async function sheets(page: Page, dir: string, tag: string): Promise<void> {
  const files = readdirSync(dir).filter((file) => file.endsWith('.png')).sort();
  const PER = 12;
  for (let at = 0; at < files.length; at += PER) {
    const items = files.slice(at, at + PER).map((file) => `<figure><img src="${pathToFileURL(join(dir, file)).href}"><figcaption>${file.replace('.png', '')}</figcaption></figure>`).join('');
    const html = `<!doctype html><html><body style="margin:0;padding:8px;background:#888;font:12px sans-serif"><div style="display:grid;grid-template-columns:repeat(${tag.startsWith('phone') ? 6 : 3},1fr);gap:8px">${items}</div><style>figure{margin:0;background:#fff;padding:4px}img{width:100%;display:block}</style></body></html>`;
    const sheet = join(OUT, `sheet-${tag}-${String(at / PER + 1)}.html`);
    writeFileSync(sheet, html);
    await page.goto(pathToFileURL(sheet).href, { waitUntil: 'load' });
    await page.screenshot({ path: sheet.replace('.html', '.png'), fullPage: true });
    rmSync(sheet);
  }
}

const list = settings.FNLOOM_SHOTS_LOOKS ? looks() : shots();
if (!settings.FNLOOM_SHOTS_NO_BUILD) { await build({ root: web, logLevel: 'warn' }); await buildWidgetsClient(); }
const hubUrl = `http://127.0.0.1:${String(settings.FNLOOM_SHOTS_HUB_PORT)}`;
const webUrl = `http://127.0.0.1:${String(settings.FNLOOM_SHOTS_WEB_PORT)}`;
const chats: MockResultsChat[] = [{ title: TITLE, results: list.map((shot) => ({ fn: 'database/shop.sample', args: {}, result: shot.result })) }];
const hub = serveMockHub(settings.FNLOOM_SHOTS_HUB_PORT, { needsAdmin: false, notifyEvery: 0, logEvery: 0, chats });
const server = await preview({
  root: web, logLevel: 'warn',
  preview: { host: '127.0.0.1', port: settings.FNLOOM_SHOTS_WEB_PORT, strictPort: true, proxy: { '/api': { target: hubUrl, changeOrigin: true }, '/ws': { target: hubUrl.replace('http', 'ws'), ws: true } } },
});
const browser = await puppeteer.launch({ headless: true, args: ['--allow-file-access-from-files'] });
const problems: string[] = [];
try {
  rmSync(OUT, { recursive: true, force: true });
  for (const [viewport, size] of Object.entries(VIEWPORTS)) {
    const context = await browser.createBrowserContext();
    const page = await context.newPage();
    await page.evaluateOnNewDocument('globalThis.__name = (fn) => fn;');
    page.on('pageerror', (error) => { problems.push(`${viewport}: ${error instanceof Error ? error.message : String(error)}`); });
    await page.setViewport({ ...size, deviceScaleFactor: 1 });
    await signIn(page, webUrl);
    await page.goto(new URL('/chat', webUrl).toString(), { waitUntil: 'networkidle0' });
    await page.waitForSelector('[data-testid="session-row"]');
    const session = await page.evaluate((title) => [...document.querySelectorAll<HTMLElement>('[data-testid="session-row"]')].find((row) => row.textContent.includes(title))?.dataset['session'], TITLE);
    if (session === undefined) {
      const rows = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('[data-testid="session-row"]')].map((row) => row.textContent.trim().slice(0, 40)));
      throw new Error(`The mock has no "${TITLE}" chat (it lists ${JSON.stringify(rows)}).`);
    }
    for (const scheme of SCHEMES) {
      await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: scheme }, { name: 'prefers-reduced-motion', value: 'reduce' }]);
      await page.goto(new URL(`/chat/${session}`, webUrl).toString(), { waitUntil: 'networkidle0' });
      await page.waitForSelector('[data-testid="chart-visual"]', { timeout: 30_000 });
      const dir = join(OUT, `${viewport}-${scheme}`);
      mkdirSync(dir, { recursive: true });
      const views = await page.$$('[data-testid="result-view"]');
      for (const [index, view] of views.entries()) {
        const name = list[index]?.name ?? `result-${String(index)}`;
        await view.scrollIntoView();
        await page.waitForFunction((at) => {
          const chart = document.querySelectorAll('[data-testid="result-view"]')[at]?.querySelector('[data-testid="chart-visual"] svg, [data-testid="chart-visual"] canvas, [data-testid="chart-problem"]');
          return chart !== null && chart !== undefined;
        }, { timeout: 15_000 }, index).catch(() => { problems.push(`${viewport} ${scheme} ${name}: no chart drawn`); });
        await new Promise((resolve) => { setTimeout(resolve, 150); });
        const wide = await page.evaluate((at) => {
          const box = document.querySelectorAll<HTMLElement>('[data-testid="result-view"]')[at];
          const chart = box?.querySelector('[data-testid="chart-visual"]');
          return box !== undefined && chart !== null && chart !== undefined && chart.getBoundingClientRect().right > box.getBoundingClientRect().right + 1;
        }, index);
        if (wide) { problems.push(`${viewport} ${scheme} ${name}: the chart is wider than its frame`); }
        const drawn = await page.evaluate((at) => {
          const box = document.querySelectorAll<HTMLElement>('[data-testid="result-view"]')[at];
          const chart = box?.querySelector<HTMLElement>('[data-testid="chart-visual"]');
          return `${chart?.dataset['family'] ?? box?.dataset['visual'] ?? '?'}-${chart?.dataset['style'] ?? box?.dataset['style'] ?? '?'}`;
        }, index);
        if (drawn !== (list[index]?.drawn ?? name)) { problems.push(`${viewport} ${scheme} ${name}: drew ${drawn}`); }
        await view.screenshot({ path: join(dir, `${name}.png`) });
      }
      if (await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)) { problems.push(`${viewport} ${scheme}: the chat scrolls sideways`); }
      await sheets(page, dir, `${viewport}-${scheme}`);
    }
    await context.close();
  }
} finally {
  await browser.close();
  await server.close();
  await hub.stop();
}
console.info('charts.shots', { shots: list.length, out: OUT, problems });
process.exitCode = problems.length === 0 ? 0 : 1;
