/** Settings › Updates over the web API (admins; the owner on a personal hub). */
import { plugin } from '@ayepi/plugin';
import { updateInfoSlice, updatesSlice } from '@fnloom/core';
import type { FullHandlers } from '../api/web/access.ts';
import type { systemsPlugin } from '../api/web/systems.ts';
import type { authPlugin } from '../api/web/auth.ts';
import type { UpdateService } from './service.ts';

/** What anyone signed in may ask about updates (the chat fns `hub/update_status` and `hub/update_notes` read the same). */
export function updateInfoPlugin(updates: () => UpdateService, auth: ReturnType<typeof authPlugin>) {
  return plugin({ name: 'web.update-info', spec: updateInfoSlice, requires: [auth] })
    .handlers((): FullHandlers<typeof updateInfoSlice> => ({
      updateStatus: ({ user }) => updates().status(user.role === 'admin'),
      updateNotes: ({ data }) => Promise.resolve(updates().notes(data)),
    }));
}

/** The updates plugin. Requires the systems plugin, which binds `adminOnly`. */
export function updatesPlugin(updates: () => UpdateService, systems: ReturnType<typeof systemsPlugin>) {
  return plugin({ name: 'web.updates', spec: updatesSlice, requires: [systems] })
    .handlers((): FullHandlers<typeof updatesSlice> => ({
      updates: () => updates().view(),
      checkUpdates: async () => { await updates().check(true); return updates().view(); },
      setUpdateSettings: async ({ data }) => { await updates().setSettings(data); return updates().view(); },
      checkCompatibility: async () => { await updates().checkCompatibility(); return updates().view(); },
      installUpdate: async ({ data, user }) => { await updates().install(data, user.id); return updates().view(); },
      answerUpdateAsk: async ({ data, user }) => { await updates().answer(data.ask, data.answer, user.id); return updates().view(); },
      stopUpdateWork: async ({ data, user }) => { await updates().stopWork(data.run, user.id); return updates().view(); },
      moveUpdateWork: async ({ data }) => { await updates().moveWork(data.run); return updates().view(); },
      finishUpdateDrain: async ({ user }) => { await updates().finishDrain(user.id); return updates().view(); },
      updateActionDone: async ({ data, user }) => { await updates().actionDone(data.id, data.skip, user.id); return updates().view(); },
      rollbackUpdate: async ({ user }) => { await updates().rollback(user.id); return updates().view(); },
      restoreUpdateBackup: async ({ user }) => { await updates().restore(user.id); return updates().view(); },
    }));
}
