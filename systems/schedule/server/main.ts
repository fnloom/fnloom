/**
 * The schedule system's process: its contract and its client (the pages and result renderers, built into its state
 * folder) served to the hub. Schedules live in the hub as fns of its kind; the timer that starts their firings keeps
 * its queue and rows in the system's store (`scheduleMigrations`), wherever the admin put it when installing it.
 */
import { join } from 'node:path';
import { loggedHost, placeFolders, rendererFolder, serve } from '@fnloom/sdk/server';
import { schedule } from '../shared/index.ts';
import { scheduleEnv } from './env.ts';
import { createScheduleImpl } from './impl.ts';
import { scheduleMigrations } from './store.ts';

const settings = scheduleEnv.parse();
placeFolders(settings.FNLOOM_SYSTEM_STATE, settings);
const { host, log } = loggedHost(schedule.name);

// the calendar, schedule and admin pages and the result renderers: without the build the hub lists none of its pages
const clientFolder = await rendererFolder({ main: import.meta.url, outDir: join(settings.FNLOOM_SYSTEM_STATE, 'client') });

log.info('schedule.serving', { hub: settings.FNLOOM_HUB });
const running = await serve(schedule, createScheduleImpl({ settings }), {
  hub: settings.FNLOOM_HUB,
  state: settings.FNLOOM_SYSTEM_STATE,
  client: clientFolder,
  store: { migrations: scheduleMigrations },
  ...(settings.FNLOOM_PAIRING_TOKEN === undefined ? {} : { pairingToken: settings.FNLOOM_PAIRING_TOKEN }),
}, host);
running.onStatus((status) => { log.info('schedule.status', { status }); });
await running.ready();
