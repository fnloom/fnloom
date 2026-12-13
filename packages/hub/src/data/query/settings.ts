/**
 * The hub data query's admin settings (`core/records-query.ts`, the hub option `recordsQuery`): read with the defaults
 * filled in, and set by an admin (Admin › Limits › Data query). A field left out goes back to its default.
 */
import { RECORDS_QUERY_DEFAULTS, RECORDS_QUERY_OPTION, recordsQueryEffective, type ActorId, type RecordsQueryEffective, type RecordsQuerySettings, type RecordsQuerySettingsView } from '@fnloom/core';
import type { HubStore } from '../../store/index.ts';

/** The stored settings, and who set them when (none stored: all defaults). */
export async function readRecordsQuerySettings(store: HubStore): Promise<{ value: RecordsQuerySettings; setBy?: ActorId; updatedAt?: number }> {
  const row = await store.table('hubOptions').get(RECORDS_QUERY_OPTION);
  return row?.key === RECORDS_QUERY_OPTION ? { value: row.value, setBy: row.setBy, updatedAt: row.updatedAt } : { value: {} };
}

/** The settings in force. */
export async function recordsQueryLimits(store: HubStore): Promise<RecordsQueryEffective> {
  return recordsQueryEffective((await readRecordsQuerySettings(store)).value);
}

/** The settings as Admin › Limits shows them. */
export function recordsQueryView(stored: { value: RecordsQuerySettings; setBy?: ActorId | undefined; updatedAt?: number | undefined }): RecordsQuerySettingsView {
  return {
    value: stored.value, effective: recordsQueryEffective(stored.value), defaults: { ...RECORDS_QUERY_DEFAULTS },
    ...(stored.setBy === undefined ? {} : { setBy: stored.setBy }), ...(stored.updatedAt === undefined ? {} : { updatedAt: stored.updatedAt }),
  };
}

/** Keep an admin's settings (only the fields set). */
export async function setRecordsQuerySettings(store: HubStore, value: RecordsQuerySettings, by: ActorId, now: number): Promise<RecordsQuerySettingsView> {
  const kept: RecordsQuerySettings = {
    ...(value.timeLimit === undefined ? {} : { timeLimit: value.timeLimit }),
    ...(value.costLimit === undefined ? {} : { costLimit: value.costLimit }),
    ...(value.typesBudget === undefined ? {} : { typesBudget: value.typesBudget }),
  };
  await store.table('hubOptions').put({ key: RECORDS_QUERY_OPTION, value: kept, setBy: by, updatedAt: now });
  return recordsQueryView({ value: kept, setBy: by, updatedAt: now });
}
