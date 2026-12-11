/** The Outlook Calendar system's process: Microsoft Graph over the real `fetch`, with its config page, served to the hub. */
import { join } from 'node:path';
import { loggedHost, rendererFolder, serve } from '@fnloom/sdk/server';
import { syncMigrations } from '@fnloom/sdk/server/sync';
import { outlookCalendar } from '../shared/index.ts';
import { outlookEnv } from './env.ts';
import { FetchGraphApi } from './graph.ts';
import { createOutlookImpl } from './impl.ts';

const settings = outlookEnv.parse();
const { host, log } = loggedHost(outlookCalendar.name);
const clientFolder = await rendererFolder({ main: import.meta.url, outDir: join(settings.FNLOOM_SYSTEM_STATE, 'client') });

const impl = createOutlookImpl({
  settings,
  api: new FetchGraphApi({ fetch: (input, init) => fetch(input, init), timeout: settings.OUTLOOK_TIMEOUT, retry: { retries: settings.OUTLOOK_RETRIES, maxWait: settings.OUTLOOK_RETRY_WAIT } }),
  now: () => Date.now(),
});

log.info('outlook.serving', { hub: settings.FNLOOM_HUB });
const running = await serve(outlookCalendar, impl, {
  hub: settings.FNLOOM_HUB,
  state: settings.FNLOOM_SYSTEM_STATE,
  client: clientFolder,
  store: { migrations: syncMigrations },
  ...(settings.FNLOOM_PAIRING_TOKEN === undefined ? {} : { pairingToken: settings.FNLOOM_PAIRING_TOKEN }),
}, host);
running.onStatus((status) => { log.info('outlook.status', { status }); });

const stop = () => {
  running.stop().finally(() => { process.exit(0); }).catch(() => undefined);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
