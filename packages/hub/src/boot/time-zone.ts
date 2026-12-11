/**
 * The hub's default time zone (`core/identity.ts`): the admin's setting (the hub option `HUB_TIME_ZONE_OPTION`,
 * Settings › Hub) wins, else `FNLOOM_TIME_ZONE`, else the machine's zone. Boot applies it once the store opens, and a
 * change applies at once (`setHubPlace`), so people the hub has no zone for yet and work with no person behind it
 * follow it.
 */
import { reject } from '@ayepi/core';
import { HUB_TIME_ZONE_OPTION, type ActorId, type HubTimeZoneView } from '@fnloom/core';
import type { HubStore } from '../store/index.ts';
import { knownZone, machineZone, setHubPlace } from '../execution/time.ts';

/** The zone in use: the stored setting (a known zone), else the env's (a known zone), else the machine's. */
export function hubZoneOf(setting: string | undefined, env: string | undefined, machine = machineZone()): HubTimeZoneView {
  const envZone = env === undefined || env === '' ? undefined : env;
  const base = { ...(envZone === undefined ? {} : { env: envZone }), machine };
  if (setting !== undefined && knownZone(setting)) return { timeZone: setting, source: 'setting', ...base };
  if (envZone !== undefined && knownZone(envZone)) return { timeZone: envZone, source: 'env', ...base };
  return { timeZone: knownZone(machine) ? machine : 'UTC', source: 'machine', ...base };
}

/** Read the stored setting and the env, and make the result the hub's default place. */
export async function applyHubTimeZone(store: HubStore, env: string | undefined): Promise<HubTimeZoneView> {
  const row = await store.table('hubOptions').get(HUB_TIME_ZONE_OPTION);
  const view = hubZoneOf(row?.key === HUB_TIME_ZONE_OPTION ? row.value : undefined, env);
  setHubPlace({ timeZone: view.timeZone });
  return view;
}

/** Set the admin's zone (refused, 400, when the platform doesn't know it), or clear it (`null`); applied at once. */
export async function setHubTimeZone(store: HubStore, env: string | undefined, timeZone: string | null, by: ActorId, now: number): Promise<HubTimeZoneView> {
  if (timeZone === null) {
    await store.table('hubOptions').remove(HUB_TIME_ZONE_OPTION);
  } else {
    if (!knownZone(timeZone)) throw reject(400, 'UNKNOWN_TIME_ZONE', `${timeZone} is not a time zone this hub knows`);
    await store.table('hubOptions').put({ key: HUB_TIME_ZONE_OPTION, value: timeZone, setBy: by, updatedAt: now });
  }
  return applyHubTimeZone(store, env);
}
