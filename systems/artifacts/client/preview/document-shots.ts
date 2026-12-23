/**
 * `npm run preview:documents -w @fnloom/system-artifacts`: shoot a document as the app shows it (the Artifacts page's
 * View and Pages, the chat's card) at phone and desktop sizes, light and dark, into `client/preview/shots/` (or
 * `ARTIFACTS_PREVIEW_SHOTS`), under the hub's own content security policy, and check what only a browser can: the frame
 * is as tall as its page, live parts stand on their places and can be used, links go where they say, a hostile document
 * runs and loads nothing, and the text shown first gives way without the page around it moving. Says how long a long
 * document takes to show. Exits non-zero on any problem.
 */
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { env } from '@ayepi/env';
import vue from '@vitejs/plugin-vue';
import puppeteer, { type Page } from 'puppeteer';
import { createServer, type Plugin } from 'vite';
import { z } from 'zod';
import { layoutProblems, THEMES, VIEWPORTS, type Theme } from '../../../../packages/web/e2e/harness.ts';
import { toLiveHtml } from '../../server/markdown/html.ts';
import { parseDoc } from '../../server/markdown/parse.ts';
import { makeFile, type Outside } from '../../server/pipeline.ts';
import { STYLED } from './documents.ts';

const previewEnv = env({
  /** The port the preview is served on while shooting. */
  ARTIFACTS_PREVIEW_PORT: z.number().int().min(1).default(4384),
  ARTIFACTS_PREVIEW_HEADLESS: z.boolean().default(true),
  /** Where the shots go (default `client/preview/shots/`). */
  ARTIFACTS_PREVIEW_SHOTS: z.string().default(''),
});
const settings = previewEnv.parse();
const root = fileURLToPath(new URL('.', import.meta.url));
const shots = settings.ARTIFACTS_PREVIEW_SHOTS === '' ? fileURLToPath(new URL('./shots/', import.meta.url)) : `${resolve(settings.ARTIFACTS_PREVIEW_SHOTS)}/`;
const host = `127.0.0.1:${String(settings.ARTIFACTS_PREVIEW_PORT)}`;
const origin = `http://${host}`;
const FRAME = '[data-testid="document-frame"]';
const READY = '[data-testid="document-view"][data-ready="true"]';
/** The policy the hub serves the app under (`appCsp`), which a frame's page is held to as well. */
const APP_POLICY = [
  'default-src \'self\'', 'script-src \'self\'', 'object-src \'none\'', 'base-uri \'none\'', 'frame-ancestors \'none\'', 'form-action \'self\'', 'img-src \'self\' data: blob: https:',
  'style-src \'self\' \'unsafe-inline\'', 'font-src \'self\' data:', 'worker-src \'self\' blob:', 'media-src \'self\' blob: data:', `connect-src 'self' ws://${host}`,
].join('; ');
let failed = 0;
let hits: string[] = [];

/** Say whether something holds, and count it when it doesn't. */
function check(what: string, ok: boolean, more: Record<string, unknown> = {}): void {
  if (!ok) { failed += 1; }
  console[ok ? 'info' : 'error']('preview.document', { what, ok, ...more });
}

const outside: Outside = {
  browserMermaid: () => Promise.resolve(undefined), widget: () => Promise.resolve({ problem: 'live in the app' }),
  resource: async (uri) => ({ bytes: new Uint8Array(await (await fetch(`${origin}/pictures/${uri.split('/').at(-1) ?? ''}`)).arrayBuffer()), mime: 'image/svg+xml' }),
};
const drawPage = (page: number) => makeFile({ kind: 'document', title: 'Preview', source: STYLED, format: 'png', page, width: 1024 }, outside);
const Asked = z.object({ fn: z.string(), args: z.object({ source: z.string().default(''), have: z.array(z.string()).default([]), page: z.number().default(1) }) });

/** What the hub answers a read with: a document written, or one of its pages drawn. */
async function answer({ fn, args }: z.infer<typeof Asked>): Promise<unknown> {
  if (fn === 'artifacts/render') {
    const made = await drawPage(args.page);
    return 'problem' in made ? made : { images: [{ uri: `hub://resources/page-${String(args.page)}`, page: args.page, width: made.width, height: made.height }], pages: made.pages };
  }
  const doc = parseDoc(args.source);
  const { html, fonts } = toLiveHtml(doc.tree, doc.front, 'Preview');
  return { html, fonts: fonts.map(({ name, css }) => (args.have.includes(name) ? { name } : { name, css })) };
}

