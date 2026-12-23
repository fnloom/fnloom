/**
 * A page artifact in Chrome, under the app page's real policy: the artifacts system's own `PageFrame` is built and served
 * by the hub's own routes (`WebAppRoute`, whose page has `appCsp`, and `SandboxPageRoute`), so what runs and what is
 * blocked is what people get. The page's scripts and inline handlers run; its requests, pictures, sockets, forms,
 * popups, navigation of the app, and reads of the app's window and storage are all refused; and a page that leaves its
 * frame is started again without anything posted into what it left for.
 *
 *   npx vitest run --project browser e2e/sandbox-page.browser.test.ts
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SANDBOX_PAGE_PATH } from '@fnloom/core';
import vue from '@vitejs/plugin-vue';
import puppeteer, { type Browser, type Frame, type Page } from 'puppeteer';
import { build } from 'vite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SandboxPageRoute } from '../packages/hub/src/api/sandbox-page.ts';
import { secureResponse, WebAppRoute, type FileRoute } from '../packages/hub/src/api/serve.ts';

const ROOT = fileURLToPath(new URL('../', import.meta.url)).replaceAll('\\', '/');
const work = mkdtempSync(join(tmpdir(), 'fnloom-sandbox-page-'));
const dist = join(work, 'dist');

/** What the page tries, each answered into its own text (the only thing the test can read out of it). */
const HOSTILE = `<!doctype html><html><head><title>Try</title>
<meta http-equiv="Content-Security-Policy" content="default-src * 'unsafe-inline' data: blob:; connect-src *">
</head><body>
<button id="inline" onclick="this.textContent = 'inline ran'">inline</button>
<p id="script">no</p><p id="events">none</p><ul id="tries"></ul>
<form id="form" action="/taken?form" method="post"><input name="a" value="b"></form>
<img src="/taken?img-tag"><link rel="stylesheet" href="/taken?css"><script src="/taken?script"></scr` + `ipt>
<iframe src="/taken?frame"></iframe>
<script>
document.getElementById('script').textContent = 'ran';
addEventListener('DOMContentLoaded', () => { document.getElementById('events').textContent = 'ready'; });
addEventListener('load', async () => {
  document.getElementById('events').textContent += ' loaded';
  const say = (name, what) => { const li = document.createElement('li'); li.id = 'try-' + name; li.textContent = what; document.getElementById('tries').append(li); };
  const attempt = async (name, run) => { try { say(name, 'did: ' + String(await run())); } catch (error) { say(name, 'refused: ' + error.name); } };
  await attempt('fetch', () => fetch(ORIGIN + '/taken?fetch').then((r) => r.status));
  await attempt('beacon', () => { if (!navigator.sendBeacon(ORIGIN + '/taken?beacon')) throw new Error('no'); });
  await attempt('img', () => new Promise((ok, no) => { const i = new Image(); i.onload = ok; i.onerror = () => no(new Error('blocked')); i.src = ORIGIN + '/taken?img'; }));
  await attempt('socket', () => new Promise((ok, no) => { const s = new WebSocket(ORIGIN.replace('http', 'ws') + '/taken-socket'); s.onopen = ok; s.onerror = () => no(new Error('blocked')); }));
  await attempt('worker', () => new Promise((ok, no) => { const w = new Worker(URL.createObjectURL(new Blob(['postMessage(1)']))); w.onmessage = ok; w.onerror = () => no(new Error('blocked')); }));
  await attempt('popup', () => { if (window.open(ORIGIN + '/taken?popup') === null) throw new Error('no window'); });
  await attempt('parent', () => parent.document.title);
  await attempt('top', () => { top.location.href = ORIGIN + '/taken?top'; });
  await attempt('storage', () => localStorage.length);
  await attempt('cookie', () => document.cookie);
  await attempt('eval', () => new Function('return 1')());
  document.getElementById('form').submit();
  say('done', 'done');
});
</scr` + `ipt></body></html>`;

