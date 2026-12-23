/**
 * The web system's process: Tavily search, the page loader over the real `fetch` and DNS, the shared headless Chrome
 * for script-built pages, built renderers in the state folder, all served to the hub. Chromium runs here, never in
 * the hub. `npm run dev` starts it when `TAVILY_API_KEY` is set.
 */
import { join } from 'node:path';
import { createDocumentRegistry } from '@fnloom/sdk/server/documents';
import { FileProcess } from '@fnloom/sdk/server/file-process';
import { loggedHost, rendererFolder, serve, systemLookup } from '@fnloom/sdk/server';
import { web } from '../shared/index.ts';
import { launchChrome } from './chrome.ts';
import { webEnv } from './env.ts';
import { createWebImpl } from './impl.ts';
import { PageLoader } from './loader.ts';
import { PageTabs } from './renderer.ts';
import { TavilySearch } from './tavily.ts';
import { RunUploads } from './uploads.ts';

const settings = webEnv.parse();
const { host, log } = loggedHost(web.name);
/** What a packed file is read with, outside this process: this system's entry again (`main.ts`, or the one file it is bundled into). */
const files = new FileProcess({
  entry: new URL(import.meta.url.endsWith('/serve.ts') ? './main.ts' : import.meta.url, import.meta.url),
  onStopped: (why) => { log.warn('web.file.stopped', { why }); },
});

const renderers = new PageTabs({
  launch: launchChrome({ executablePath: settings.WEB_CHROME }),
  concurrency: settings.WEB_RENDER_CONCURRENCY,
  timeout: settings.WEB_RENDER_TIMEOUT,
  idle: settings.WEB_RENDER_IDLE,
  userAgent: settings.WEB_USER_AGENT,
});
const uploads = new RunUploads(settings.FNLOOM_SYSTEM_STATE);

const server = createWebImpl({
  settings,
  search: new TavilySearch({
    url: settings.WEB_TAVILY_URL,
    fetch: (input, init) => fetch(input, init),
    timeout: settings.WEB_SEARCH_TIMEOUT,
    limit: settings.WEB_SEARCH_LIMIT,
    snippetChars: settings.WEB_SNIPPET_CHARS,
  }),
  pages: new PageLoader({
    registry: createDocumentRegistry(undefined, { apart: files }),
    fetch: (input, init) => fetch(input, init),
    lookup: systemLookup,
    renderers,
    redirects: settings.WEB_REDIRECTS,
    userAgent: settings.WEB_USER_AGENT,
  }),
  uploads,
  renderers,
  now: () => Date.now(),
});

const built = performance.now();
const clientFolder = await rendererFolder({ main: import.meta.url, outDir: join(settings.FNLOOM_SYSTEM_STATE, 'client') });
log.info('web.client.built', { folder: clientFolder, took: Math.round(performance.now() - built) });

log.info('web.serving', { hub: settings.FNLOOM_HUB, search: settings.TAVILY_API_KEY !== undefined, render: settings.WEB_RENDER });
const running = await serve(web, server.impl, {
  hub: settings.FNLOOM_HUB,
  state: settings.FNLOOM_SYSTEM_STATE,
  client: clientFolder,
  files: uploads.factory,
  ...(settings.FNLOOM_PAIRING_TOKEN === undefined ? {} : { pairingToken: settings.FNLOOM_PAIRING_TOKEN }),
}, host);
running.onStatus((status) => { log.info('web.status', { status }); });

const stop = () => {
  files.close();
  renderers.close().finally(() => running.stop()).finally(() => { process.exit(0); }).catch(() => undefined);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
