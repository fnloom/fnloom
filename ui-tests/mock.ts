/**
 * `npx tsx ui-tests/mock.ts`: run the UI features against the web app's mock hub instead of a real stack. It builds
 * the web app, serves the build (`vite preview`, proxying `/api` and `/ws` as the hub would) beside the mock hub on
 * ports of their own, runs `ui-tests/run.ts` against them signed in as the mock's admin, stops both and exits with
 * the run's code. `FNLOOM_UI_ONLY` and `FNLOOM_UI_VIEWPORTS` pass through. Nothing else needs to be running.
 *
 *   FNLOOM_UI_ONLY=context-graph,viewers npx tsx ui-tests/mock.ts
 *   npx tsx ui-tests/mock.ts --configs     # every system's config page in its states (`npm run ui-tests:configs`)
 *   npx tsx ui-tests/mock.ts --phone-overflow   # every page at phone width, for overflow (`npm run ui-tests:phone-overflow`)
 */
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { env } from '@ayepi/env';
import { build, preview } from 'vite';
import { z } from 'zod';
import { buildFsClient, buildWidgetsClient } from '../packages/web/e2e/mockBuild6.ts';
import { MOCK_ADMIN, serveMockHub } from '../packages/web/e2e/mockHub.ts';
import { mockSystemPages } from '../packages/web/e2e/mockPages.ts';
import { marketDetails } from './system-configs/marketplace.ts';
import { mockConfigSystems } from './system-configs/systems.ts';

/** The ports the mock run uses (the web lane's range, clear of the owner's stack). */
const mockRunEnv = env({
  FNLOOM_UI_MOCK_HUB_PORT: z.number().int().default(4481),
  FNLOOM_UI_MOCK_WEB_PORT: z.number().int().default(4480),
  /** Skip the web build and serve the `dist` already there. */
  FNLOOM_UI_MOCK_NO_BUILD: z.boolean().default(false),
});
const settings = mockRunEnv.parse();
const hubUrl = `http://127.0.0.1:${settings.FNLOOM_UI_MOCK_HUB_PORT}`;
const webUrl = `http://127.0.0.1:${settings.FNLOOM_UI_MOCK_WEB_PORT}`;
const web = fileURLToPath(new URL('../packages/web/', import.meta.url));
const runner = fileURLToPath(new URL('./run.ts', import.meta.url));

// the web app, the widgets system's client (every chart is drawn by it) and fs's (its bash and install cards)
if (!settings.FNLOOM_UI_MOCK_NO_BUILD) { await build({ root: web, logLevel: 'warn' }); await buildWidgetsClient(); await buildFsClient(); }
// the mcp and api systems' admin pages, from their built clients
// `--configs`: only every first-party system's config page (`system-configs`), with the clients of those that draw
// their own, which take the place of the samples the other features use (fs's, the database's)
const configsRun = process.argv.includes('--configs');
if (configsRun) { process.env['FNLOOM_UI_ONLY'] = 'system-configs'; }
// `--phone-overflow`: every page of the app and of every system at phone width (`phone-overflow`), on a mock with
// every first-party system's config page and every system's own pages
const phoneRun = process.argv.includes('--phone-overflow');
if (phoneRun) { process.env['FNLOOM_UI_ONLY'] = 'phone-overflow'; }
const configs = configsRun || phoneRun ? await mockConfigSystems({ build: !settings.FNLOOM_UI_MOCK_NO_BUILD }) : [];
// Browse systems' details: each system's real contract, README and screenshots, as a hub reads them from its package
const hub = serveMockHub(settings.FNLOOM_UI_MOCK_HUB_PORT, { needsAdmin: false, notifyEvery: 0, logEvery: 0, pages: await mockSystemPages({ every: phoneRun }), configs, marketDetails: await marketDetails() });
const server = await preview({
  root: web,
  logLevel: 'warn',
  preview: {
    host: '0.0.0.0', port: settings.FNLOOM_UI_MOCK_WEB_PORT, strictPort: true,
    // systems' client builds are served at /clients, as the hub serves them
    proxy: { '/api': { target: hubUrl, changeOrigin: true }, '/clients': { target: hubUrl, changeOrigin: true }, '/ws': { target: hubUrl.replace('http', 'ws'), ws: true } },
  },
});
console.info('ui.mock', { web: webUrl, hub: hubUrl });

try {
  const code = await new Promise<number>((resolve) => {
    const child = spawn(process.execPath, ['--import', 'tsx', runner], {
      stdio: 'inherit',
      env: { ...process.env, FNLOOM_UI_MOCK: 'true', FNLOOM_UI_URL: webUrl, FNLOOM_UI_EMAIL: MOCK_ADMIN.email, FNLOOM_UI_PASSWORD: MOCK_ADMIN.password },
    });
    child.on('exit', (exit) => { resolve(exit ?? 1); });
  });
  process.exitCode = code;
} finally {
  await server.close();
  await hub.stop();
}
