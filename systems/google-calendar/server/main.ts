/** The Google Calendar system's process: Google over the real `fetch`, with its config page, served to the hub. */
import { join } from 'node:path';
import { loggedHost, rendererFolder, serve } from '@fnloom/sdk/server';
import { syncMigrations } from '@fnloom/sdk/server/sync';
import { googleCalendar } from '../shared/index.ts';
import { calendarEnv } from './env.ts';
import { FetchGoogleApi } from './google.ts';
import { createCalendarImpl } from './impl.ts';

const settings = calendarEnv.parse();
const { host, log } = loggedHost(googleCalendar.name);
const clientFolder = await rendererFolder({ main: import.meta.url, outDir: join(settings.FNLOOM_SYSTEM_STATE, 'client') });

const impl = createCalendarImpl({
  settings,
  api: new FetchGoogleApi({ fetch: (input, init) => fetch(input, init), timeout: settings.CALENDAR_TIMEOUT, retry: { retries: settings.CALENDAR_RETRIES, maxWait: settings.CALENDAR_RETRY_WAIT } }),
  now: () => Date.now(),
});

log.info('calendar.serving', { hub: settings.FNLOOM_HUB });
const running = await serve(googleCalendar, impl, {
  hub: settings.FNLOOM_HUB,
  state: settings.FNLOOM_SYSTEM_STATE,
  client: clientFolder,
  store: { migrations: syncMigrations },
  ...(settings.FNLOOM_PAIRING_TOKEN === undefined ? {} : { pairingToken: settings.FNLOOM_PAIRING_TOKEN }),
}, host);
running.onStatus((status) => { log.info('calendar.status', { status }); });

const stop = () => {
  running.stop().finally(() => { process.exit(0); }).catch(() => undefined);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
