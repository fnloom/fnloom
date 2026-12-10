/**
 * Limits (`core/limits.ts`): the admin's turn and subagent ceilings and subagent defaults (the hub option `limits`,
 * read by `hub/subagent` and every limit dialog), changing a turn's or subagent's limit from where it shows
 * (`chat/limit-changes.ts`), and asking the admins for more room.
 */
import { plugin } from '@ayepi/plugin';
import { limitsSlice } from '@fnloom/core';
import type { HubServices } from '../../boot/index.ts';
import { LimitChanges } from '../../chat/limit-changes.ts';
import { readLimitSettings, setLimitSettings } from '../../execution/limit-settings.ts';
import type { FullHandlers } from './access.ts';
import type { systemsPlugin } from './systems.ts';

/** The limits plugin. Requires the systems plugin, which binds `adminOnly`. */
export function limitsPlugin(hub: HubServices, systems: ReturnType<typeof systemsPlugin>) {
  const changes = new LimitChanges({
    store: hub.store, clock: hub.clock, log: hub.log, runs: hub.execution.runs, turns: hub.chat.turns, notifications: hub.chat.notifications,
  });
  return plugin({ name: 'web.limits', spec: limitsSlice, requires: [systems] })
    .handlers((): FullHandlers<typeof limitsSlice> => ({
      limitSettings: () => readLimitSettings(hub.store),
      setLimitSettings: ({ data, user }) => setLimitSettings(hub.store, data.value, user.id, hub.clock()),
      changeLimit: ({ data, user }) => changes.change(data, user),
      requestLimit: async ({ data, user }) => ({ asked: await changes.request(data.limit, data.note, user) }),
    }));
}
