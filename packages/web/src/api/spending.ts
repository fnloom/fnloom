/** Callers for spending: a person's own spending and the setting for everyone signed in; spend by group, tool usage and the setting's switch for admins. */
import type { Hub } from './client.ts';

/** Make the spending callers. */
export function spendingApi(hub: Hub) {
  return {
    spendingVisibility: hub.caller('spendingVisibility', { dedupe: true }),
    setSpendingVisibility: hub.caller('setSpendingVisibility'),
    mySpending: hub.caller('mySpending', { lastOnly: true }),
    spending: hub.caller('spending', { lastOnly: true }),
    toolUsage: hub.caller('toolUsage', { lastOnly: true }),
  };
}

/** The spending callers. */
export type SpendingApi = ReturnType<typeof spendingApi>;
