/** A person's own ChatGPT plan: how it is, connecting it and disconnecting it (`models/chatgpt.ts`). */
import { plugin } from '@ayepi/plugin';
import { chatgptPlanSlice } from '@fnloom/core';
import type { HubServices } from '../../boot/index.ts';
import type { FullHandlers } from './access.ts';
import type { authPlugin } from './auth.ts';

/** The ChatGPT plan plugin. Everyone, each for themselves. */
export function chatgptPlanPlugin(hub: HubServices, auth: ReturnType<typeof authPlugin>) {
  const plans = () => hub.models.chatgpt;
  return plugin({ name: 'web.chatgpt-plan', spec: chatgptPlanSlice, requires: [auth] })
    .handlers((): FullHandlers<typeof chatgptPlanSlice> => ({
      chatgptPlan: ({ user }) => plans().view(user.id),
      startChatgptSignIn: ({ data, user }) => plans().start(user.id, data.other),
      chatgptSignIn: ({ data, user }) => plans().status(user.id, data.id),
      finishChatgptSignIn: ({ data, user }) => plans().finish(user.id, data.id, data.address),
      cancelChatgptSignIn: ({ data, user }) => ({ ok: plans().cancel(user.id, data.id) }),
      disconnectChatgptPlan: ({ user }) => plans().disconnect(user.id),
    }));
}