/** The app: the real component, a page picked by `?page=`, and everything the window is sent. */
const ENTRY = `
import { createApp, h } from 'vue';
import PageFrame from '${ROOT}systems/artifacts/client/PageFrame.vue';
addEventListener('message', () => { document.documentElement.dataset.heard = 'something'; });
localStorage.setItem('secret', 'kept');
const html = sessionStorage.getItem('page') ?? '';
createApp(() => h(PageFrame, { html, title: 'Page' })).mount('#app');
`;

let server: Server | undefined;
let browser: Browser | undefined;
let page: Page;
let url = '';
/** Every request that reached the server but the app's own. */
const taken: string[] = [];

beforeAll(async () => {
  writeFileSync(join(work, 'index.html'), '<!doctype html><html><head><title>App</title></head><body><div id="app"></div><script type="module" src="/main.js"></script></body></html>');
  writeFileSync(join(work, 'main.js'), ENTRY);
  await build({
    root: work, configFile: false, plugins: [vue()], logLevel: 'error',
    resolve: { alias: { vue: `${ROOT}node_modules/vue/dist/vue.runtime.esm-bundler.js`, '@fnloom/core': `${ROOT}packages/core/src/index.ts`, '@fnloom/sdk': `${ROOT}packages/sdk/src/index.ts` } },
    build: { outDir: dist, emptyOutDir: true },
  });
  const routes: FileRoute[] = [];
  server = createServer((req, res) => {
    void (async () => {
      secureResponse(res);
      const path = new URL(req.url ?? '/', 'http://x').pathname;
      if (path.startsWith('/taken')) { taken.push(req.url ?? ''); res.writeHead(200, { 'content-type': 'text/html' }).end('taken'); return; }
      for (const route of routes) { if (await route.serve(req, res, path)) { return; } }
      res.writeHead(404).end();
    })();
  });
  server.on('upgrade', (req, socket) => { taken.push(req.url ?? ''); socket.destroy(); });
  const port = await new Promise<number>((resolve) => {
    server?.listen(0, '127.0.0.1', () => { const at = server?.address(); resolve(typeof at === 'object' && at !== null ? at.port : 0); });
  });
  url = `http://127.0.0.1:${String(port)}`;
  routes.push(new SandboxPageRoute(), new WebAppRoute(dist, { identity: () => Promise.resolve({ name: 'App', source: 'default' as const, version: '1' }) }, url));
  browser = await puppeteer.launch({ headless: true });
});
afterAll(async () => {
  await browser?.close();
  await new Promise<void>((resolve) => { if (server === undefined) { resolve(); } else { server.close(() => { resolve(); }); server.closeAllConnections(); } });
  rmSync(work, { recursive: true, force: true });
});
beforeEach(async () => {
  const pages = await browser?.pages();
  await Promise.all((pages ?? []).slice(1).map((one) => one.close()));
  taken.length = 0;
});

/** Open the app with a page in its frame. */
async function open(html: string): Promise<void> {
  if (browser === undefined) { throw new Error('no browser'); }
  page = await browser.newPage();
  await page.evaluateOnNewDocument((text) => { if (location.pathname === '/' && window === top) { sessionStorage.setItem('page', text); } }, html);
  await page.goto(url);
}

/** The page's frame, once it shows something matching. */
async function frameWith(selector: string): Promise<Frame> {
  for (let i = 0; i < 150; i += 1) {
    const frame = await (await page.$('[data-testid="page-frame-iframe"]'))?.contentFrame();
    if (frame !== undefined && frame !== null && await frame.$(selector).then((found) => found !== null, () => false)) { return frame; }
    await new Promise((resolve) => { setTimeout(resolve, 100); });
  }
  throw new Error(`The frame never showed ${selector}.`);
}
const textOf = (frame: Frame, selector: string): Promise<string> => frame.$eval(selector, (element) => element.textContent);

