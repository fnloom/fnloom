/**
 * `npm run preview:machines -w @fnloom/system-fs`: the Machines page in the web app, on the mock hub, with metrics
 * drawn from a seeded store, shot at phone (390px) and desktop (1280px) widths in light and dark into
 * `client/preview/shots/`, checking the web app's layout rules (no sideways page scroll, no overlapping controls).
 *
 * It seeds a SQLite store (in a temp folder) with 90 days of a made-up machine through the real round robin, reads
 * it back through fs's real `MachineMetrics` for each `fs/metrics_*` read the page makes, builds fs's client bundle,
 * and serves the app (Vite) and the mock hub on ports of their own (`FS_PREVIEW_WEB_PORT`, `FS_PREVIEW_HUB_PORT`).
 * `FS_PREVIEW_KEEP=true` leaves them running to look at by hand (sign in as admin@harness.test / harness-admin-1).
 *
 * The Files tab is shot too, over the fake machine of its tests (`machines/files/fakes.ts`): a folder, code with a
 * comment thread, a picture being marked up, the Changes view and History. `FS_PREVIEW_ONLY=files` (or `metrics`)
 * shoots one tab. `FS_PREVIEW_ONLY=open` shoots "Open in files": the Files page (`/s/fs/files`), a file opened from a
 * path the way fs/read names it with its lines marked, and the mock chat's edit card with its link, followed (fs's
 * client is built into `systems/fs/dist/client` too, where the mock hub serves the chat's renderers from).
 * `FS_PREVIEW_SHOTS` writes the shots somewhere else.
 */
import { mkdir, rm } from 'node:fs/promises';
import { readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { env } from '@ayepi/env';
import { InstanceName, Json, ReadFnArgs, SystemPageView, type PageInstance } from '@fnloom/core';
import { encodeValue } from '@fnloom/sdk';
import { buildClient } from '@fnloom/sdk/build';
import { testStore } from '@fnloom/sdk/server/testing';
import vue from '@vitejs/plugin-vue';
import puppeteer, { type Page } from 'puppeteer';
import { createServer } from 'vite';
import { z } from 'zod';
import type * as MockHubModule from '../../../../packages/web/e2e/mockHub.ts';
import { layoutProblems } from '../../../../packages/web/e2e/harness.ts';
import { FILES_PAGE } from '../../shared/files-page.ts';
import { MACHINES_PAGE, MachineNow, MetricsList, MetricsRead, TopProcesses, type MachineSampleValue } from '../../shared/metrics.ts';
import { metricValues } from '../../server/metrics/collector.ts';
import { MachineMetrics, metricMeta } from '../../server/metrics/index.ts';
import { RoundRobin } from '../../server/metrics/rrd.ts';
import { FakeOs, FakeTimers } from '../../server/metrics/testing.ts';
import { fsMigrations } from '../../server/snapshots.ts';
import { FakeFilesApi, LOGO_URL } from '../machines/files/fakes.ts';

const settings = env({
  FS_PREVIEW_WEB_PORT: z.number().int().min(1).default(4742),
  FS_PREVIEW_HUB_PORT: z.number().int().min(1).default(4743),
  FS_PREVIEW_HEADLESS: z.boolean().default(true),
  FS_PREVIEW_KEEP: z.boolean().default(false),
  /** Shoot only one tab's scenes. */
  FS_PREVIEW_ONLY: z.enum(['all', 'metrics', 'files', 'open']).default('all'),
  /** Where the shots go (`client/preview/shots` when empty). */
  FS_PREVIEW_SHOTS: z.string().default(''),
}).parse();
const here = fileURLToPath(new URL('.', import.meta.url));
const shots = settings.FS_PREVIEW_SHOTS === '' ? join(here, 'shots') : settings.FS_PREVIEW_SHOTS;
const cache = join(tmpdir(), 'harness-fs-preview-machines');
const web = fileURLToPath(new URL('../../../../packages/web/', import.meta.url));
const NOW = Date.now();

// the mock hub imports the web app's own .vue fakes, which tsx can't load: Vite's SSR loader reads it instead
const loader = await createServer({ root: web, configFile: false, plugins: [vue()], logLevel: 'warn', appType: 'custom', server: { middlewareMode: true, hmr: false } });
/** Whether what ssrLoadModule gave (untyped) is the mock hub's module: it exports what this script uses. */
function isMockHub(loaded: Record<string, unknown>): loaded is typeof MockHubModule {
  return typeof loaded['serveMockHub'] === 'function' && typeof loaded['MOCK_ADMIN'] === 'object';
}
const loaded: Record<string, unknown> = await loader.ssrLoadModule(fileURLToPath(new URL('../../../../packages/web/e2e/mockHub.ts', import.meta.url)));
if (!isMockHub(loaded)) { throw new Error('packages/web/e2e/mockHub.ts no longer exports serveMockHub and MOCK_ADMIN'); }
const { MOCK_ADMIN, serveMockHub } = loaded;
const DAY = 86_400_000;

/** A seeded random number in [0, 1). */
function seeded(seed: number): () => number {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; };
}

