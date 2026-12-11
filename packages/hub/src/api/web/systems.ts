/**
 * The systems slice (admins only): the systems the hub knows, pairing, config, turning a system's functions and
 * renderers on and off, removing, installing, starting, stopping and upgrading systems, and importing a manifest
 * again. This plugin binds `adminOnly`.
 */
import { reject } from '@ayepi/core';
import { plugin } from '@ayepi/plugin';
import { adminRead } from './admin-actions.ts';
import { clientAddress } from '../client-address.ts';
import { systemsSlice, adminOnly, SystemView, type InstanceName, type InstanceRecord, type StoreView, type SystemCounts, type SystemName, type SystemRecord } from '@fnloom/core';
import type { HubServices } from '../../boot/index.ts';
import { type AdminOperations } from '../admin-ops.ts';
import { type FullHandlers } from './access.ts';
import { allRows } from '../../store/rows.ts';
import { defaultInstanceOf } from '../../link/status.ts';
import { maskSecrets } from '../../link/config-secrets.ts';
import { partCount } from '../system-parts.ts';
import { configAction } from '../../link/config-actions.ts';
import { storeInstance, storeOps } from '../store-ops.ts';

/** An instance as the admin pages see it: its config's secret fields as `SECRET_KEPT`. */
export function maskedInstance(record: InstanceRecord): InstanceRecord {
  return record.config === undefined ? record : { ...record, config: { ...record.config, value: maskSecrets(record.config.value) } };
}

/** How many pairing requests the admin list shows at most. */
export const MAX_PAIRINGS = 500;
import type { authPlugin } from './auth.ts';
import type { HubReads } from '../reads.ts';

/**
 * A system as the admin pages show it: without keys, with its counts (each a `count()` in the database), config type,
 * instance mode and instances, and its default instance's key, config, process and last sighting for the pages that
 * show one copy.
 */
export async function systemView(hub: Pick<HubServices, 'store'> & { readonly catalog: Pick<HubServices['catalog'], 'manifest'> }, record: SystemRecord): Promise<SystemView> {
  const system = record.name;
  const { store } = hub;
  const [manifest, rows, review, fns, context, types, refusals] = await Promise.all([
    hub.catalog.manifest(system), allRows(store.table('instances'), { where: { system } }), store.table('systemReviews').get(system),
    store.table('fns').count({ system }), store.table('context').count({ system }), store.table('types').count({ system }), store.table('refusals').count({ system }),
  ]);
  // a sealed secret field reads as SECRET_KEPT; sending that back keeps it
  const instances = rows.sort((a, b) => a.instance.localeCompare(b.instance)).map(maskedInstance);
  const main = instances.find((i) => i.instance === defaultInstanceOf(record, instances));
  const counts: SystemCounts = {
    fns, context, types, parts: await partCount(hub, system, manifest), instances: instances.filter((i) => i.status !== 'removed').length,
    pending: review?.pending?.changes.length ?? 0, refusals,
  };
  return SystemView.parse({
    ...record, keyFingerprint: main?.keyFingerprint ?? '', config: main?.config, installed: main?.installed, pairedAt: main?.pairedAt, pairedBy: main?.pairedBy,
    lastSeenAt: main?.lastSeenAt, address: main?.address,
    counts, instanceMode: record.instances ?? 'many', needsConfig: record.status === 'needs-config', configType: manifest?.config,
    ...(manifest?.configSecrets === undefined ? {} : { configSecrets: manifest.configSecrets }), ...(manifest?.store === undefined ? {} : { store: manifest.store }), instances,
  });
}

/** One instance's store for the Storage panel: the instance asked for, else the system's default instance. */
export async function storeView(hub: Pick<HubServices, 'store'> & { readonly link: Pick<HubServices['link'], 'stores'> }, system: SystemName, instance: InstanceName | undefined): Promise<StoreView> {
  return hub.link.stores.view(await storeInstance(hub, system, instance));
}

/** The systems plugin. */
export function systemsPlugin(hub: HubServices, auth: ReturnType<typeof authPlugin>, ops: AdminOperations, reads: HubReads) {
  const { store } = hub;
  return plugin({ name: 'web.systems', spec: systemsSlice, requires: [auth] })
    .middleware(adminOnly, () => async (io) => {
      if (io.ctx.user.role !== 'admin') { throw reject(403, 'ADMIN_ONLY', 'only an admin can do this'); }
      const answer = await io.next();
      // an auditable event (`AUDIT_EVENTS`): every admin-only call that succeeded, by its endpoint, with the caller's address
      const from = await clientAddress(io.req, store).catch(() => undefined);
      hub.bus.publish('admin.action', { by: io.ctx.user.id, endpoint: io.route.name, read: adminRead(io.route.name), ...(from === undefined ? {} : { from }) });
      return answer;
    })
    .handlers((): FullHandlers<typeof systemsSlice> => ({
      systems: ({ data, user }) => reads.systems_list(data, user),
      system: ({ data, user }) => reads.system_get(data, user),
      pairings: async (io) => {
        const { status } = io.data;
        return (await store.table('pairings').find({ ...(status === undefined ? {} : { where: { status } }), order: [['createdAt', 'desc']], limit: MAX_PAIRINGS })).items;
      },
      approvePairing: ({ data, user }) => ops.approve_pairing(data, user.id),
      createPairingToken: ({ data, user }) => ops.create_pairing_token(data, user.id),
      configureSystem: ({ data, user }) => ops.configure_system(data, user.id),
      configAction: ({ data, user }) => configAction(hub, data, user.id),
      enableSystem: ({ data, user }) => ops.enable_system(data, user.id),
      switchItem: ({ data, user }) => ops.switch_item(data, user.id),
      switchPart: ({ data, user }) => hub.link.lifecycle.switchPart(data, user.id),
      removeSystem: ({ data, user }) => ops.remove_system(data, user.id),
      installSystem: ({ data, user }) => ops.install_system(data, user.id),
      startSystem: ({ data, user }) => ops.start_system(data, user.id),
      stopSystem: ({ data, user }) => ops.stop_system(data, user.id),
      restartSystem: ({ data, user }) => ops.restart_system(data, user.id),
      upgradeSystem: ({ data, user }) => ops.upgrade_system(data, user.id),
      reimport: ({ data, user }) => ops.system_reimport(data, user.id),
      systemStore: ({ data }) => storeView(hub, data.system, data.instance),
      systemStoreMove: ({ data, user }) => ops.system_store_move(data, user.id),
      systemStoreMoveState: ({ data }) => storeOps(hub).moveState(data),
      systemStoreMoveAnswer: ({ data, user }) => ops.system_store_move_answer(data, user.id),
      systemStoreBackups: ({ data }) => storeOps(hub).backups(data),
      systemStoreBackupDelete: ({ data, user }) => ops.system_store_backup_delete(data, user.id),
    }));
}
