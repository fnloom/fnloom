/** Callers for who sees which model a chat uses (`core/model-visibility.ts`): the setting for everyone signed in, its switch for admins. */
import type { Hub } from './client.ts';

/** Make the model-visibility callers. */
export function modelVisibilityApi(hub: Hub) {
  return {
    modelVisibility: hub.caller('modelVisibility', { dedupe: true }),
    setModelVisibility: hub.caller('setModelVisibility'),
  };
}

/** The model-visibility callers. */
export type ModelVisibilityApi = ReturnType<typeof modelVisibilityApi>;
