/**
 * The admin reads slice (admins only): what the settings endpoints set (budgets with their spend, priority rules,
 * policies, model categories, actor settings), the models providers offer, a system's fns, other parts and output, the limits any
 * person would get, browsing runs, LLM calls and resources, and removing a rule. While installed it relays each
 * system's new output lines as the `systemLog` event. `adminOnly` is bound by the systems plugin it requires.
 */
import { signInLimits } from '../identities.ts';
import { PeopleRules } from '../../access/people.ts';
import { proxyTrust } from '../client-address.ts';
import { reject } from '@ayepi/core';
import { plugin } from '@ayepi/plugin';
import {
  adminSlice, onChatGPTPlan, UserView, type BudgetView, type LlmSummary, type SettingView, type TableName,
} from '@fnloom/core';
import type { HubServices } from '../../boot/index.ts';
import { allRows } from '../../store/rows.ts';
import { hubWorkSpend } from '../../execution/spend.ts';
import { userInfo, type FullHandlers } from './access.ts';
import type { AdminOperations } from '../admin-ops.ts';
import type { HubReads } from '../reads.ts';
import { systemParts } from '../system-parts.ts';
import type { systemsPlugin } from './systems.ts';

/** How many rows a page holds when not asked. */
const PAGE_SIZE = 50;

/** Every row of a small table (rules, categories). */
function all<T extends TableName>(hub: Pick<HubServices, 'store'>, table: T) {
  return allRows(hub.store.table(table));
}

/** The admin reads plugin. */
export function adminPlugin(hub: HubServices, systems: ReturnType<typeof systemsPlugin>, ops: AdminOperations, reads: HubReads) {
  const { store, catalog } = hub;
  return plugin({ name: 'web.admin', spec: adminSlice, requires: [systems] })
    .lifecycle((ctx) => {
      let stop: (() => void) | undefined;
      return {
        up: () => { stop = hub.bus.subscribe('system.output', ({ system, line }) => { ctx.emit('systemLog', { system }, line); }); },
        stop: () => { stop?.(); },
      };
    })
    .handlers((): FullHandlers<typeof adminSlice> => ({
      systemFns: ({ data, user }) => reads.system_fns(data, user),
      systemParts: ({ data }) => systemParts(hub, data.system),
      systemLogs: ({ data, user }) => reads.system_logs(data, user),
      models: async (io) => {
        const data = io.data;
        const models = (await hub.execution.llm.models()).filter((model) => !onChatGPTPlan(model));
        if (data.provider === undefined) { return models; }
        const record = await store.table('providers').get(data.provider);
        return record === undefined ? [] : models.filter((model) => model.provider === record.config.provider);
      },
      zdr: () => hub.models.zdr.view(),
      modelsSync: () => hub.models.sync.view(),
      signInLimits: async () => ({ limits: await signInLimits(hub.store), proxy: await proxyTrust(hub.store) }),
      modelCategories: () => all(hub, 'modelCategories'),
      budgets: async () => {
        const now = hub.clock();
        const rules = await all(hub, 'budgets');
        return Promise.all(rules.map(async (rule): Promise<BudgetView> => ({ ...rule, spent: await hub.execution.ledger.spent(rule, { now }) })));
      },
      hubWork: () => hubWorkSpend(hub.store, hub.clock()),
      priorityRules: () => all(hub, 'priorityRules'),
      resolveLimits: async ({ data }) => {
        const actor = await store.table('actors').get(data.user);
        if (actor?.kind !== 'user') { throw reject(404, 'USER_NOT_FOUND', `no user ${data.user}`); }
        await new PeopleRules({ store, capabilities: hub.capabilities }).onlyOwn([actor.id]);
        return hub.execution.limits.resolve({ user: await userInfo(hub, UserView.parse(actor)), ...(data.session === undefined ? {} : { session: data.session }) });
      },
      policies: () => all(hub, 'policies'),
      // on a hub for one person, the people it keeps are never named (to a model reading these as a hub fn either)
      actors: async (io) => {
        const { kind } = io.data;
        const shown = await new PeopleRules({ store, capabilities: hub.capabilities }).shownActors();
        return (await all(hub, 'actors')).filter((actor) => (kind === undefined || actor.kind === kind) && shown(actor));
      },
      actorSettings: async () => {
        const declared = (await catalog.entries('settings')).map((entry): SettingView => ({
          setting: entry.name, system: entry.system, decl: entry.decl,
        }));
        const shown = await new PeopleRules({ store, capabilities: hub.capabilities }).shownActors();
        const actors = new Map((await all(hub, 'actors')).map((actor) => [actor.id, actor]));
        const values = (await all(hub, 'actorSettings')).filter((value) => { const actor = actors.get(value.actor); return actor === undefined || shown(actor); });
        return { declared, values };
      },
      runs: ({ data, user }) => reads.runs_list(data, user),
      llmCalls: async (io) => {
        const data = io.data;
        if (data.query !== undefined) { return reads.lists.page('llmCalls', data.query, io.user); }
        const page = await store.table('llmInteractions').find({
          order: [['queuedAt', 'desc']], limit: data.limit ?? PAGE_SIZE, ...(data.cursor === undefined ? {} : { cursor: data.cursor }),
        });
        return { ...page, items: page.items.map(({ request: _request, response: _response, ...summary }): LlmSummary => summary) };
      },
      resources: async (io) => {
        const data = io.data;
        if (data.query !== undefined) { return reads.lists.page('resources', data.query, io.user); }
        return store.table('resources').find({ order: [['seenAt', 'desc']], limit: data.limit ?? PAGE_SIZE, ...(data.cursor === undefined ? {} : { cursor: data.cursor }) });
      },
      removeRule: ({ data, user }) => ops.remove_rule(data, user.id),
      indexStatus: () => hub.index.indexer.status(),
    }));
}
