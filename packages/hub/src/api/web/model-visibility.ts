/**
 * Which model a chat uses (`chat/model-visibility.ts`): the setting saying who sees model names, a chat's model for its
 * status bar and the models behind its answers, for everyone signed in (names blanked for someone the setting hides
 * them from); setting it for admins.
 */
import { plugin } from '@ayepi/plugin';
import { modelVisibilitySlice, ModelChoice, type ModelVisibilityView, type Session } from '@fnloom/core';
import { LlmPayloadType, parseValue } from '@fnloom/sdk';
import type { HubServices } from '../../boot/index.ts';
import { answerModels, chatModel, ModelNames, readModelVisibility, seesModels, setModelVisibility, type StoredModelVisibility } from '../../chat/model-visibility.ts';
import { readingFor } from '../../store/acting.ts';
import { visibleSession, type FullHandlers, type Viewer } from './access.ts';
import type { systemsPlugin } from './systems.ts';

/** The agent fn's own model choice, when it is an llm agent that makes one. */
export async function agentModelOf(hub: Pick<HubServices, 'catalog'>, session: Session): Promise<ModelChoice | undefined> {
  const fn = await hub.catalog.fn(session.agent);
  if (fn === undefined) return undefined;
  try {
    return ModelChoice.optional().parse(parseValue(LlmPayloadType, fn.decl.payload).model);
  } catch {
    // not an llm agent (or a payload that doesn't parse): it chooses no model
    return undefined;
  }
}

/** The model-visibility plugin. Requires the systems plugin, which binds `adminOnly`. */
export function modelVisibilityPlugin(hub: HubServices, systems: ReturnType<typeof systemsPlugin>) {
  const { store } = hub;
  const view = async (stored: StoredModelVisibility, user: Viewer): Promise<ModelVisibilityView> => ({ ...stored, shown: await seesModels(store, user) });
  return plugin({ name: 'web.model-visibility', spec: modelVisibilitySlice, requires: [systems] })
    .handlers((): FullHandlers<typeof modelVisibilitySlice> => ({
      modelVisibility: async ({ user }) => view(await readModelVisibility(store), user),
      chatModel: async ({ data, user }) => {
        const session = await readingFor(user, () => visibleSession(hub, data.session, user));
        const explain = hub.execution.models?.explain.bind(hub.execution.models);
        return chatModel({ store, agentModel: (s) => agentModelOf(hub, s), explain }, session, await ModelNames.for(store, user));
      },
      answerModels: async ({ data, user }) => {
        await readingFor(user, () => visibleSession(hub, data.session, user));
        return answerModels(store, data.session, data.messages, await ModelNames.for(store, user));
      },
      setModelVisibility: async ({ data, user }) => view(await setModelVisibility(store, data.value, user.id, hub.clock()), user),
    }));
}