/** A made-up workstation's sample at `t`: busy in working hours, a GPU job in the evenings, a backup at night. */
function sampleAt(t: number, rand: () => number): MachineSampleValue {
  const hour = new Date(t).getHours() + new Date(t).getMinutes() / 60;
  const work = hour > 9 && hour < 18 ? 1 : 0.25;
  const evening = hour > 19 && hour < 23 ? 1 : 0;
  const cores = Array.from({ length: 16 }, (_, i) => Math.min(100, Math.max(0, work * (25 + 30 * Math.sin(t / 3.6e6 + i)) + rand() * 25 + (i < 4 ? evening * 30 : 0))));
  const total = cores.reduce((a, b) => a + b, 0) / cores.length;
  const night = hour > 2 && hour < 3 ? 1 : 0;
  return {
    at: new Date(t),
    cpu: { total, cores },
    memory: { used: 28e9 + work * 14e9 + rand() * 3e9, total: 64 * 2 ** 30 },
    drives: [{ name: 'C:', total: 2e12, free: 6.1e11 - (t % DAY) / DAY * 1e9 }, { name: 'D:', total: 4e12, free: 3.1e11 }],
    network: [
      { adapter: 'Realtek PCIe 2.5GbE Family Controller', rx: (work * 4e5 + rand() * 2e5) * (1 + night * 20), tx: work * 8e4 + rand() * 4e4 + night * 6e6 },
      { adapter: 'Intel(R) Wi-Fi 6E AX211 160MHz', rx: rand() * 2e4, tx: rand() * 5e3 },
    ],
    disk: { read: work * 6e6 + rand() * 3e6 + night * 9e7, write: work * 3e6 + rand() * 2e6 + night * 4e7 },
    gpus: [{ index: 0, name: 'NVIDIA GeForce RTX 4080', source: 'nvidia', use: Math.min(100, evening * 70 + rand() * 12 + work * 8), memUsed: 3e9 + evening * 9e9, memTotal: 16 * 2 ** 30, temp: 38 + evening * 30 + rand() * 4, power: 22 + evening * 220 + rand() * 15 }],
    processes: 300 + Math.round(rand() * 40),
  };
}

/** Seed a store with 90 days at 10 minutes, the last 2 days at a minute and the last hour at 5 seconds. */
async function seed(): Promise<Awaited<ReturnType<typeof testStore>>> {
  await rm(cache, { recursive: true, force: true });
  await mkdir(cache, { recursive: true });
  const store = await testStore(fsMigrations, { dir: cache });
  const rr = new RoundRobin();
  const rand = seeded(7);
  const times: number[] = [];
  for (let t = NOW - 90 * DAY; t < NOW - 2 * DAY; t += 10 * 60_000) { times.push(t); }
  for (let t = NOW - 2 * DAY; t < NOW - 3_600_000; t += 60_000) { times.push(t); }
  for (let t = NOW - 3_600_000; t <= NOW; t += 5_000) { times.push(t); }
  // a day the machine was off, to show a gap
  const off = (t: number) => t > NOW - 12 * DAY && t < NOW - 11 * DAY;
  for (const [i, t] of times.entries()) {
    if (!off(t)) { rr.record(t, metricValues(sampleAt(t, rand)), metricMeta); }
    if (i % 2_000 === 0) { await rr.sync(store.store); }
  }
  await rr.sync(store.store);
  return store;
}

