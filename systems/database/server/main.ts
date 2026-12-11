/**
 * The database system's process, one per database instance: the enricher over the hub's models (its enrichments are
 * kept with the table types in the hub), served to the hub. Once serving, the lifecycle opens and scans the configured
 * database. Its rows are drawn by the app's own result view; its client is its config page. Saved queries are the hub's fns;
 * nothing is restored here.
 */
import { join } from 'node:path';
import { loggedHost, placeFolders, rendererFolder, serve, type RunningSystem } from '@fnloom/sdk/server';
import { database } from '../shared/index.ts';
import { LlmEnricher } from './author.ts';
import { databaseEnv } from './env.ts';
import { HUB_FLEET, createDatabaseImpl, type HubLink } from './impl.ts';
const settings = databaseEnv.parse();
const { dataDir } = placeFolders(settings.FNLOOM_SYSTEM_STATE, settings);
const instance = settings.FNLOOM_INSTANCE;
const { host, log } = loggedHost(database.name);
const clientFolder = await rendererFolder({ main: import.meta.url, outDir: join(settings.FNLOOM_SYSTEM_STATE, 'client') });

// the running system, once `serve()` returns: table types wait for it, so nothing here depends on
// the lifecycle starting only after the hub's welcome
let resolveRunning: (system: RunningSystem<typeof database.name>) => void = () => undefined;
const serving = new Promise<RunningSystem<typeof database.name>>((resolve) => { resolveRunning = resolve; });
const hub: HubLink = {
  types: async (upsert, remove) => { await (await serving).types(upsert, remove); },
  searchFns: async (query) => (await serving).searchFns(query),
};
const server = createDatabaseImpl({
  settings, instance, dataDir,
  enricher: new LlmEnricher(),
  fleet: HUB_FLEET,
  hub: () => hub,
  now: () => Date.now(),
});

log.info('database.serving', { hub: settings.FNLOOM_HUB, instance });
const running = await serve(database, server.impl, {
  hub: settings.FNLOOM_HUB,
  state: settings.FNLOOM_SYSTEM_STATE,
  client: clientFolder,
  ...(settings.FNLOOM_PAIRING_TOKEN === undefined ? {} : { pairingToken: settings.FNLOOM_PAIRING_TOKEN }),
}, host);
resolveRunning(running);
running.onStatus((status) => { log.info('database.status', { status }); });
await running.ready();

const stop = () => {
  running.stop().then(() => server.close()).finally(() => { process.exit(0); }).catch(() => undefined);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
