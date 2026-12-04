/**
 * `npm run site:shots`: the fnloom.com "See it" screenshots, taken on the web app's mock hub with a believable small
 * company's data laid over it (`scripts/site-shots/data.ts` answers the endpoints the site's screens read, through the
 * mock's `answer` option; everything else is the mock's own). The mock hub and the Vite dev server run on ports of
 * their own. Each shot is taken at 1440×900 and on a phone (390×844), both at 2×, in light and dark, into
 * `FNLOOM_SITE_SHOTS_OUT` as PNG (the site converts them to WebP). Nothing else is touched.
 *
 *   npm run site:shots
 *   FNLOOM_SITE_SHOTS_ONLY=fn-card,run-trace npm run site:shots
 *   FNLOOM_SITE_SHOTS_EXPLORE=admin/fns,admin/runs npm run site:shots   # one light desktop shot per path, to look around
 */
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { env } from '@ayepi/env';
import puppeteer, { type Page } from 'puppeteer';
import { createServer } from 'vite';
import { z } from 'zod';
import type * as MockHub from '../packages/web/e2e/mockHub.ts';
import type * as MockBuild6 from '../packages/web/e2e/mockBuild6.ts';
import type * as MockPagesModule from '../packages/web/e2e/mockPages.ts';
import type * as SiteData from './site-shots/data.ts';

const settings = env({
  FNLOOM_SITE_SHOTS_HUB_PORT: z.number().int().default(4693),
  FNLOOM_SITE_SHOTS_WEB_PORT: z.number().int().default(4692),
  FNLOOM_SITE_SHOTS_OUT: z.string().default(fileURLToPath(new URL('../.site-shots/', import.meta.url))),
  /** A comma list of shot ids; empty takes them all. */
  FNLOOM_SITE_SHOTS_ONLY: z.string().default(''),
  /** A comma list of app paths to take one plain shot of each (light, desktop), instead of the shots. */
  FNLOOM_SITE_SHOTS_EXPLORE: z.string().default(''),
  /** Log every endpoint the app calls, to find what a screen reads. */
  FNLOOM_SITE_SHOTS_TRACE: z.boolean().default(false),
  /** Only light, only dark, or both. */
  FNLOOM_SITE_SHOTS_SCHEMES: z.enum(['both', 'light', 'dark']).default('both'),
  /** How many pages are shot at once. */
  FNLOOM_SITE_SHOTS_AT_ONCE: z.number().int().min(1).default(4),
}).parse();

const WEB = fileURLToPath(new URL('../packages/web/', import.meta.url));
const hubUrl = `http://127.0.0.1:${String(settings.FNLOOM_SITE_SHOTS_HUB_PORT)}`;
const web = `http://127.0.0.1:${String(settings.FNLOOM_SITE_SHOTS_WEB_PORT)}`;

const DESKTOP = { width: 1440, height: 900, deviceScaleFactor: 2, isMobile: false, hasTouch: false } as const;
const PHONE = { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true } as const;

async function settle(page: Page, ms = 1_500): Promise<void> {
  await page.evaluate(async () => { await document.fonts.ready; });
  await new Promise((resolve) => setTimeout(resolve, ms));
}

const server = await createServer({
  root: WEB, configFile: false, logLevel: 'warn',
  plugins: [(await import('@vitejs/plugin-vue')).default()],
  resolve: { dedupe: ['vue', 'zod'] },
  server: {
    host: '127.0.0.1', port: settings.FNLOOM_SITE_SHOTS_WEB_PORT, strictPort: true,
    proxy: {
      ...Object.fromEntries(['/api', '/_files', '/clients', '/manifest.webmanifest'].map((path) => [path, { target: hubUrl, changeOrigin: true }])),
      '/ws': { target: hubUrl.replace('http', 'ws'), ws: true },
    },
  },
});
await server.listen();
// the mock hub's fixtures reach into the app's components (.vue), so Vite loads it, and the data that uses them
// eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- ssrLoadModule is untyped; this is the module's own type
const mock = await server.ssrLoadModule('/e2e/mockHub.ts') as typeof MockHub;
// eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- as above
const pagesModule = await server.ssrLoadModule('/e2e/mockPages.ts') as typeof MockPagesModule;
// eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- as above
const data = await server.ssrLoadModule(fileURLToPath(new URL('./site-shots/data.ts', import.meta.url))) as typeof SiteData;
const site = data.siteData();
// a clock that reads mid-morning, whenever the shots are taken (a fixed-offset zone; Etc/GMT+5 is UTC-5)
const OFFSET = ((Math.round(10.5 - (new Date().getUTCHours() + new Date().getUTCMinutes() / 60)) + 12) % 24 + 24) % 24 - 12;
const ZONE = OFFSET === 0 ? 'Etc/UTC' : `Etc/GMT${OFFSET > 0 ? '-' : '+'}${String(Math.abs(OFFSET))}`;
data.setZone(ZONE, OFFSET);
// the widgets system's client draws every chart
// eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- as above
const build6 = await server.ssrLoadModule('/e2e/mockBuild6.ts') as typeof MockBuild6;
if (!existsSync(build6.WIDGETS_CLIENT)) { await build6.buildWidgetsClient(); }
const pages = await site.pages(await pagesModule.mockSystemPages());
const hub = mock.serveMockHub(settings.FNLOOM_SITE_SHOTS_HUB_PORT, {
  needsAdmin: false, notifyEvery: 0, logEvery: 0, pages, admin: site.person, stories: site.stories, seeded: (made) => { site.seeded(made); },
  answer: (endpoint, body, own) => {
    if (settings.FNLOOM_SITE_SHOTS_TRACE) { console.info('site.shots.call', { endpoint, body: JSON.stringify(body).slice(0, 200) }); }
    return site.answer(endpoint, body, own);
  },
});
const out = settings.FNLOOM_SITE_SHOTS_OUT;
mkdirSync(out, { recursive: true });