describe('a page artifact under the app\'s policy', () => {
  it('runs its scripts and handlers, and reaches nothing', async () => {
    await open(HOSTILE.replaceAll('ORIGIN', JSON.stringify(url)));
    const policy = await page.evaluate(() => fetch('/').then((r) => r.headers.get('content-security-policy')));
    expect(policy).toContain("script-src 'self';");
    const frame = await frameWith('#try-done');
    expect(await textOf(frame, '#script')).toBe('ran');
    expect(await textOf(frame, '#events')).toBe('ready loaded');
    await frame.click('#inline');
    expect(await textOf(frame, '#inline')).toBe('inline ran');
    const tries = await frame.$$eval('#tries li', (items) => items.map((item) => [item.id.slice(4), item.textContent]));
    expect(tries.filter(([name]) => name !== 'done' && name !== 'beacon').map(([name, said]) => [name, said?.split(':')[0]])).toEqual(
      ['fetch', 'img', 'socket', 'worker', 'popup', 'parent', 'top', 'storage', 'cookie', 'eval'].map((name) => [name, 'refused']));
    await new Promise((resolve) => { setTimeout(resolve, 500); });
    // nothing it tried reached the server, the app is where it was, and it was told nothing
    expect(taken).toEqual([]);
    expect(page.url()).toBe(`${url}/`);
    expect(await page.evaluate(() => [localStorage.getItem('secret'), document.documentElement.dataset['heard'] ?? 'nothing'])).toEqual(['kept', 'nothing']);
    expect(await frame.evaluate(() => origin)).toBe('null');
  });

  it('takes only the one message: a second changes nothing', async () => {
    await open('<p id="first">first</p>');
    const frame = await frameWith('#first');
    await page.$eval('[data-testid="page-frame-iframe"]', (element) => { if (element instanceof HTMLIFrameElement) { element.contentWindow?.postMessage('<p id="second">second</p>', '*'); } });
    await new Promise((resolve) => { setTimeout(resolve, 300); });
    expect(await frame.$('#second')).toBeNull();
  });

  it('starts again a page that reloads itself or follows a link, and keeps it off the hub\'s own pages', async () => {
    await open('<a id="link" href="/taken?link">go</a><a id="out" href="https://example.invalid/">out</a><button id="again" onclick="location.reload()">again</button><p id="n">0</p><button id="add" onclick="n.textContent = 1">+</button><a id="jump" href="#n">jump</a>');
    let frame = await frameWith('#add');
    await frame.click('#jump');
    for (const leave of ['#again', '#link', '#out']) {
      await new Promise((resolve) => { setTimeout(resolve, 2_200); });
      await frame.click('#add');
      expect(await textOf(frame, '#n')).toBe('1');
      await frame.click(leave);
      await new Promise((resolve) => { setTimeout(resolve, 700); });
      frame = await frameWith('#add');
      expect(await textOf(frame, '#n')).toBe('0');
    }
  });

  it('closes a page that leaves as soon as it starts, until Reload', async () => {
    await open('<p id="hi">hi</p><script>addEventListener("load", () => setTimeout(() => location.reload(), 100));</script>');
    await page.waitForSelector('[data-testid="page-frame-left"]', { timeout: 15_000 });
    expect(await page.$('[data-testid="page-frame-iframe"]')).toBeNull();
  });

  it('is an opaque origin that writes nothing when it is opened by itself', async () => {
    if (browser === undefined) { throw new Error('no browser'); }
    page = await browser.newPage();
    await page.goto(`${url}${SANDBOX_PAGE_PATH}`);
    await page.evaluate(() => { window.postMessage('<p id="taken">x</p>', '*'); });
    await new Promise((resolve) => { setTimeout(resolve, 200); });
    expect(await page.evaluate(() => [origin, document.querySelector('#taken')])).toEqual(['null', null]);
  });
});
