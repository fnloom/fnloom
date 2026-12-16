/** Callers for your own ChatGPT plan (`core/chatgpt-plan.ts`). */
import type { Hub } from './client.ts';

/** Make the ChatGPT plan callers. */
export function chatgptPlanApi(hub: Hub) {
  return {
    view: hub.caller('chatgptPlan', { dedupe: true }),
    start: hub.caller('startChatgptSignIn'),
    status: hub.caller('chatgptSignIn'),
    finish: hub.caller('finishChatgptSignIn'),
    cancel: hub.caller('cancelChatgptSignIn'),
    disconnect: hub.caller('disconnectChatgptPlan'),
  };
}

/** The ChatGPT plan callers. */
export type ChatGPTPlanApi = ReturnType<typeof chatgptPlanApi>;