/** The busiest processes of the made-up machine. */
function processes() {
  const rows = [['node', 4120, 182, 1.2e9], ['chrome', 9001, 46, 3.4e9], ['Code', 5520, 31, 1.9e9], ['blender', 7788, 120, 6.1e9], ['postgres', 3010, 12, 8.4e8], ['explorer', 1200, 3, 2.1e8], ['Teams', 6610, 9, 9.8e8], ['MsMpEng', 4400, 6, 3.3e8]] as const;
  const list = rows.map(([name, pid, cpu, memory]) => ({ pid, name, cpu, memory }));
  return { at: new Date(NOW), count: 318, byCpu: [...list].sort((a, b) => b.cpu - a.cpu), byMemory: [...list].sort((a, b) => b.memory - a.memory) };
}

const store = await seed();
const os = new FakeOs('win32');
const metrics = new MachineMetrics({ os, now: () => Date.now(), timers: new FakeTimers({ now: NOW }) });
metrics.attach(store.store);
metrics.configure({ record: true });
const latest = sampleAt(NOW, seeded(11));

/** The fs reads the page makes, answered from the seeded store on `studio`; `nas` doesn't record. */
async function read(args: ReadFnArgs): Promise<Json | undefined> {
  if (!args.fn.startsWith('fs/')) { return undefined; }
  const on = args.on ?? 'studio';
  const machine = { ...metrics.collector.info(), hostname: on, cpuModel: 'AMD Ryzen 9 7950X 16-Core Processor', cores: 16, memory: 64 * 2 ** 30, uptime: (4 * DAY + 5 * 3_600_000) / 1000 };
  const recording = on === 'studio';
  switch (args.fn) {
    case 'fs/metrics_list': {
      const list = recording ? await metrics.list() : { recording: false, machine, syncEvery: 60_000, metrics: [] };
      return Json.parse(encodeValue(MetricsList, { ...list, machine }));
    }
    case 'fs/metrics_read': {
      if (!recording) { return Json.parse(encodeValue(MetricsRead, { step: 60, from: new Date(NOW - DAY), to: new Date(NOW), series: new Map() })); }
      const asked = z.object({ metrics: z.array(z.string()), last: z.string().optional() }).parse(args.args);
      return Json.parse(encodeValue(MetricsRead, await metrics.read(asked)));
    }
    case 'fs/machine_now': return Json.parse(encodeValue(MachineNow, { recording, machine, sample: recording ? latest : null, recent: [] }));
    case 'fs/processes': return Json.parse(encodeValue(TopProcesses, processes()));
    default: return undefined;
  }
}

/** The Files tab's reads, answered from the fake machine of its tests; keyed by fn and args whatever their order. */
const fileAnswers = new Map<string, Json>();
const canon = (fn: string, args: Json): string => JSON.stringify([fn, Object.entries(z.record(z.string(), Json).catch({}).parse(args)).sort(([a], [b]) => a.localeCompare(b))]);
async function seedFiles(): Promise<void> {
  const files = new FakeFilesApi();
  const put = async (fn: string, args: Record<string, Json>, answer: Promise<unknown>) => { fileAnswers.set(canon(`fs/${fn}`, args), Json.parse(JSON.parse(JSON.stringify(await answer)))); };
  for (const path of ['', 'app', 'app/src', 'app/assets', 'app/data', 'app/docs']) { await put('files_folder', { path }, files.folder(path)); }
  for (const path of ['app/src/main.ts', 'app/assets/logo.png', 'app/README.md']) {
    await put('comments', { path, status: 'all', limit: 200 }, files.comments(path));
    await put('git_diff', { path }, files.diff(path));
  }
  await put('git_diff', { path: 'app/src/cart.ts' }, files.diff('app/src/cart.ts'));
  await put('files_file', { path: 'app/src/main.ts' }, files.file('app/src/main.ts'));
  // the picture as an SVG drawn from its text, since the mock hub has no download of a machine's file
  const logo = await files.file('app/assets/logo.png');
  await put('files_file', { path: 'app/assets/logo.png' }, Promise.resolve({ ...logo, kind: 'svg', mime: 'image/svg+xml', text: decodeURIComponent(LOGO_URL.slice(LOGO_URL.indexOf(',') + 1)) }));
  // "Open in files": a path as fs/read names it, absolute inside the root; the mock chat's edit (a file this machine
  // doesn't have) stands in as main.ts
  await put('files_locate', { path: '/work/app/src/main.ts' }, files.locate('/work/app/src/main.ts'));
  await put('files_locate', { path: 'packages/web/src/app/routes.ts' }, files.locate('src/main.ts'));
  await put('git_status', {}, files.status());
  const history = await files.history();
  await put('git_history', { root: 'app', skip: 0, limit: 50 }, Promise.resolve(history));
  for (const commit of [...history.commits, ...history.incoming]) { await put('git_commit', { root: 'app', rev: commit.hash }, files.commit('app', commit.hash)); }
}
await seedFiles();

