/**
 * Spending (`metrics/spending.ts`): a chat's whole cost for its status bar, a person's own spending, and the hub option
 * that says what people who aren't admins see of it, for everyone signed in; spend by provider, model, person and
 * chat, tool usage and setting the option for admins. A chat's cost reads as hidden for someone who isn't an admin
 * when the hub shows people no spending.
 */
import { reject } from '@ayepi/core';
import { plugin } from '@ayepi/plugin';
import { spendingSlice } from '@fnloom/core';
import type { HubServices } from '../../boot/index.ts';
import { hiddenCost, readSpendingVisibility, sessionCost, setSpendingVisibility, spendReport, toolUsage, withChatTitles } from '../../metrics/spending.ts';
import { visibleSession, type FullHandlers } from './access.ts';
import { placeOf } from '../../execution/time.ts';
import type { systemsPlugin } from './systems.ts';

/** The spending plugin. Requires the systems plugin, which binds `adminOnly`. */
export function spendingPlugin(hub: HubServices, systems: ReturnType<typeof systemsPlugin>) {
  const { store } = hub;
  const shows = async (user: { readonly role: string }): Promise<boolean> => user.role === 'admin' || (await readSpendingVisibility(store)).value !== 'off';
  return plugin({ name: 'web.spending', spec: spendingSlice, requires: [systems] })
    .handlers((): FullHandlers<typeof spendingSlice> => ({
      sessionCost: async ({ data, user }) => {
        await visibleSession(hub, data.session, user);
        if (user.role === 'admin') return sessionCost(store, data.session);
        const visibility = (await readSpendingVisibility(store)).value;
        if (visibility === 'off') return hiddenCost();
        const cost = await sessionCost(store, data.session);
        return visibility === 'own' ? { ...cost, limitsHidden: true } : cost;
      },
      spendingVisibility: () => readSpendingVisibility(store),
      mySpending: async ({ data, user }) => {
        if (!await shows(user)) throw reject(403, 'SPENDING_HIDDEN', 'This hub doesn’t show people their spending.');
        return withChatTitles(store, await spendReport(store, { by: data.by, period: data.period, now: hub.clock(), actor: user.id, timeZone: placeOf(user).timeZone }));
      },
      // "today" is the viewer's day, wherever the hub runs
      spending: async ({ data, user }) => withChatTitles(store, await spendReport(store, { by: data.by, period: data.period, now: hub.clock(), timeZone: placeOf(user).timeZone })),
      setSpendingVisibility: ({ data, user }) => setSpendingVisibility(store, data.value, user.id, hub.clock()),
      toolUsage: ({ data, user }) => toolUsage(store, data, hub.clock(), placeOf(user).timeZone),
    }));
}
