/**
 * The context sources slice, for the Context page's Sources tab: the kinds, the sources a person may see, adding,
 * changing and removing one, syncing (and dry runs), the browser's pages of names and uploaded files, the ledger and
 * a person's decisions, re-evaluating, pausing, rolling back, releasing held files, versions and the audit. Each runs as
 * the signed-in person (with no run, so a person's decision is never a model's); the sources service checks their level
 * in each source's group.
 */
import { plugin } from '@ayepi/plugin';
import { reject } from '@ayepi/core';
import { CONNECTION_NEEDED, ConnectionNeeded, contextSourcesSlice, type ProviderToken } from '@fnloom/core';
import type { HubServices } from '../../boot/index.ts';
import type { Asking } from '../../resources/index.ts';
import type { FullHandlers } from './access.ts';
import type { authPlugin } from './auth.ts';

/** The context sources plugin. */
export function contextSourcesPlugin(hub: HubServices, auth: ReturnType<typeof authPlugin>) {
  return plugin({ name: 'web.contextSources', spec: contextSourcesSlice, requires: [auth] })
    .handlers((): FullHandlers<typeof contextSourcesSlice> => {
      const as = (user: { readonly id: Asking['actor']; readonly role: string }): Asking => ({ actor: user.id, admin: user.role === 'admin' });
      const { sources } = hub.resources;
      return {
        sourceKinds: () => Promise.resolve(sources.kindsList()),
        sourceChoices: async ({ data, user }) => {
          const systems = sources.kinds.systems;
          if (systems === undefined || sources.kinds.get(data.kind)?.system === undefined) throw reject(404, 'NOT_FOUND', `no system offers ${data.kind} sources on this hub`);
          // the person's own sign-in only: a connection that isn't theirs is refused as gone
          let connection: ProviderToken | undefined;
          try {
            connection = data.connection === undefined ? undefined : await hub.connections.providerToken(data.connection, user.id);
          } catch (error) {
            if (error instanceof ConnectionNeeded) throw reject(409, CONNECTION_NEEDED, error.message);
            throw error;
          }
          try {
            return await systems.choices(data.kind, data.field, data.location, connection, data.parent, as(user));
          } catch (error) {
            if (error instanceof ConnectionNeeded) throw reject(409, CONNECTION_NEEDED, error.message);
            throw error;
          }
        },
        contextSources: ({ data, user }) => sources.list(data, as(user)),
        contextSource: ({ data, user }) => sources.get(data.id, as(user)),
        addContextSource: ({ data, user }) => sources.add(data, as(user)),
        updateContextSource: ({ data, user }) => sources.update(data, as(user)),
        removeContextSource: ({ data, user }) => sources.remove(data.id, as(user)),
        syncContextSource: ({ data, user }) => sources.sync(data, as(user)),
        previewSourceList: ({ data, user }) => sources.previewList(data, as(user)),
        sourceListPage: ({ data, user }) => sources.listPage(data, as(user)),
        sourceWanted: ({ data, user }) => sources.wanted(data, as(user)),
        sourceFileReady: ({ data, user }) => sources.fileReady(data, as(user)),
        sourceFiles: ({ data, user }) => sources.files(data, as(user)),
        decideSourceFiles: ({ data, user }) => sources.decide(data, as(user)),
        reevaluateSource: ({ data, user }) => sources.reevaluate(data, as(user)),
        pauseContextSources: ({ data, user }) => sources.pause(data, as(user)),
        rollbackSource: ({ data, user }) => sources.rollback(data, as(user)),
        releaseSourceFile: ({ data, user }) => sources.release(data, as(user)),
        sourceSyncs: ({ data, user }) => sources.syncs(data, as(user)),
        sourceAudit: ({ data, user }) => sources.audit(data, as(user)),
      };
    });
}
