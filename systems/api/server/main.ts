/**
 * The api system's process (one instance, like code): its contract served to the hub. Api fns and services (records)
 * live in the hub, so nothing is restored here. Its client (the API services admin page) is built once into its state
 * folder, unless it ships built, and served to the hub.
 */
import { join } from 'node:path';
import { loggedHost, placeFolders, rendererFolder, serve } from '@fnloom/sdk/server';
import { api } from '../shared/index.ts';
import { apiEnv } from './env.ts';
import { createApiImpl } from './impl.ts';

const settings = apiEnv.parse();
placeFolders(settings.FNLOOM_SYSTEM_STATE, settings);
const { host, log } = loggedHost(api.name);
const clientFolder = await rendererFolder({ main: import.meta.url, outDir: join(settings.FNLOOM_SYSTEM_STATE, 'client') });

log.info('api.serving', { hub: settings.FNLOOM_HUB });
const running = await serve(api, createApiImpl({ settings }), {
  hub: settings.FNLOOM_HUB,
  state: settings.FNLOOM_SYSTEM_STATE,
  client: clientFolder,
  ...(settings.FNLOOM_PAIRING_TOKEN === undefined ? {} : { pairingToken: settings.FNLOOM_PAIRING_TOKEN }),
}, host);
running.onStatus((status) => { log.info('api.status', { status }); });
await running.ready();
