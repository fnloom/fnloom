/**
 * The tasks system's process: its contract served to the hub. Tasks, types, categories, boards, players, executors,
 * comments and attachments live in the hub as records; the index, relations, claims, the cached graph and the
 * estimate history live in the system's store (`tasksMigrations`), wherever the admin put it when installing it. Its
 * client (the Tasks pages and its config page) is built into its state folder and served to the hub.
 */
import { join } from 'node:path';
import { loggedHost, placeFolders, rendererFolder, serve } from '@fnloom/sdk/server';
import { tasks } from '../shared/index.ts';
import { tasksEnv } from './env.ts';
import { createTasksImpl } from './impl.ts';
import { tasksMigrations } from './store.ts';

const settings = tasksEnv.parse();
placeFolders(settings.FNLOOM_SYSTEM_STATE, settings);
const { host, log } = loggedHost(tasks.name);
const clientFolder = await rendererFolder({ main: import.meta.url, outDir: join(settings.FNLOOM_SYSTEM_STATE, 'client') });

log.info('tasks.serving', { hub: settings.FNLOOM_HUB });
const running = await serve(tasks, createTasksImpl(), {
  hub: settings.FNLOOM_HUB,
  state: settings.FNLOOM_SYSTEM_STATE,
  store: { migrations: tasksMigrations },
  client: clientFolder,
  ...(settings.FNLOOM_PAIRING_TOKEN === undefined ? {} : { pairingToken: settings.FNLOOM_PAIRING_TOKEN }),
}, host);
running.onStatus((status) => { log.info('tasks.status', { status }); });
await running.ready();

const stop = () => {
  running.stop().finally(() => { process.exit(0); }).catch(() => undefined);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
