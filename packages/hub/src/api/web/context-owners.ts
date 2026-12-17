/**
 * The context owners slice, for the Context page: the group tree and its rules,
 * edits, moves and owners, an item's history and reverting it, proposals and deciding them, the sweep, and a group as
 * a context folder. Each endpoint runs the operation its hub fn runs (`hub/ctx_groups`, `hub/ctx_edit`, …), as the
 * signed-in person (with no run, so a person's write is never a model's), so the page and the chat do the same.
 */
import { plugin } from '@ayepi/plugin';
import { contextOwnersSlice } from '@fnloom/core';
import type { HubServices } from '../../boot/index.ts';
import type { Asking } from '../../resources/index.ts';
import type { FullHandlers } from './access.ts';
import type { authPlugin } from './auth.ts';

/** The longest a sweep from the page waits for its model calls, in all (ms). */
const SWEEP_WAIT = 15 * 60_000;

/** The context owners plugin. */
export function contextOwnersPlugin(hub: HubServices, auth: ReturnType<typeof authPlugin>) {
  return plugin({ name: 'web.contextOwners', spec: contextOwnersSlice, requires: [auth] })
    .handlers((): FullHandlers<typeof contextOwnersSlice> => {
      const as = (user: { readonly id: Asking['actor']; readonly role: string }): Asking => ({ actor: user.id, admin: user.role === 'admin' });
      const { owners, sweep, folders, groupDeletion } = hub.resources;
      return {
        contextGroups: ({ user }) => owners.tree(as(user)),
        addContextGroup: ({ data, user }) => owners.addGroup(data, as(user)),
        updateContextGroup: ({ data, user }) => owners.updateGroup(data, as(user)),
        removeContextGroup: ({ data, user }) => owners.removeGroup(data, as(user)),
        switchContextGroup: ({ data, user }) => owners.switchGroup(data, as(user)),
        deleteContextGroup: ({ data, user }) => groupDeletion.delete(data, as(user)),
        editContext: ({ data, user }) => owners.edit(data, as(user)),
        moveContext: ({ data, user }) => owners.move(data, as(user)),
        setContextOwner: ({ data, user }) => owners.setOwner(data, as(user)),
        contextHistory: ({ data, user }) => owners.historyPage(data, as(user)),
        revertContext: ({ data, user }) => owners.revert(data, as(user)),
        contextProposals: ({ data, user }) => owners.proposals(data, as(user)),
        decideProposals: ({ data, user }) => owners.decide(data, as(user)),
        sweepContext: ({ data, user }) => sweep.sweep(data, as(user), AbortSignal.timeout(SWEEP_WAIT)),
        exportContextGroup: ({ data, user }) => folders.export(data, as(user)),
        importContextGroup: ({ data, user }) => folders.import(data, as(user)),
      };
    });
}
