/** Callers for Settings › Updates (admins). */
import type { Hub } from './client.ts';

/** Make the update callers. */
export function updatesApi(hub: Hub) {
  return {
    updates: hub.caller('updates'),
    checkUpdates: hub.caller('checkUpdates'),
    setUpdateSettings: hub.caller('setUpdateSettings'),
    checkCompatibility: hub.caller('checkCompatibility'),
    installUpdate: hub.caller('installUpdate'),
    answerUpdateAsk: hub.caller('answerUpdateAsk'),
    stopUpdateWork: hub.caller('stopUpdateWork'),
    moveUpdateWork: hub.caller('moveUpdateWork'),
    finishUpdateDrain: hub.caller('finishUpdateDrain'),
    updateActionDone: hub.caller('updateActionDone'),
    rollbackUpdate: hub.caller('rollbackUpdate'),
    restoreUpdateBackup: hub.caller('restoreUpdateBackup'),
  };
}

/** The update callers. */
export type UpdatesApi = ReturnType<typeof updatesApi>;
