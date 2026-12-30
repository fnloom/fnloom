/**
 * Reads on a thread of their own: a bounded read stops at its rows (saying more were left), answers rows as arrays when
 * asked, refuses a statement that would write, and is refused at its time limit even when SQLite works long before its
 * first row, while the hub's event loop keeps running. The hub data query runs there on a database file, and on the
 * hub's own connection in memory, answering the same.
 *
 * A read thread is SQLite's alone (a worker on the hub's database file), so its own tests open a SQLite store whatever
 * driver the store's tests run on. The hub data query's run on the test driver: on Postgres (Enterprise) it never
 * touches a read thread, and is held to the same caps, deadline and refusals by the driver's own read.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { memoryLog } from '../testing.ts';
import { StoreError } from './errors.ts';
import { openTestStore, TEST_DIMENSIONS, TEST_EMBEDDER, tempDir, testDriver } from './fixtures.ts';
import { ReadThread, ReadThreadError } from './read-thread.ts';
import { SqliteStore, sqliteDriver } from './sqlite.ts';

/** Whether the store's tests run on SQLite (else the hub data query reads Postgres SQL). */
const sqlite = testDriver() === sqliteDriver;

/** A count to `n` that SQLite works through before its one row. */
const counting = (n: number) => `with recursive c(x) as (select 1 union all select x + 1 from c where x < ${String(n)}) select count(*) as n from c`;

const opened: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  // threads first (put at the front), then their stores
  for (const one of opened.splice(0)) await one.close();
});

/** A store on a file, on the test driver (a Postgres store has no file: the name goes unused). */
async function fileStore(thread = true): Promise<{ store: SqliteStore; file: string }> {
  const temp = tempDir();
  const file = temp.file('hub.sqlite');
  const store = await openTestStore({ file, tuning: { FNLOOM_READ_THREAD: thread }, log: memoryLog().log });
  opened.push({ close: async () => { await store.close(); temp.dispose(); } });
  return { store, file };
}

/** A SQLite store on a file, whatever driver the tests run on: the file a read thread reads. */
async function sqliteFile(): Promise<{ store: SqliteStore; file: string }> {
  const temp = tempDir();
  const file = temp.file('hub.sqlite');
  const store = SqliteStore.open({ file, dimensions: { [TEST_EMBEDDER]: TEST_DIMENSIONS }, log: memoryLog().log });
  opened.push({ close: async () => { await store.close(); temp.dispose(); } });
  await store.migrate();
  return { store, file };
}

/** A thread on a store's file. */
function threadOn(file: string, timeout?: number): ReadThread {
  const thread = new ReadThread({ file, log: memoryLog().log, ...(timeout === undefined ? {} : { timeout }) });
  opened.unshift({ close: () => thread.close() });
  return thread;
}

/** The code of a read thread's or the store's refusal; `none` for anything else. */
function codeOf(error: unknown): string {
  return error instanceof ReadThreadError || error instanceof StoreError ? error.code : 'none';
}

/** What a promise was refused with. */
async function refusal(work: Promise<unknown>): Promise<unknown> {
  return work.then(() => undefined, (error: unknown) => error);
}