// fs's client, as the hub would serve it
const bundle = join(cache, 'client');
await buildClient({ entry: fileURLToPath(new URL('../index.ts', import.meta.url)), outDir: bundle });
const clients = Object.fromEntries(readdirSync(bundle).map((name) => [`fs-machines/${name}`, join(bundle, name)]));
// the chat's renderers (the edit card's diff) come from the build the mock hub serves for chats
if (settings.FS_PREVIEW_ONLY === 'open' || settings.FS_PREVIEW_ONLY === 'all') {
  await buildClient({ entry: fileURLToPath(new URL('../index.ts', import.meta.url)), outDir: fileURLToPath(new URL('../../dist/client/', import.meta.url)) });
}
const page = SystemPageView.parse({
  segment: MACHINES_PAGE, title: 'Machines', icon: 'monitor', nav: 'main', access: 'everyone', component: 'MachinesPage', system: 'fs',
  client: { url: '/api/mock-clients/fs-machines/index.js', hash: 'preview-machines' },
});
const filesPage = SystemPageView.parse({
  segment: FILES_PAGE, title: 'Files', icon: 'folder', nav: 'main', access: 'everyone', component: 'FilesPage', system: 'fs',
  client: { url: '/api/mock-clients/fs-machines/index.js', hash: 'preview-machines' },
});
const instances: PageInstance[] = [
  { instance: InstanceName.parse('nas'), description: 'The basement NAS', online: true, version: '0.2.0' },
  { instance: InstanceName.parse('studio'), description: 'The studio workstation', online: true, version: '0.2.0' },
  { instance: InstanceName.parse('laptop'), description: '', online: false, version: '0.2.0' },
];
// the page's reads are async; the mock answers synchronously, so each is worked out before it is asked
const answers = new Map<string, Json | undefined>();
const keyOf = (args: ReadFnArgs) => JSON.stringify([args.fn, args.on, args.args]);
for (const on of ['nas', 'studio']) {
  for (const fn of ['fs/metrics_list', 'fs/machine_now', 'fs/processes']) {
    for (const args of [{}, { watch: true }]) {
      const asked = ReadFnArgs.parse({ fn, args, on });
      answers.set(keyOf(asked), await read(asked));
    }
  }
  for (const last of ['1h', '6h', '1d', '7d', '30d', '1y']) {
    const asked = ReadFnArgs.parse({ fn: 'fs/metrics_read', args: { metrics: ['cpu', 'cpu.*', 'memory', 'net.*', 'disk.*', 'gpu.*', 'drive.*'], last }, on });
    answers.set(keyOf(asked), await read(asked));
  }
}
const hub = serveMockHub(settings.FS_PREVIEW_HUB_PORT, {
  needsAdmin: false, notifyEvery: 0, logEvery: 0,
  pages: {
    pages: [filesPage, page], instances: { fs: instances }, clients,
    // machine_now's `since` changes each poll: it is answered as the first one was
    read: (args) => answers.get(keyOf(args)) ?? fileAnswers.get(canon(args.fn, args.args)) ?? (args.fn === 'fs/machine_now' ? answers.get(keyOf({ ...args, args: { watch: true } })) : undefined),
  },
});
const hubUrl = `http://127.0.0.1:${String(settings.FS_PREVIEW_HUB_PORT)}`;
const proxy = Object.fromEntries(['/api', '/_files', '/clients', '/manifest.webmanifest'].map((path) => [path, { target: hubUrl, changeOrigin: true }]));
const server = await createServer({
  root: web, configFile: false, plugins: [vue()], logLevel: 'warn', resolve: { dedupe: ['vue', 'zod'] },
  server: { host: '127.0.0.1', port: settings.FS_PREVIEW_WEB_PORT, strictPort: true, proxy: { ...proxy, '/ws': { target: hubUrl.replace('http', 'ws'), ws: true } } },
});
await server.listen();
const base = `http://127.0.0.1:${String(settings.FS_PREVIEW_WEB_PORT)}`;
console.info('preview.machines.serving', { web: base, admin: MOCK_ADMIN.email });

