/**
 * The input system's process: its renderers built into its state folder, served to the hub. Saved forms live in the
 * hub, so nothing is restored here.
 */
import { join } from 'node:path';
import { loggedHost, placeFolders, rendererFolder, serve } from '@fnloom/sdk/server';
import { input } from '../shared/index.ts';
import { inputEnv } from './env.ts';
import { createInputImpl } from './impl.ts';

const settings = inputEnv.parse();
placeFolders(settings.FNLOOM_SYSTEM_STATE, settings);
const { host, log } = loggedHost(input.name);

const clientFolder = await rendererFolder({ main: import.meta.url, outDir: join(settings.FNLOOM_SYSTEM_STATE, 'client') });

log.info('input.serving', { hub: settings.FNLOOM_HUB });
const running = await serve(input, createInputImpl({ settings }), {
  hub: settings.FNLOOM_HUB,
  state: settings.FNLOOM_SYSTEM_STATE,
  client: clientFolder,
  ...(settings.FNLOOM_PAIRING_TOKEN === undefined ? {} : { pairingToken: settings.FNLOOM_PAIRING_TOKEN }),
}, host);
running.onStatus((status) => { log.info('input.status', { status }); });
await running.ready();
