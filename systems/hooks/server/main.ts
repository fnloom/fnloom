/**
 * The hooks system's process: its contract and its client (the pages, the config page and the result renderers,
 * built into its state folder) served to the hub. Hooks live in the hub as fns of its kind; the engine keeps its
 * firings, windows and state in the system's store (`hooksMigrations`), wherever the admin put it.
 */
import { join } from 'node:path';
import { loggedHost, placeFolders, rendererFolder, serve } from '@fnloom/sdk/server';
import { hooks } from '../shared/index.ts';
import { hooksEnv } from './env.ts';
import { createHooksImpl } from './impl.ts';
import { hooksMigrations } from './store.ts';

const settings = hooksEnv.parse();
placeFolders(settings.FNLOOM_SYSTEM_STATE, settings);
const { host, log } = loggedHost(hooks.name);

// the hooks pages, its config page and the result renderers: without the build the hub lists none of its pages
const clientFolder = await rendererFolder({ main: import.meta.url, outDir: join(settings.FNLOOM_SYSTEM_STATE, 'client') });

log.info('hooks.serving', { hub: settings.FNLOOM_HUB });
const running = await serve(hooks, createHooksImpl({ settings }), {
  hub: settings.FNLOOM_HUB,
  state: settings.FNLOOM_SYSTEM_STATE,
  client: clientFolder,
  store: { migrations: hooksMigrations },
  ...(settings.FNLOOM_PAIRING_TOKEN === undefined ? {} : { pairingToken: settings.FNLOOM_PAIRING_TOKEN }),
}, host);
running.onStatus((status) => { log.info('hooks.status', { status }); });
await running.ready();

const stop = () => {
  running.stop().finally(() => { process.exit(0); }).catch(() => undefined);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