/** Sign in through the sign-in page, then open the Machines page and wait for what `ready` names. */
async function open(page_: Page, path: string, ready = '[data-testid="card-cpu"] canvas'): Promise<void> {
  await page_.goto(`${base}/sign-in`, { waitUntil: 'networkidle0' });
  // the browser keeps the sign-in after the first page
  if (await page_.$('input[type="email"]') !== null) {
    await page_.type('input[type="email"]', MOCK_ADMIN.email);
    await page_.type('input[type="password"]', MOCK_ADMIN.password);
    await page_.click('button[type="submit"]');
    await page_.waitForFunction(() => location.pathname !== '/sign-in', { timeout: 30_000 });
  }
  await page_.goto(`${base}${path}`, { waitUntil: 'networkidle0' });
  await page_.waitForSelector(ready, { timeout: 60_000 });
  // the charts draw on their next frame
  await new Promise((resolve) => { setTimeout(resolve, 1_500); });
}

/** Click the first of `selector` whose text is `label`. */
async function press(tab: Page, selector: string, label: string): Promise<void> {
  for (const button of await tab.$$(selector)) {
    if ((await button.evaluate((el) => el.textContent.trim())) === label) { await button.click(); return; }
  }
  throw new Error(`no "${label}" in ${selector}`);
}

/** The Files tab's scenes: where each starts, what is done before its shot, and what it waits for first. */
const FILES = '/s/fs/machines?on=studio&tab=files';
const FILE_SCENES: ReadonlyArray<{ name: string; path: string; ready: string; act?: (tab: Page) => Promise<void> }> = [
  { name: 'files-folder', path: `${FILES}&dir=app`, ready: '.folder .entry' },
  { name: 'files-code-thread', path: `${FILES}&dir=app/src&open=app/src/main.ts`, ready: '.thread-row [data-comment]' },
  {
    name: 'files-image-markup', path: `${FILES}&dir=app/assets&open=app/assets/logo.png`, ready: '.image .stage img',
    act: async (tab) => {
      await press(tab, '.image .tools button', 'Mark an area');
      await tab.waitForSelector('canvas.ink');
      const box = await (await tab.$('canvas.ink'))?.boundingBox();
      if (box === null || box === undefined) { throw new Error('no canvas to draw on'); }
      // a loop around the title bars
      const loop = [[0.5, 0.25], [0.7, 0.22], [0.88, 0.3], [0.9, 0.55], [0.8, 0.7], [0.6, 0.72], [0.5, 0.6], [0.5, 0.25]] as const;
      await tab.mouse.move(box.x + box.width * loop[0][0], box.y + box.height * loop[0][1]);
      await tab.mouse.down();
      for (const [fx, fy] of loop.slice(1)) { await tab.mouse.move(box.x + box.width * fx, box.y + box.height * fy, { steps: 8 }); }
      await tab.mouse.up();
      await tab.type('.image .composer textarea', 'Give the title more room: shrink the circle a little.');
    },
  },
  { name: 'files-changes', path: `${FILES}&fview=changes`, ready: '.changes .file', act: async (tab) => { await tab.click('.changes .file'); await tab.waitForSelector('.changes .patch'); } },
  {
    name: 'files-history', path: `${FILES}&fview=history&dir=app`, ready: '.history .commit',
    act: async (tab) => { const rows = await tab.$$('.history .commit'); await rows[1]?.click(); await tab.waitForSelector('.history .shown .files'); },
  },
];

