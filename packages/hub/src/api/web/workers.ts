/**
 * Workers over the web API (admins): the Workers page (the switch, the workers connected, the pools and their queues,
 * dead letters, the remote workers' join tokens, and how responsive the hub is), and what an admin does there.
 */
import { plugin } from '@ayepi/plugin';
import { MAIN_INSTANCE, workersSlice } from '@fnloom/core';
import type { HubServices } from '../../boot/index.ts';
import type { FullHandlers } from './access.ts';
import type { systemsPlugin } from './systems.ts';

/** The workers plugin. Requires the systems plugin, which binds `adminOnly`. */
export function workersPlugin(hub: HubServices, systems: ReturnType<typeof systemsPlugin>) {
  return plugin({ name: 'web.workers', spec: workersSlice, requires: [systems] })
    .handlers((): FullHandlers<typeof workersSlice> => ({
      workers: () => hub.workers.view(),
      setWorkers: ({ data, user }) => hub.workers.set(data, user.id),
      pauseWorkerPool: ({ data, user }) => hub.workers.pause(data.pool, data.paused, user.id),
      retryWorkerTask: ({ data }) => hub.workers.retry(data.id),
      dropWorkerTask: ({ data }) => hub.workers.drop(data.id),
      addWorkerToken: ({ data, user }) => hub.workers.remote.add(data, user.id),
      revokeWorkerToken: async ({ data, user }) => { await hub.workers.remote.revoke(data.id, user.id); return hub.workers.view(); },
      removeRemoteWorker: async ({ data, user }) => { await hub.workers.remote.remove(data.id, user.id); return hub.workers.view(); },
      setSystemReplicas: async ({ data, user }) => {
        await hub.link.supervisor.replicas(data.system, data.instance ?? MAIN_INSTANCE, data.count, user.id);
        return hub.workers.view();
      },
    }));
}
