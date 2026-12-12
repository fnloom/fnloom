/**
 * The settings slice (admins only): model providers (keys stored encrypted as secrets), model categories, budgets,
 * priority rules, policies, actor settings (checked against the setting's declared gin type), sign-in limits and the hub
 * data query's limits (`data/query/settings.ts`). The
 * writes are the admin operations (`api/admin-ops.ts`), which the hub's admin fns run too.
 */
import { plugin } from '@ayepi/plugin';
import { settingsSlice } from '@fnloom/core';
import type { HubServices } from '../../boot/index.ts';
import { providerViews, type AdminOperations } from '../admin-ops.ts';
import { readRecordsQuerySettings, recordsQueryView, setRecordsQuerySettings } from '../../data/query/settings.ts';
import type { FullHandlers } from './access.ts';
import type { systemsPlugin } from './systems.ts';

/** The settings plugin. Requires the systems plugin, which binds `adminOnly`. */
export function settingsPlugin(hub: HubServices, systems: ReturnType<typeof systemsPlugin>, ops: AdminOperations) {
  return plugin({ name: 'web.settings', spec: settingsSlice, requires: [systems] })
    .handlers((): FullHandlers<typeof settingsSlice> => ({
      configureProvider: ({ data, user }) => ops.configure_provider(data, user.id),
      testProvider: ({ data, user }) => ops.test_provider(data, user.id),
      providers: () => providerViews(hub),
      setModelCategory: ({ data, user }) => ops.set_model_category(data, user.id),
      setBudget: ({ data, user }) => ops.set_budget(data, user.id),
      setPriority: ({ data, user }) => ops.set_priority(data, user.id),
      setPolicy: ({ data, user }) => ops.set_policy(data, user.id),
      setActorSetting: ({ data, user }) => ops.set_actor_setting(data, user.id),
      setSignInLimits: ({ data, user }) => ops.set_sign_in_limits(data, user.id),
      setProxyTrust: ({ data, user }) => ops.set_proxy_trust(data, user.id),
      setZdr: ({ data, user }) => hub.models.zdr.set(data, user.id),
      setModelsSync: ({ data, user }) => hub.models.sync.set(data, user.id),
      updateModels: ({ user }) => hub.models.sync.syncNow(user.id),
      recordsQuerySettings: async () => recordsQueryView(await readRecordsQuerySettings(hub.store)),
      setRecordsQuerySettings: ({ data, user }) => setRecordsQuerySettings(hub.store, data.value, user.id, hub.clock()),
    }));
}
