/**
 * `npm run preview:templates -w @fnloom/system-artifacts`: shoot the Artifacts page's template views (the gallery, the
 * form, the agent's, the slot editor, one opened) at phone and desktop sizes into `client/preview/shots/` (or
 * `ARTIFACTS_PREVIEW_SHOTS`), checking the web app's layout rules. The sheet's picture is the one the system draws.
 * Exits non-zero on any problem.
 */
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { env } from '@ayepi/env';
import vue from '@vitejs/plugin-vue';
import puppeteer from 'puppeteer';
import { createServer } from 'vite';
import { z } from 'zod';
import { layoutProblems, VIEWPORTS } from '../../../../packages/web/e2e/harness.ts';
import { makeSheetFile, normalizeSheet } from '../../server/sheet/index.ts';
import { sampled } from '../../server/templates.ts';
import { TEMPLATES } from './host.ts';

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
const VIEWS = ['gallery', 'use', 'agent', 'edit', 'template'] as const;

/** The sheet template's picture, as the hub gives it. */
async function sheetPicture(): Promise<string> {
  const Template = z.object({ source: z.string(), template: z.object({ slots: z.json() }) });
  const sheet = Template.parse(TEMPLATES.find((one) => one.value['kind'] === 'sheet')?.value);
  const none = { problem: 'not in the preview' };
  const made = await makeSheetFile({ id: 'rec_x', title: 'Quote', source: normalizeSheet(sampled('sheet', sheet.source, sheet.template).source), format: 'png', width: 800 }, {
    browserMermaid: () => Promise.resolve(undefined), widget: () => Promise.resolve(none), resource: () => Promise.resolve(none),
  });
  if ('problem' in made) { throw new Error(made.problem); }
  return `data:image/png;base64,${Buffer.from(made.bytes).toString('base64')}`;
}

await mkdir(shots, { recursive: true });
const picture = await sheetPicture();
const server = await createServer({ root, configFile: false, plugins: [vue()], logLevel: 'warn', server: { host: '127.0.0.1', port: settings.ARTIFACTS_PREVIEW_PORT, strictPort: true } });
await server.listen();
const browser = await puppeteer.launch({ headless: settings.ARTIFACTS_PREVIEW_HEADLESS });
let failed = 0;
try {
  for (const view of VIEWS) {
    for (const size of ['phone', 'desktop'] as const) {
      const page = await browser.newPage();
      page.on('pageerror', (error) => { failed += 1; console.error('preview.error', { view, size, message: error instanceof Error ? error.message : String(error) }); });
      await page.evaluateOnNewDocument(`globalThis.__name = (fn) => fn; globalThis.sheetPicture = ${JSON.stringify(picture)};`);
      await page.setViewport(VIEWPORTS[size]);
      // the first load waits for Vite to bundle the page's dependencies
      await page.goto(`http://127.0.0.1:${String(settings.ARTIFACTS_PREVIEW_PORT)}/?view=${view}`, { waitUntil: 'networkidle0', timeout: 180_000 });
      await page.waitForSelector(view === 'gallery' ? '[data-testid="template-card"]' : view === 'edit' ? '[data-testid="slot-row"]' : '[data-testid="artifact-preview"]', { timeout: 60_000 });
      await new Promise((done) => setTimeout(done, 1_500));
      const problems = await layoutProblems(page);
      await page.screenshot({ path: `${shots}${view}-${size}.png`, fullPage: true });
      for (const problem of problems) { failed += 1; console.error('preview.layout', { view, size, ...problem }); }
      await page.close();
    }
  }
} finally {
  await browser.close();
  await server.close();
}
console.info('preview.shots', { folder: shots, problems: failed });
process.exit(failed === 0 ? 0 : 1);
