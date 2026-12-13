/**
 * The Data page's records in the table view (data-grid "one view": the same visuals and actions as anywhere): a
 * `TableSource` over `hub/records_table` that reads a window of the page's query from an offset, and the page's
 * `TableHost`. Rows offer their type's actions (`hub/row_actions`), as they do in a chat, and every change
 * runs as the person's own run (an action, and each inline edit through `hub/record_update`), so the hub's approval
 * rules see it and its run records it. Those runs are made outside any chat (`PersonRuns`: no chat is made for the
 * page), and one that asks first waits in the person's inbox.
 */
import { DataRecord, QualifiedName, type Json, type RecordTableQuery, type RecordUpdate } from '@fnloom/core';
import { saveBlob } from '../../components/visuals/export.ts';
import type { TableFrame, TableSource } from '../../components/tables/table-source.ts';
import type { RunOutcome, TableHost } from '../../components/tables/tables.ts';
import { RECORDS_PAGING, recordsFrame } from '../logic/data.ts';
import type { DataStore, RecordsStore } from './data.ts';

/** The fn an inline edit runs as (`hub/record_update`). */
export const RECORD_UPDATE_FN = QualifiedName.parse('hub/record_update');

/** A stored type's records under the page's query, a window at a time. */
export class RecordsTableSource implements TableSource {
  readonly #records: Pick<RecordsStore, 'window'>;
  readonly #query: RecordTableQuery;
  readonly #title: string;

  constructor(records: Pick<RecordsStore, 'window'>, query: RecordTableQuery, title: string) {
    this.#records = records;
    this.#query = query;
    this.#title = title;
  }

  async run(args: Readonly<Record<string, Json>>): Promise<TableFrame> {
    const at = args[RECORDS_PAGING.offset];
    const query = { ...this.#query, offset: typeof at === 'number' && Number.isInteger(at) && at >= 0 ? at : 0 };
    return recordsFrame(await this.#records.window(query), query, this.#title);
  }
}

/** What the records page's host uses. */
export interface RecordsHostDeps {
  readonly data: Pick<DataStore, 'exportCsv' | 'rowActions' | 'readFn'>;
  readonly records: Pick<RecordsStore, 'follow'>;
  /** The person's own runs, outside any chat (`PersonRuns`). */
  readonly runs: { run(fn: QualifiedName, args: Json, options?: { readonly waiting?: () => void }): Promise<RunOutcome> };
}

/** The records page's table host. */
export function recordsTableHost(deps: RecordsHostDeps): TableHost {
  return {
    actions: (query) => deps.data.rowActions(query),
    read: (fn, args) => deps.data.readFn(fn, args),
    quiet: true,
    run: (fn, args, waiting) => deps.runs.run(fn, args, waiting === undefined ? {} : { waiting }),
    exportCsv: async (query, fileName) => { saveBlob(await deps.data.exportCsv(query), fileName); },
    update: async (change: RecordUpdate) => {
      const args = { type: change.type, id: change.id, set: change.set, ...(change.expect === undefined ? {} : { expect: change.expect }) };
      const outcome = await deps.runs.run(RECORD_UPDATE_FN, args);
      if (!outcome.ok) { throw new Error(outcome.problem); }
      const saved = DataRecord.safeParse(outcome.output);
      if (saved.success) { deps.records.follow(saved.data); }
    },
  };
}
