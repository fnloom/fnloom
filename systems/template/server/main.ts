/**
 * The template system's process: reads its settings, builds the implementation with the real dependencies, and serves
 * it to the hub, pairing the first time. `harness system build` bundles this file; the hub starts the bundle for an
 * installed system, and `npx tsx server/main.ts` starts it by hand.
 */
import { loggedHost, serve } from '@fnloom/sdk/server';
import { template } from '../shared/index.ts';
import { templateEnv } from './env.ts';
import { createImpl } from './impl.ts';

const settings = templateEnv.parse();
const { host, log } = loggedHost(template.name);

// TODO: build each outside dependency here and pass it to createImpl.
const impl = createImpl({ settings });

log.info('template.serving', { hub: settings.FNLOOM_HUB });
const running = await serve(template, impl, {
  hub: settings.FNLOOM_HUB,
  state: settings.FNLOOM_SYSTEM_STATE,
  ...(settings.FNLOOM_PAIRING_TOKEN === undefined ? {} : { pairingToken: settings.FNLOOM_PAIRING_TOKEN }),
  // client: the folder of the built renderers (`buildClient` from `@fnloom/sdk/build`), once `client/` has any.
}, host);
running.onStatus((status) => { log.info('template.status', { status }); });