/** "Open in files": the Files page, a file opened from a path as fs/read names it, and the chat's edit card and its link. */
const openChat = async (tab: Page): Promise<void> => {
  for (const row of await tab.$$('[data-testid="session-row"] .open')) {
    if ((await row.evaluate((el) => el.textContent)).includes('Refactor the router')) { await row.click(); break; }
  }
  await tab.waitForSelector('[data-attachment="fs/diff"] [data-testid="open-in-files"]', { timeout: 30_000 });
  // the card opened, so its diff shows under the one header
  if (await tab.$('[data-attachment="fs/diff"][data-fold="collapsed"]') !== null) {
    await tab.click('[data-attachment="fs/diff"] [data-testid="attachment-toggle"]');
    await tab.waitForSelector('[data-attachment="fs/diff"] .body', { timeout: 10_000 });
  }
  await tab.$eval('[data-attachment="fs/diff"]', (el) => { el.scrollIntoView({ block: 'center' }); });
};
const OPEN_SCENES: ReadonlyArray<{ name: string; path: string; ready: string; act?: (tab: Page) => Promise<void> }> = [
  { name: 'open-files-page', path: `/s/fs/${FILES_PAGE}?on=studio&dir=app`, ready: '.folder .entry' },
  { name: 'open-files-jump', path: `/s/fs/${FILES_PAGE}?on=studio&find=${encodeURIComponent('/work/app/src/main.ts')}&line=6-7`, ready: '.code .line.goto' },
  { name: 'open-chat-card', path: '/chat', ready: '[data-testid="session-row"] .open', act: openChat },
  {
    name: 'open-chat-jump', path: '/chat', ready: '[data-testid="session-row"] .open',
    act: async (tab) => {
      await openChat(tab);
      await tab.click('[data-attachment="fs/diff"] [data-testid="open-in-files"]');
      await tab.waitForSelector('.code .line.goto', { timeout: 30_000 });
    },
  },
];

const browser = await puppeteer.launch({ headless: settings.FS_PREVIEW_HEADLESS });
let failed = 0;
const written: string[] = [];
await mkdir(shots, { recursive: true });
try {
  const views = [{ name: 'phone', width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true }, { name: 'desktop', width: 1280, height: 900, deviceScaleFactor: 1, isMobile: false, hasTouch: false }] as const;
  for (const view of views) {
    for (const theme of ['light', 'dark'] as const) {
      const metricScenes = [['day', '/s/fs/machines?on=studio'], ['hour', '/s/fs/machines?on=studio&range=1h'], ['off', '/s/fs/machines?on=nas']] as const;
      const only = settings.FS_PREVIEW_ONLY;
      const scenes = [
        ...(only === 'all' || only === 'metrics' ? metricScenes.map(([name, path]) => ({ name, path, ready: undefined, act: undefined })) : []),
        ...(only === 'all' || only === 'files' ? FILE_SCENES : []),
        ...(only === 'all' || only === 'open' ? OPEN_SCENES : []),
      ];
      for (const { name, path, ready, act } of scenes) {
        const tab = await browser.newPage();
        await tab.evaluateOnNewDocument('globalThis.__name = (fn) => fn;');
        await tab.setViewport({ width: view.width, height: view.height, deviceScaleFactor: view.deviceScaleFactor, isMobile: view.isMobile, hasTouch: view.hasTouch });
        await tab.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: theme }]);
        if (name === 'off') {
          await open(tab, '/s/fs/machines?on=studio');
          await tab.goto(`${base}${path}`, { waitUntil: 'networkidle0' });
          await tab.waitForSelector('[data-testid="metrics-off"]', { timeout: 30_000 });
        } else {
          await open(tab, path, ready);
          await act?.(tab);
          await new Promise((resolve) => { setTimeout(resolve, 800); });
        }
        const problems = (await layoutProblems(tab)).map((p) => `${p.rule}: ${p.detail}`);
        // the app scrolls inside its own frame, so a whole-page shot needs a window as tall as what scrolls there
        const tall = await tab.evaluate(() => Math.max(document.documentElement.scrollHeight, ...[...document.querySelectorAll('*')].map((el) => (el.scrollHeight > el.clientHeight + 4 ? el.scrollHeight + el.getBoundingClientRect().top : 0))));
        await tab.setViewport({ width: view.width, height: Math.ceil(tall), deviceScaleFactor: view.deviceScaleFactor, isMobile: view.isMobile, hasTouch: view.hasTouch });
        await new Promise((resolve) => { setTimeout(resolve, 1_500); });
        const file = join(shots, `${name.startsWith('files-') || name.startsWith('open-') ? name : `machines-${name}`}-${view.name}-${theme}.png`);
        await tab.screenshot({ path: file, fullPage: true });
        written.push(file);
        if (problems.length > 0) { failed += 1; }
        console.info(problems.length > 0 ? 'preview.failed' : 'preview.passed', { shot: file, problems });
        await tab.close();
      }
    }
  }
} finally {
  await browser.close();
  if (!settings.FS_PREVIEW_KEEP) {
    await server.close();
    await hub.stop();
    await loader.close();
    await metrics.stop();
    await store.close();
  }
}
console.info('preview.machines.shots', { written });
process.exitCode = failed === 0 ? 0 : 1;
