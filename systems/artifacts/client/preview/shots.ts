/**
 * `npm run preview:shots -w @fnloom/system-artifacts`: serve the deck preview with Vite and shoot each slide of the
 * styling tours, and the themes page, at phone and desktop sizes into `client/preview/shots/` (or
 * `ARTIFACTS_PREVIEW_SHOTS`), checking the web app's layout rules (no page overflow, no overlapping or off-screen
 * controls). Exits non-zero on any problem.
 */
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { env } from '@ayepi/env';
import vue from '@vitejs/plugin-vue';
import puppeteer from 'puppeteer';
import { createServer } from 'vite';
import { z } from 'zod';
import { VIEWPORTS, layoutProblems, type LayoutProblem } from '../../../../packages/web/e2e/harness.ts';

const previewEnv = env({
  /** The port the preview is served on while shooting. */
  ARTIFACTS_PREVIEW_PORT: z.number().int().min(1).default(4383),
  ARTIFACTS_PREVIEW_HEADLESS: z.boolean().default(true),
  /** Where the shots go (default `client/preview/shots/`). */
  ARTIFACTS_PREVIEW_SHOTS: z.string().default(''),
});
const settings = previewEnv.parse();
const root = fileURLToPath(new URL('.', import.meta.url));
const shots = settings.ARTIFACTS_PREVIEW_SHOTS === '' ? fileURLToPath(new URL('./shots/', import.meta.url)) : `${resolve(settings.ARTIFACTS_PREVIEW_SHOTS)}/`;
const SECTIONS = ['tour', 'tour-fonts', 'themes'] as const;
const SIZES = ['phone', 'desktop'] as const;
/** How long to let pictures load before a shot. */
const SETTLE = 600;

await mkdir(shots, { recursive: true });
const server = await createServer({ root, configFile: false, plugins: [vue()], logLevel: 'warn', server: { host: '127.0.0.1', port: settings.ARTIFACTS_PREVIEW_PORT, strictPort: true } });
await server.listen();
const browser = await puppeteer.launch({ headless: settings.ARTIFACTS_PREVIEW_HEADLESS });
let failed = 0;
try {
  for (const section of SECTIONS) {
    for (const size of SIZES) {
      const page = await browser.newPage();
      // tsx keeps function names with a `__name` helper, which code passed to page.evaluate would call in the browser
      await page.evaluateOnNewDocument('globalThis.__name = (fn) => fn;');
      await page.setViewport(VIEWPORTS[size]);
      // the first load waits for Vite to bundle the page's dependencies
      await page.goto(`http://127.0.0.1:${String(settings.ARTIFACTS_PREVIEW_PORT)}/?only=${section}`, { waitUntil: 'networkidle0', timeout: 180_000 });
      await page.waitForSelector('[data-testid="deck-slides"]', { timeout: 60_000 });
      await new Promise((done) => setTimeout(done, SETTLE));
      const problems: LayoutProblem[] = await layoutProblems(page);
      if (section === 'themes') {
        await page.screenshot({ path: `${shots}themes-${size}.png`, fullPage: true });
      } else {
        const slides = await page.$$('[data-testid="deck-slides"] > figure');
        for (const [index, slide] of slides.entries()) {
          await slide.screenshot({ path: `${shots}${section}-${String(index + 1).padStart(2, '0')}-${size}.png` });
        }
      }
      for (const problem of problems) { failed += 1; console.error('preview.layout', { section, size, ...problem }); }
      await page.close();
    }
  }
} finally {
  await browser.close();
  await server.close();
}
console.info('preview.shots', { folder: shots, problems: failed });
process.exit(failed === 0 ? 0 : 1);
