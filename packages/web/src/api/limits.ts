/** Callers for limits: the admin's ceilings, changing a limit, asking for more room, and subagents' views. */
import type { Hub } from './client.ts';

/** Make the limits callers. */
export function limitsApi(hub: Hub) {
  return {
    limitSettings: hub.caller('limitSettings', { dedupe: true }),
    setLimitSettings: hub.caller('setLimitSettings'),
    changeLimit: hub.caller('changeLimit'),
    requestLimit: hub.caller('requestLimit'),
    subagentView: hub.caller('subagentView'),
    subagentChats: hub.caller('subagentChats'),
  };
}

/** The limits callers. */
export type LimitsApi = ReturnType<typeof limitsApi>;
