/**
 * The data step for files kept before they had owners (`data-steps.ts`): each file the hub keeps is given its owner and
 * who may see it, from where it came from (`resources/ownership.ts`), and what shared chats, shared records and context
 * items already use of them is written down (`resources/uses.ts`), so what was shared stays shared.
 *
 * It reads and writes a page at a time and only fills what is missing, so running it again changes nothing. One file is
 * finished last, after the uses are written: a hub stopped halfway still has a file to fill at its next start, and
 * writes the uses then. Until it has reached a row, `resourceVisible` answers by the same rule from the row's source.
 */
import type { ContextRecord, DataRecord, ResourceRecord, ShareRule } from '@fnloom/core';
import { sql, type SqlBool } from 'kysely';
import { HUB_SYSTEM } from '../catalog/availability.ts';
import { FileOwners } from '../resources/ownership.ts';
import { FileUses } from '../resources/uses.ts';
import type { StoreSql } from './driver.ts';
import type { HubStore } from './index.ts';
import type { ListCondition } from './lists.ts';
import { PAGE, yieldToLoop } from './rows.ts';

/** Rows whose column holds a piece of text somewhere in it. */
const holding = (column: string, texts: readonly string[]): ListCondition => ({
  sql: (_dialect: StoreSql) => sql<SqlBool>`(${sql.join(texts.map((text) => sql`cast(${sql.ref(column)} as text) like ${`%${text}%`}`), sql` or `)})`,
});

/** Kept files no writer has given a sharing yet. */
const unshared: ListCondition = { sql: () => sql<SqlBool>`(${sql.ref('system')} = ${HUB_SYSTEM} and ${sql.ref('share')} is null)` };

/** Give every kept file without one its owner and sharing, then write down what uses them; answers how many files. */
export async function fillFileOwners(store: HubStore, clock: () => number): Promise<number> {
  const table = store.table('resources');
  // a start of another version with nothing to fill reads no rows
  const { items } = await store.lists.find({ table: 'resources', fields: {}, filters: [], conditions: [unshared], sort: [], offset: 0, limit: 1, count: false });
  if (items.length === 0) return 0;
  const owners = new FileOwners(store);
  let filled = 0;
  /** The first file filled: it gets its `share` only once the uses are written. */
  let last: { readonly uri: ResourceRecord['uri']; readonly share: ShareRule } | undefined;
  let cursor: string | undefined;
  do {
    if (cursor !== undefined) await yieldToLoop();
    const page = await table.find({ where: { system: HUB_SYSTEM }, limit: PAGE, ...(cursor === undefined ? {} : { cursor }) });
    const missing = page.items.filter((record) => record.share === undefined);
    const records = await Promise.all(missing.map(async (record) => ({ ...record, ...await owners.of(record.source) })));
    const [first, ...others] = records;
    if (last === undefined && first !== undefined) {
      const { share, ...unfinished } = first;
      last = { uri: first.uri, share };
      await table.putAll([unfinished, ...others]);
    } else {
      await table.putAll(records);
    }
    filled += missing.length;
    cursor = page.cursor;
  } while (cursor !== undefined);
  await fillFileUses(store, clock);
  if (last !== undefined) await table.update(last.uri, { share: last.share });
  return filled;
}

/** Write down what shared chats, records everyone sees and context items use of people's files; answers how many uses. */
export async function fillFileUses(store: HubStore, clock: () => number): Promise<number> {
  const uses = new FileUses(store, clock);
  let written = 0;
  const chats = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await store.table('sessionShares').find({ limit: PAGE, ...(cursor === undefined ? {} : { cursor }) });
    for (const share of page.items) {
      if (chats.has(share.session)) continue;
      chats.add(share.session);
      written += await uses.collect(share.session);
      await yieldToLoop();
    }
    cursor = page.cursor;
  } while (cursor !== undefined);
  for (let offset = 0; ; offset += PAGE) {
    const { items } = await store.lists.find({ table: 'records', fields: {}, filters: [], conditions: [{ sql: () => sql<SqlBool>`${sql.ref('owner')} is null` }, holding('value', ['hub://resources/', 'sharedFrom'])], sort: [], offset, limit: PAGE, count: false });
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the list reads whole rows of the table it names
    for (const record of items as readonly DataRecord[]) written += await uses.record(record);
    if (items.length < PAGE) break;
    await yieldToLoop();
  }
  for (let offset = 0; ; offset += PAGE) {
    const { items } = await store.lists.find({ table: 'context', fields: {}, filters: [], conditions: [holding('decl', ['hub://resources/'])], sort: [], offset, limit: PAGE, count: false });
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the list reads whole rows of the table it names
    for (const item of items as readonly ContextRecord[]) {
      const last = (await store.table('contextChanges').find({ where: { name: item.name }, order: [['number', 'desc']], limit: 1, unread: { snapshot: undefined } })).items[0];
      const by = last?.by ?? item.createdBy ?? item.owner;
      if (by !== undefined) written += await uses.context(item.name, item, by);
    }
    if (items.length < PAGE) break;
    await yieldToLoop();
  }
  return written;
}
