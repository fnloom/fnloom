/**
 * Builds the data module (build 8): the data service over the hub store, and the hub link's data endpoints, each
 * answered as the person of the run it names (its turn's user), or as the asking system's own actor without a run.
 */
import { ApiError, spec } from '@ayepi/core';
import { PeopleRules } from '../access/people.ts';
import { plugin } from '@ayepi/plugin';
import { hubLinkSpec, type LinkSession, type RecordId, type RecordsSaved, type RunId } from '@fnloom/core';
import type { HubServices, ModuleFactory } from '../boot/index.ts';
import { askingOf } from '../link/reads.ts';
import type { DataAsker } from './index.ts';
import { RecordIndexSync } from './indexes.ts';
import { StoreDataService } from './service.ts';
import { DataQueryService } from './query/service.ts';
import { recordsQueryLimits } from './query/settings.ts';
import { moveDatabaseQueries } from './query/migrate.ts';
import { dataStep, HUB_DATA_STEPS, runDataSteps } from '../store/data-steps.ts';
import { HUB_INFO } from '../boot/info.ts';

const endpoints = hubLinkSpec.endpoints;

/** The slice of `hubLinkSpec` this module answers (capability `data`). */
export const DATA_LINK_SPEC = spec({
  endpoints: {
    records: endpoints.records, record: endpoints.record, recordTable: endpoints.recordTable, saveRecord: endpoints.saveRecord, removeRecord: endpoints.removeRecord,
    recordsGet: endpoints.recordsGet, recordsSave: endpoints.recordsSave, recordsRemove: endpoints.recordsRemove,
  },
});

/** Who a system's data call acts as: the run's person, or the system's own actor; the system writes either way. */
async function systemAsker(hub: HubServices, link: LinkSession, run: RunId | undefined): Promise<DataAsker> {
  const asking = await askingOf(hub.store, link, run);
  return { actor: asking.actor, access: await hub.access.scope(asking.actor), system: link.system, run: asking.run };
}

/** The data module's factory. Other modules are read inside its methods, never while it is built. */
export const dataModule: ModuleFactory<'data'> = ({ hub }) => {
  // the hub data query (`hub/records_*`): queries of any shape over the records, read as the asker
  const query = new DataQueryService({
    store: hub.store, catalog: { type: (name) => hub.catalog.type(name), entries: (section, filter) => hub.catalog.entries(section, filter) },
    search: () => hub.index.search, settings: hub.settings.dataEnv, limits: () => recordsQueryLimits(hub.store), clock: () => hub.clock(),
    // the systems that serve queries over their own types (`queryValidate`, `queryRun`)
    link: () => hub.link.connections,
  });
  const service = new StoreDataService({
    query,
    store: hub.store, catalog: { type: (name) => hub.catalog.type(name), entries: (section, filter) => hub.catalog.entries(section, filter), check: (system, type, value) => hub.catalog.check(system, type, value) },
    indexer: () => hub.index.indexer, search: () => hub.index.search, settings: hub.settings.dataEnv, clock: () => hub.clock(),
    people: new PeopleRules({ store: hub.store, capabilities: hub.capabilities }),
    // the type's own system hears of the changes made outside it (`link/events.ts`)
    changed: (change) => { hub.bus.publish('record.changed', { change }); },
    // an auditable event: what a removal did to the records that named it
    refsApplied: (event) => { hub.bus.publish('record.refs', event); },
    // each change's hub event, written in its own transaction (`events/records.ts`)
    events: () => hub.events.records,
    uses: () => hub.resources.uses,
  });
  const indexes = new RecordIndexSync(hub);
  return {
    services: service,
    // the indexes stored types ask for (declared refs, listed fields), made at start and whenever the types change
    hooks: {
      work: {
        up: async () => {
          indexes.start();
          // the database system's saved queries get hub copies, once (the catalog and access are up by now)
          await runDataSteps(hub.store, hub.log, [
            dataStep(HUB_DATA_STEPS.databaseQueries, () => moveDatabaseQueries({ catalog: hub.catalog, access: hub.access, log: hub.log })),
          ], { version: HUB_INFO.version, clock: hub.clock });
        },
        pre: () => indexes.stop(),
      },
    },
    linkPlugins: [plugin({ name: 'data', spec: DATA_LINK_SPEC }).handlers(() => ({
      records: async ({ data, link }) => service.find(data, await systemAsker(hub, link, data.run)),
      record: async ({ data, link }) => {
        const record = await service.get(data, await systemAsker(hub, link, data.run));
        return record === undefined ? {} : { record };
      },
      recordTable: async ({ data, link }) => service.table(data, await systemAsker(hub, link, data.run)),
      saveRecord: async ({ data, link }) => service.save(data, await systemAsker(hub, link, data.run)),
      removeRecord: async ({ data, link }) => ({ removed: await service.remove(data, await systemAsker(hub, link, data.run)) }),
      // the batches (`dataBatch`): one asker for the lot, then each record as its single call would have it
      recordsGet: async ({ data, link }) => ({ records: await service.getMany(data, await systemAsker(hub, link, data.run)) }),
      recordsSave: async ({ data, link }) => {
        const asker = await systemAsker(hub, link, data.run);
        const results: RecordsSaved['results'] = [];
        for (const item of data.items) {
          try {
            results.push({ record: await service.save({ ...item, type: data.type, ...(data.run === undefined ? {} : { run: data.run }) }, asker) });
          } catch (error) {
            // each save is its own: a refused one is told, and the ones done stay done
            if (!(error instanceof ApiError)) { hub.log.warn('data.batch.save_failed', { system: link.system, type: data.type, error: error instanceof Error ? error.message : String(error) }); }
            results.push({ refused: error instanceof ApiError ? { code: error.code, message: error.message, status: error.status } : { code: 'SAVE_FAILED', message: 'The hub could not save this record.', status: 500 } });
          }
        }
        return { results };
      },
      recordsRemove: async ({ data, link }) => {
        const asker = await systemAsker(hub, link, data.run);
        const removed: RecordId[] = [];
        for (const id of new Set(data.ids)) {
          if (await service.remove({ type: data.type, id, ...(data.run === undefined ? {} : { run: data.run }) }, asker)) { removed.push(id); }
        }
        return { removed };
      },
    }))],
  };
};
