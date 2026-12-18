/**
 * How long the hub waits on a chat model call's stream (`core/model-wait.ts`, `execution/model-wait.ts`): the admin's
 * setting, kept as the hub option `modelWait`. Everyone signed in reads it; admins set it. Nothing stored means the
 * env vars' defaults.
 */
import { plugin } from '@ayepi/plugin';
import { modelWaitSlice } from '@fnloom/core';
import type { HubServices } from '../../boot/index.ts';
import { readModelWait, setModelWait } from '../../execution/model-wait.ts';
import type { FullHandlers } from './access.ts';
import type { systemsPlugin } from './systems.ts';

/** The model wait plugin. Requires the systems plugin, which binds `adminOnly`. */
export function modelWaitPlugin(hub: HubServices, systems: ReturnType<typeof systemsPlugin>) {
  return plugin({ name: 'web.modelWait', spec: modelWaitSlice, requires: [systems] })
    .handlers((): FullHandlers<typeof modelWaitSlice> => ({
      modelWait: () => readModelWait(hub.store, hub.settings.executionEnv),
      setModelWait: ({ data, user }) => setModelWait(hub.store, hub.settings.executionEnv, data.value, user.id, hub.clock()),
    }));
}