describe('a read thread', () => {
  it('reads at most its rows, saying more were left, as objects or as arrays', async () => {
    const { file } = await sqliteFile();
    const thread = threadOn(file);
    const sql = `with recursive c(x) as (select 1 union all select x + 1 from c where x < 10) select x, 'n' || x as label from c`;
    expect(await thread.read({ sql, parameters: [], maxRows: 3 })).toEqual({ columns: ['x', 'label'], rows: [{ x: 1, label: 'n1' }, { x: 2, label: 'n2' }, { x: 3, label: 'n3' }], more: true });
    const raw = await thread.read<unknown[]>({ sql, parameters: [], maxRows: 10, raw: true });
    expect(raw.more).toBe(false);
    expect(raw.rows.at(-1)).toEqual([10, 'n10']);
    // about so many bytes of cells: stopped there too
    const sized = await thread.read({ sql, parameters: [], maxRows: 10, maxBytes: 20 });
    expect(sized.more).toBe(true);
    expect(sized.rows.length).toBeLessThan(10);
    expect(await thread.all({ sql: 'select ? as a', parameters: [7] })).toEqual([{ a: 7 }]);
  });

  it('refuses a statement that would write', async () => {
    const { store, file } = await sqliteFile();
    await store.table('actors').find({ limit: 1 });
    const thread = threadOn(file);
    const refused = await refusal(thread.read({ sql: 'delete from actors', parameters: [], maxRows: 1 }));
    expect(codeOf(refused)).toBe('not-a-read');
  });

  it('is refused at its time limit even before a first row, the hub\'s loop running meanwhile, and starts again', async () => {
    const { file } = await sqliteFile();
    const thread = threadOn(file, 250);
    await thread.read({ sql: 'select 1', parameters: [], maxRows: 1 });
    let ticks = 0;
    const ticker = setInterval(() => { ticks += 1; }, 5);
    const started = performance.now();
    const refused = await refusal(thread.read({ sql: counting(10_000_000), parameters: [], maxRows: 1 }));
    const took = performance.now() - started;
    clearInterval(ticker);
    expect(codeOf(refused)).toBe('timeout');
    expect(took).toBeLessThan(1_500);
    expect(ticks).toBeGreaterThan(10);
    expect((await thread.read({ sql: 'select 2 as two', parameters: [], maxRows: 1 })).rows).toEqual([{ two: 2 }]);
  });

  it('runs reads in turn, a long one\'s timeout never failing the quick reads waiting behind it', async () => {
    const { file } = await sqliteFile();
    const thread = threadOn(file, 5_000);
    await thread.read({ sql: 'select 1', parameters: [], maxRows: 1 });
    // each waiting read's own clock (300 ms) is shorter than the long read ahead of it runs (stopped at 400 ms)
    const long = refusal(thread.read({ sql: counting(5_000_000), parameters: [], maxRows: 1, timeout: 400 }));
    const quick = [1, 2, 3].map((n) => thread.read({ sql: 'select ? as n', parameters: [n], maxRows: 1, timeout: 300 }));
    expect(codeOf(await long)).toBe('timeout');
    expect((await Promise.all(quick)).map((read) => read.rows)).toEqual([[{ n: 1 }], [{ n: 2 }], [{ n: 3 }]]);
    // a read whose asker's time ran out while it waited is refused without running, and the thread goes on
    const slow = refusal(thread.read({ sql: counting(5_000_000), parameters: [], maxRows: 1, timeout: 300 }));
    const until = Date.now() + 100;
    const late = refusal(thread.read({ sql: 'select 1', parameters: [], maxRows: 1, timeout: () => until - Date.now() }));
    const after = thread.read({ sql: 'select 4 as n', parameters: [], maxRows: 1, timeout: 1_000 });
    expect(codeOf(await slow)).toBe('timeout');
    expect(codeOf(await late)).toBe('timeout');
    expect((await after).rows).toEqual([{ n: 4 }]);
  });
});

describe('the hub data query on a read thread', () => {
  it('answers what the hub\'s own connection answers, capped at its rows', async () => {
    const threaded = (await fileStore(true)).store;
    const inline = (await fileStore(false)).store;
    const statement = sqlite
      ? { sql: `with recursive c(x) as (select 1 union all select x + 1 from c where x < 50) select x, x * 2 as twice, x'00ff' as bytes from c where x > ?`, params: [40] }
      : { sql: `with recursive c(x) as (select 1 union all select x + 1 from c where x < 50) select x, x * 2 as twice, '\\x00ff'::bytea as bytes from c where x > $1::int`, params: [40] };
    const limits = { deadline: Date.now() + 10_000, now: Date.now, maxRows: 5 };
    const fromThread = await threaded.dataQuery?.read(statement, limits);
    expect(fromThread).toEqual(await inline.dataQuery?.read(statement, limits));
    expect(fromThread).toEqual({ columns: ['x', 'twice', 'bytes'], rows: [41, 42, 43, 44, 45].map((x) => [x, x * 2, 'AP8=']) });
  });

  it('is stopped at its deadline before its first row, and refuses a statement that writes', async () => {
    const { store } = await fileStore(true);
    let ticks = 0;
    const ticker = setInterval(() => { ticks += 1; }, 5);
    const started = performance.now();
    const refused = await refusal(Promise.resolve(store.dataQuery?.read({ sql: counting(10_000_000), params: [] }, { deadline: Date.now() + 250, now: Date.now, maxRows: 10 })));
    const took = performance.now() - started;
    clearInterval(ticker);
    expect(codeOf(refused)).toBe('timeout');
    expect(took).toBeLessThan(1_500);
    expect(ticks).toBeGreaterThan(10);
    const write = await refusal(Promise.resolve(store.dataQuery?.read({ sql: 'delete from actors', params: [] }, { deadline: Date.now() + 5_000, now: Date.now, maxRows: 10 })));
    expect(codeOf(write)).toBe('not-a-read');
  });

  it('answers a quick query asked beside a long one within its own deadline, the long one alone refused', async () => {
    const { store } = await fileStore(true);
    await store.dataQuery?.read({ sql: 'select 1', params: [] }, { deadline: Date.now() + 5_000, now: Date.now, maxRows: 1 });
    const long = refusal(Promise.resolve(store.dataQuery?.read({ sql: counting(5_000_000), params: [] }, { deadline: Date.now() + 300, now: Date.now, maxRows: 1 })));
    const quick = store.dataQuery?.read({ sql: 'select 7 as n', params: [] }, { deadline: Date.now() + 5_000, now: Date.now, maxRows: 1 });
    expect(codeOf(await long)).toBe('timeout');
    expect(await quick).toEqual({ columns: ['n'], rows: [[7]] });
  });
});
