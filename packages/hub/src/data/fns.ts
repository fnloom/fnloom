/**
 * The data system's hub fns (`HUB_DATA_ENDPOINTS`): each runs the data service as the run's person, the same
 * operation the web's Data page and the hub link's data endpoints run. Args arrive checked against the contract's gin
 * types (made from the endpoints' bodies); parsing them adds the brands. A record they give back has its type's
 * untrusted fields (`RecordStorage.untrusted`: a mail's text, a shared file's name) fenced as untrusted, as the mail
 * systems fence a message's text, since what a hub fn gives back is put in front of a model (`core/untrusted.ts`); a
 * record table marks those columns instead (`ResultColumn.untrusted`), so the person's table shows them as they are.
 */
import { hub, HUB_DATA_ENDPOINTS, toolArgsOf } from '@fnloom/sdk';
import { fenceRecordValue, fenceUntrusted, type ActorId, type DataRecord, type QualifiedName, type RecordSave, type RecordUpdate, type RecordVersion } from '@fnloom/core';
import type { AccessScope } from '../access/index.ts';
import type { HubFnAsker, HubFnCtx, HubFns } from '../execution/executors.ts';
import type { DataAsker, DataService } from './index.ts';

/** What the data fns use, each looked up when a run arrives. */
export interface DataFnDeps {
  readonly data: () => DataService;
  readonly access: (actor: ActorId) => Promise<AccessScope>;
}

/** The run's person, as the data service asks. */
async function askerOf(deps: DataFnDeps, ctx: HubFnCtx): Promise<DataAsker> {
  const run = ctx.request.run;
  return { actor: run.user.id, access: await deps.access(run.user.id), run: run.id };
}

/** A record with its type's untrusted fields fenced, and its title too when it is one of them. */
function fencedRecord(record: DataRecord, fields: readonly string[]): DataRecord {
  if (fields.length === 0) return record;
  const plain = record.value;
  const titled = record.title !== '' && typeof plain === 'object' && plain !== null && !Array.isArray(plain) && fields.some((field) => plain[field] === record.title);
  return {
    ...record, value: fenceRecordValue(plain, fields, { type: record.type, id: record.id }),
    ...(titled ? { title: fenceUntrusted(record.title, { what: `${record.type} title`, id: record.id }) } : {}),
  };
}

/** A record's version with its type's untrusted fields fenced. */
function fencedVersion(version: RecordVersion, fields: readonly string[]): RecordVersion {
  return fields.length === 0 ? version : { ...version, value: fenceRecordValue(version.value, fields, { type: version.type, id: version.record }) };
}

/** Register the data fns. */
export function registerDataFns(fns: HubFns, deps: DataFnDeps): void {
  const { fns: refs } = hub;
  const args = {
    sets: toolArgsOf(HUB_DATA_ENDPOINTS.data_sets.cfg.body).read,
    find: toolArgsOf(HUB_DATA_ENDPOINTS.records_find.cfg.body).read,
    get: toolArgsOf(HUB_DATA_ENDPOINTS.record_get.cfg.body).read,
    table: toolArgsOf(HUB_DATA_ENDPOINTS.records_table.cfg.body).read,
    versions: toolArgsOf(HUB_DATA_ENDPOINTS.record_versions.cfg.body).read,
    save: toolArgsOf(HUB_DATA_ENDPOINTS.record_save.cfg.body).read,
    update: toolArgsOf(HUB_DATA_ENDPOINTS.record_update.cfg.body).read,
    remove: toolArgsOf(HUB_DATA_ENDPOINTS.record_remove.cfg.body).read,
  };
  fns.register(refs.data_sets, async (given, ctx) => deps.data().sets(args.sets(given), await askerOf(deps, ctx)));
  // each record given back has its type's untrusted fields fenced (what a hub fn gives back is read by a model)
  const untrusted = (type: QualifiedName): Promise<readonly string[]> => deps.data().untrusted(type);
  const one = async (record: DataRecord): Promise<DataRecord> => fencedRecord(record, await untrusted(record.type));
  fns.register(refs.records_find, async (given, ctx) => {
    const query = args.find(given);
    const page = await deps.data().find(query, await askerOf(deps, ctx));
    const fields = await untrusted(query.type);
    return { ...page, items: page.items.map((record) => fencedRecord(record, fields)) };
  });
  fns.register(refs.record_get, async (given, ctx) => {
    const record = await deps.data().get(args.get(given), await askerOf(deps, ctx));
    return record === undefined ? {} : { record: await one(record) };
  });
  fns.register(refs.records_table, async (given, ctx) => deps.data().table(args.table(given), await askerOf(deps, ctx)));
  fns.register(refs.record_versions, async (given, ctx) => {
    const query = args.versions(given);
    const page = await deps.data().versions(query, await askerOf(deps, ctx));
    const fields = await untrusted(query.type);
    return { ...page, items: page.items.map((version) => fencedVersion(version, fields)) };
  });
  // a record's value is checked against its type before anyone is asked to approve the write
  const check = async (input: RecordSave | RecordUpdate, asker: HubFnAsker) => deps.data().problems(input, { actor: asker.actor, access: await deps.access(asker.actor), run: asker.run });
  fns.register(refs.record_save, async (given, ctx) => one(await deps.data().save(args.save(given), await askerOf(deps, ctx))), (given, asker) => check(args.save(given), asker));
  fns.register(refs.record_update, async (given, ctx) => one(await deps.data().update(args.update(given), await askerOf(deps, ctx))), (given, asker) => check(args.update(given), asker));
  fns.register(refs.record_remove, async (given, ctx) => ({ removed: await deps.data().remove(args.remove(given), await askerOf(deps, ctx)) }));
}
