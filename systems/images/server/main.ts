/**
 * The images system's process: its settings, the files runs move pictures through (`ctx.files`), the runs proposed for
 * their cost (kept in its state folder), and its renderers (the chat card and the Images page) built into its state
 * folder, served to the hub. Images live in the hub; nothing else is kept here.
 */
import { join } from 'node:path';
import { loggedHost, NodeFiles, placeFolders, rendererFolder, serve } from '@fnloom/sdk/server';
import { images } from '../shared/index.ts';
import { imagesEnv } from './env.ts';
import { createImagesImpl } from './impl.ts';
import { SpendApprovals } from './spend.ts';

const settings = imagesEnv.parse();
placeFolders(settings.FNLOOM_SYSTEM_STATE, settings);
const { host, log } = loggedHost(images.name);

const spend = new SpendApprovals(join(settings.FNLOOM_SYSTEM_STATE, 'spend-asked.json'));
const clientFolder = await rendererFolder({ main: import.meta.url, outDir: join(settings.FNLOOM_SYSTEM_STATE, 'client') });

log.info('images.serving', { hub: settings.FNLOOM_HUB });
const running = await serve(images, createImagesImpl({ settings, spend }), {
  hub: settings.FNLOOM_HUB,
  state: settings.FNLOOM_SYSTEM_STATE,
  client: clientFolder,
  files: NodeFiles.at(settings.FNLOOM_SYSTEM_STATE),
  ...(settings.FNLOOM_PAIRING_TOKEN === undefined ? {} : { pairingToken: settings.FNLOOM_PAIRING_TOKEN }),
}, host);
running.onStatus((status) => { log.info('images.status', { status }); });
await running.ready();

const stop = () => {
  running.stop().finally(() => { process.exit(0); }).catch(() => undefined);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