/** The hub's side of the preview server, which also counts what the hostile document asks for. */
const hub: Plugin = {
  name: 'artifacts-preview-hub',
  configureServer(server) {
    server.middlewares.use((request, response, next) => {
      const url = request.url ?? '';
      const drawn = /^\/preview-page\/(\d+)/.exec(url)?.[1];
      const work = async (): Promise<void> => {
        if (url.startsWith('/hit')) {
          hits.push(url);
          response.end();
        } else if (drawn !== undefined) {
          const made = await drawPage(Number(drawn));
          response.setHeader('content-type', 'image/png');
          response.end('problem' in made ? '' : made.bytes);
        } else if (url === '/preview-read') {
          const chunks: Uint8Array[] = [];
          for await (const chunk of request) { if (chunk instanceof Uint8Array) { chunks.push(chunk); } }
          response.setHeader('content-type', 'application/json');
          response.end(JSON.stringify(await answer(Asked.parse(JSON.parse(Buffer.concat(chunks).toString('utf8'))))));
        } else {
          next();
        }
      };
      work().catch(next);
    });
  },
};

await mkdir(shots, { recursive: true });
const server = await createServer({
  root, configFile: false, plugins: [vue(), hub], logLevel: 'warn',
  server: { host: '127.0.0.1', port: settings.ARTIFACTS_PREVIEW_PORT, strictPort: true, headers: { 'content-security-policy': APP_POLICY } },
});
await server.listen();
const browser = await puppeteer.launch({ headless: settings.ARTIFACTS_PREVIEW_HEADLESS });

async function open(view: string, size: 'phone' | 'desktop', theme: Theme, ready = READY): Promise<Page> {
  const page = await browser.newPage();
  page.on('pageerror', (error) => { check('no page error', false, { view, message: error instanceof Error ? error.message : String(error) }); });
  // tsx keeps function names with a `__name` helper, which code passed to page.evaluate would call in the browser
  await page.evaluateOnNewDocument('globalThis.__name = (fn) => fn;');
  await page.setViewport(VIEWPORTS[size]);
  await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: theme }]);
  // the first load waits for Vite to bundle the page's dependencies
  await page.goto(`${origin}/?view=${view}`, { waitUntil: 'domcontentloaded', timeout: 180_000 });
  await page.waitForSelector(ready, { timeout: 180_000 });
  return page;
}
const settle = (ms: number) => new Promise((done) => { setTimeout(done, ms); });

/** The document's frame and the parts over it, measured in the browser. */
const measured = (page: Page) => page.evaluate(() => {
  const frame = document.querySelector<HTMLIFrameElement>('[data-testid="document-frame"]');
  const doc = frame?.contentDocument;
  if (frame === null || doc === null || doc === undefined) { return undefined; }
  const at = frame.getBoundingClientRect();
  const places = [...doc.querySelectorAll('[data-live]:not([data-live="code"])')].map((one) => one.getBoundingClientRect());
  const parts = [...document.querySelectorAll('[data-part]:not([data-part="code"])')].map((one) => (one.firstElementChild ?? one).getBoundingClientRect());
  const off = places.map((place, index) => {
    const part = parts[index];
    return part === undefined ? 999 : Math.max(Math.abs(place.left + at.left - part.left), Math.abs(place.top + at.top - part.top), Math.abs(place.width - part.width), Math.abs(place.height - part.height));
  });
  return { frame: frame.clientHeight, body: Math.ceil(doc.body.getBoundingClientRect().height), wide: doc.documentElement.scrollWidth - doc.documentElement.clientWidth, places: places.length, parts: parts.length, off: Math.max(0, ...off), offs: off.map((one) => one.toFixed(1)).join(' ') };
});
async function inside(page: Page) {
  const frame = await (await page.waitForSelector(FRAME))?.contentFrame();
  if (frame === undefined || frame === null) { throw new Error('The document has no frame.'); }
  return frame;
}

