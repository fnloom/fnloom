/** Callers for spending (each panel asks with its own `Loaded`, which keeps only its latest answer; a shared `lastOnly` would cancel the other panels' asks): a person's own spending and the setting for everyone signed in; spend by group, tool usage and the setting's switch for admins. */
import type { Hub } from './client.ts';

/** Make the spending callers. */
export function spendingApi(hub: Hub) {
  return {
    spendingVisibility: hub.caller('spendingVisibility', { dedupe: true }),
    setSpendingVisibility: hub.caller('setSpendingVisibility'),
    /** The request cost warning's threshold (Settings › Hub), read and set by admins. */
    requestWarning: hub.caller('requestWarning', { dedupe: true }),
    setRequestWarning: hub.caller('setRequestWarning'),
    mySpending: hub.caller('mySpending'),
    spending: hub.caller('spending'),
    toolUsage: hub.caller('toolUsage'),
  };
}

/** The spending callers. */
export type SpendingApi = ReturnType<typeof spendingApi>;