const browser = await puppeteer.launch({ headless: true });

async function signedIn(viewport: typeof DESKTOP | typeof PHONE, scheme: 'light' | 'dark'): Promise<Page> {
  const context = await browser.createBrowserContext();
  const page = await context.newPage();
  await page.setViewport(viewport);
  await page.emulateTimezone(ZONE);
  await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: scheme }, { name: 'prefers-reduced-motion', value: 'reduce' }]);
  page.on('pageerror', (error) => { console.warn('site.shots.page.error', { error: String(error) }); });
  await page.goto(`${web}/sign-in`, { waitUntil: 'networkidle0' });
  await page.type('input[name="username"]', site.person.email);
  await page.type('input[name="password"]', mock.MOCK_ADMIN.password);
  await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }).catch(() => undefined), page.keyboard.press('Enter')]);
  return page;
}

/** The words a shot must never show (a fixture's leftovers). */
const NEVER = /harness|mock|lorem|example\.com|0\.0\.0|\btest\b|family|soccer|grocer/i;

async function take(shot: SiteData.Shot, phone: boolean, scheme: 'light' | 'dark'): Promise<void> {
  data.setScene(shot.scene ?? 'work');
  const page = await signedIn(phone ? PHONE : DESKTOP, scheme);
  try {
    await page.goto(`${web}${site.resolve(shot.path)}`, { waitUntil: 'networkidle0', timeout: 30_000 }).catch(() => undefined);
    await settle(page);
    if (shot.prepare !== undefined) { await shot.prepare(page, { phone, scheme }); await settle(page, 800); }
    const leftovers = await page.evaluate((pattern) => {
      const found: string[] = [];
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
        const text = node.textContent ?? '';
        const box = node.parentElement?.getBoundingClientRect();
        if (box !== undefined && box.bottom > 0 && box.top < innerHeight && box.right > 0 && box.left < innerWidth && new RegExp(pattern, 'i').test(text)) { found.push(text.trim().slice(0, 80)); }
      }
      return found;
    }, NEVER.source);
    if (leftovers.length > 0) { console.warn('site.shots.leftovers', { shot: shot.id, phone, leftovers }); }
    const file = join(out, `${shot.id}${phone ? '-phone' : ''}-${scheme}.png`);
    await page.screenshot({ path: file });
    console.info('site.shots.written', { file });
  } catch (error) {
    console.warn('site.shots.failed', { shot: shot.id, phone, scheme, error: String(error) });
  } finally {
    await page.browserContext().close();
  }
}

try {
  const schemes = settings.FNLOOM_SITE_SHOTS_SCHEMES === 'both' ? (['light', 'dark'] as const) : [settings.FNLOOM_SITE_SHOTS_SCHEMES];
  if (settings.FNLOOM_SITE_SHOTS_EXPLORE !== '') {
    // Git Bash rewrites a leading slash into a Windows path, so paths are given without it
    for (const path of settings.FNLOOM_SITE_SHOTS_EXPLORE.split(',').map((p) => `/${p.trim().replace(/^\//, '')}`).filter((p) => p !== '/')) {
      await take({ id: `explore-${path.replace(/[^a-z0-9]+/gi, '_')}`, path }, false, schemes[0]);
    }
  } else {
    const only = new Set(settings.FNLOOM_SITE_SHOTS_ONLY.split(',').map((s) => s.trim()).filter((s) => s !== ''));
    // a scene at a time (the data answers for one), a few pages at once
    for (const scene of ['personal', 'work'] as const) {
      const jobs = data.SHOTS.filter((s) => (s.scene ?? 'work') === scene && (only.size === 0 || only.has(s.id))).flatMap((shot) => schemes.flatMap((scheme) => [
        ...(shot.desktop === false ? [] : [{ shot, phone: false, scheme }]), ...(shot.phone === true ? [{ shot, phone: true, scheme }] : []),
      ]));
      const queue = [...jobs];
      await Promise.all(Array.from({ length: settings.FNLOOM_SITE_SHOTS_AT_ONCE }, async () => {
        for (let job = queue.shift(); job !== undefined; job = queue.shift()) { await take(job.shot, job.phone, job.scheme); }
      }));
    }
  }
} finally {
  await browser.close();
  await server.close();
  await hub.stop();
}
