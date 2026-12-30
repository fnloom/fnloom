/**
 * The widgets system's process: its renderers (a proposal's card, a saved widget's result, the saved widgets' page)
 * built into its state folder and served to the hub with its contract. Saved widgets live in the hub, so nothing is
 * restored here.
 */
import { join } from 'node:path';
import { loggedHost, placeFolders, rendererFolder, serve } from '@fnloom/sdk/server';
import { widgets } from '../shared/index.ts';
import { widgetsEnv } from './env.ts';
import { createWidgetsImpl } from './impl.ts';

const settings = widgetsEnv.parse();
placeFolders(settings.FNLOOM_SYSTEM_STATE, settings);
const { host, log } = loggedHost(widgets.name);

const clientFolder = await rendererFolder({ main: import.meta.url, outDir: join(settings.FNLOOM_SYSTEM_STATE, 'client') });

log.info('widgets.serving', { hub: settings.FNLOOM_HUB });
const running = await serve(widgets, createWidgetsImpl({ settings }), {
  hub: settings.FNLOOM_HUB,
  state: settings.FNLOOM_SYSTEM_STATE,
  client: clientFolder,
  ...(settings.FNLOOM_PAIRING_TOKEN === undefined ? {} : { pairingToken: settings.FNLOOM_PAIRING_TOKEN }),
}, host);
running.onStatus((status) => { log.info('widgets.status', { status }); });
await running.ready();