try {
  for (const theme of THEMES) {
    for (const size of ['phone', 'desktop'] as const) {
      for (const view of ['document', 'document-plain', 'document-card', 'document-pages'] as const) {
        const page = await open(view, size, theme, view === 'document-pages' ? '[data-page="1"] img' : READY);
        await settle(2_000);
        for (const problem of await layoutProblems(page)) { failed += 1; console.error('preview.layout', { view, size, theme, ...problem }); }
        if (view !== 'document-pages') {
          const now = await measured(page);
          check('the frame fits its page, and each part its place', now !== undefined && Math.abs(now.frame - now.body) <= 1 && now.wide <= 0 && now.places === now.parts && now.places > 0 && now.off <= 1.5, { view, size, theme, ...now });
        }
        // the scrolling box opened out, so the shot has the whole document
        await page.addStyleTag({ content: '.sheet { max-height: none !important; }' });
        await settle(300);
        await page.screenshot({ path: `${shots}${view}-${size}-${theme}.png`, fullPage: true });
        await page.close();
      }
    }
  }

  for (const view of ['document-gallery', 'document-use'] as const) {
    for (const size of ['phone', 'desktop'] as const) {
      const page = await open(view, size, 'light');
      await settle(2_500);
      for (const problem of await layoutProblems(page)) { failed += 1; console.error('preview.layout', { view, size, ...problem }); }
      await page.screenshot({ path: `${shots}${view}-${size}-light.png`, fullPage: true });
      await page.close();
    }
  }

  // what a person can do in it
  const page = await open('document', 'desktop', 'light');
  await settle(1_500);
  const frame = await inside(page);
  await page.click('[data-testid="bar"]:nth-child(4)');
  check('a widget is live', (await page.$eval('[data-part="widget"]', (one) => one.textContent)).includes('Month 4'));
  await page.click('[data-part="diagram"] [data-testid="diagram-source"]');
  await settle(400);
  check('a diagram shows its source, and its place grows with it', ((await measured(page))?.off ?? 9) <= 1.5);
  await page.click('[data-part="picture"] button');
  check('a picture opens large', await page.waitForSelector('[data-testid="image-viewer"]', { timeout: 5_000 }).then(() => true, () => false));
  await page.keyboard.press('Escape');
  await settle(500);
  await page.evaluate(() => { document.querySelector('.sheet')?.scrollTo(0, 0); });
  await frame.click('.toc li:nth-child(3) a');
  await settle(1_500);
  check('the contents go to their heading', await page.evaluate(() => (document.querySelector('.sheet')?.scrollTop ?? 0) > 300));
  const popup = new Promise<string>((done) => { page.once('popup', (opened) => { done(opened?.url() ?? ''); }); setTimeout(() => { done('none'); }, 5_000); });
  await frame.click('main a[href="https://example.com/report"]');
  check('a link opens a tab of its own, and the document stays', (await popup) !== 'none' && (await frame.$$('h1')).length > 1, { opened: await popup });
  await page.evaluate(() => { document.documentElement.dataset['theme'] = 'dark'; });
  await settle(300);
  check('it follows the app into the dark', await frame.evaluate(() => document.documentElement.dataset['theme'] === 'dark'));
  await page.close();

  // the text first, then the page, with nothing around it moving
  const first = await open('document-card&slow', 'desktop', 'light', '[data-testid="document-view"] .ui-markdown');
  const heightOf = () => first.$eval('[data-testid="artifact-card"]', (one) => one.getBoundingClientRect().height);
  const before = await heightOf();
  await first.screenshot({ path: `${shots}document-card-waiting-desktop-light.png` });
  await first.waitForSelector(READY, { timeout: 20_000 });
  check('the card keeps its size when the page comes', Math.abs(before - await heightOf()) <= 1, { before, after: await heightOf() });
  await first.close();

  // a document that tries things
  hits = [];
  const hostile = await open('document-hostile', 'desktop', 'light');
  await settle(1_000);
  const tried = await inside(hostile);
  for (const link of await tried.$$('a')) { if ((await link.evaluate((one) => one.textContent)) !== 'Fine') { await link.click(); } }
  await settle(500);
  const left = (await tried.$$('script, iframe, [onerror], [onclick], [onload]')).length;
  check('a hostile document runs and loads nothing', hits.length === 0 && left === 0 && await hostile.evaluate(() => !('hit' in window) && location.search.startsWith('?view=')), { hits, left });
  await hostile.screenshot({ path: `${shots}document-hostile-desktop-light.png` });
  await hostile.close();

  // how long a long document takes, from opening the page
  const at = performance.now();
  const long = await open('document-long', 'desktop', 'light');
  console.info('preview.long', { shownIn: Math.round(performance.now() - at), ...(await measured(long)) });
  await long.close();
} finally {
  await browser.close();
  await server.close();
}
console.info('preview.shots', { folder: shots, problems: failed });
process.exit(failed === 0 ? 0 : 1);
