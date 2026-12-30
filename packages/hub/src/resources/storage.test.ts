import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import type { FileStore } from '@ayepi/files';
import { fsFiles } from '@ayepi/files/fs';
import { afterAll, describe, expect, it } from 'vitest';
import { FileContentStore } from '../api/files.ts';
import { CONTENT_BLOBS, databaseFiles, openContentFiles } from './storage.ts';
import { fakePresign } from './testing.ts';

const folders: string[] = [];
afterAll(async () => { for (const folder of folders) { await rm(folder, { recursive: true, force: true }); } });

async function folder(): Promise<string> {
  const made = await mkdtemp(join(tmpdir(), 'harness-files-'));
  folders.push(made);
  return made;
}

const text = (body: Uint8Array) => new TextDecoder().decode(body);

/** Both public content stores (the `FileStore` contract itself is `@ayepi/sqlite`'s to test). */
const stores: Array<[string, () => Promise<FileStore>]> = [
  ['fsFiles', async () => fsFiles({ dir: await folder() })],
  ['database', () => Promise.resolve(databaseFiles({ file: ':memory:', busyTimeout: 1_000, clock: () => 1_000 }).files)],
];

describe.each(stores)('the content store on %s', (_name, make) => {
  it('backs the hub content store: same bytes stored once, read in chunks', async () => {
    const files = await make();
    const content = new FileContentStore({ files, presign: fakePresign, maxUpload: 1_000, presignTtl: 60_000, clock: () => 0 });
    const ref = await content.put(new TextEncoder().encode('abcdef'), 'text/plain');
    expect(await content.put(new TextEncoder().encode('abcdef'), 'text/plain')).toEqual(ref);
    expect(text(await content.read(ref, 2, 3))).toBe('cde');
    expect(await content.has(ref)).toBe(true);
  });
});

describe('choosing the content store', () => {
  it('opens files by default and the database when asked', async () => {
    const dir = await folder();
    const onDisk = openContentFiles({ at: 'files', dir, database: ':memory:', busyTimeout: 1_000, clock: () => 0 });
    await onDisk.files.put('k', 'v');
    expect((await onDisk.files.head('k'))?.size).toBe(1);
    const inDb = openContentFiles({ at: 'database', dir, database: join(dir, 'hub.db'), busyTimeout: 1_000, clock: () => 0 });
    await inDb.files.put('k', 'value');
    expect((await inDb.files.head('k'))?.size).toBe(5);
    inDb.close();
    onDisk.close();
  });

  it('keeps content in the hub database\'s content_blobs table, where earlier hubs wrote it', async () => {
    const dir = await folder();
    const file = join(dir, 'hub.db');
    // a table as a hub before @ayepi/sqlite's sqliteFiles made it, with a row in it
    const earlier = new Database(file);
    earlier.exec(`create table ${CONTENT_BLOBS} (
      key text primary key, body blob not null, size integer not null, content_type text, metadata text, modified_at integer not null
    ) without rowid`);
    earlier.prepare(`insert into ${CONTENT_BLOBS} values (?, ?, ?, ?, ?, ?)`).run('old', Buffer.from('kept'), 4, 'text/plain', null, 7);
    earlier.close();
    const inDb = openContentFiles({ at: 'database', dir, database: file, busyTimeout: 1_000, clock: () => 9 });
    const got = await inDb.files.get('old');
    expect(got?.info).toMatchObject({ key: 'old', size: 4, contentType: 'text/plain', modifiedAt: 7 });
    expect(got === undefined ? undefined : await got.text()).toBe('kept');
    await inDb.files.put('new', 'x');
    inDb.close();
    const after = new Database(file, { readonly: true });
    expect(after.prepare(`select key, modified_at from ${CONTENT_BLOBS} order by key`).all()).toEqual([{ key: 'new', modified_at: 9 }, { key: 'old', modified_at: 7 }]);
    after.close();
  });

  it('refuses the database backend on another store driver', () => {
    expect(() => openContentFiles({ at: 'database', dir: '.', database: ':memory:', store: 'postgres', busyTimeout: 1_000, clock: () => 0 })).toThrow('FNLOOM_STORE=postgres');
  });
});
