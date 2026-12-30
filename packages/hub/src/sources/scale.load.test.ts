/**
 * A full listing of a big source: finishing it (renames by content, what went away) reads the ledger a page at a time
 * and matches each old file to its new path at once, so 50,000 files that all moved finish in seconds (`npm run test:load`;
 * the unit run lists 1,000).
 */
import type { ListedFile, SourceFileRecord } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import type { Asking } from '../resources/index.ts';
import { allRows } from '../store/rows.ts';
import { loadSize } from '../testing.ts';
import type { SourceKindDriver, SourceListingPage } from './kinds.ts';
import { ADMIN, sourceArgs, sourcesRig } from './testing.ts';

const admin: Asking = { actor: ADMIN, admin: true };
const FILES = loadSize(50_000, 1_000);
const PAGE = 1000;

describe('a big full listing', () => {
  it(`recognizes ${FILES.toLocaleString('en-US')} moved files by content, quickly, and marks the rest gone`, async () => {
    const r = await sourcesRig();
    const pages: SourceListingPage[] = [];
    const driver: SourceKindDriver = {
      kind: 'google-drive', label: 'Drive', about: 'Test.', listing: 'hub', schedules: ['manual'],
      open: () => Promise.resolve({ incremental: false, *list() { yield* pages; }, read: () => Promise.reject(new Error('nothing is read')) }),
    };
    r.kinds.add(driver);
    const { source } = await r.sources.add(sourceArgs({ kind: 'google-drive', location: { folder: 'f1' }, connection: 'con_x' }), admin);
    // the ledger as earlier syncs left it: every file decided out, by its content hash; one more that is gone now
    const old: SourceFileRecord[] = Array.from({ length: FILES + 1 }, (_, i) => ({
      source: source.id, path: `old/${String(i)}.md`, dir: false, size: 10, hash: `h${String(i)}`, found: 0, seen: 0, seenAt: 0,
      decision: 'excluded', decidedBy: 'rules', reason: 'Seeded.', items: [], versions: [],
    }));
    for (let i = 0; i < old.length; i += PAGE) await r.store.table('sourceFiles').putAll(old.slice(i, i + PAGE));
    // this sync lists each of them (but the last) under a new folder, with the same content
    const files: ListedFile[] = Array.from({ length: FILES }, (_, i) => ({ path: `new/${String(i)}.md`, size: 10, hash: `h${String(i)}` }));
    for (let i = 0; i < files.length; i += PAGE) pages.push({ files: files.slice(i, i + PAGE), ...(i + PAGE >= files.length ? { cursor: 'c1' } : {}) });

    const started = Date.now();
    await r.sources.sync({ source: source.id }, admin);
    await r.sources.settled(source.id);
    const took = Date.now() - started;

    const rows = await allRows(r.store.table('sourceFiles'), { where: { source: source.id } });
    const live = rows.filter((row) => row.goneAt === undefined);
    expect(live).toHaveLength(FILES);
    expect(live.every((row) => row.path.startsWith('new/') && row.decision === 'excluded' && row.reason?.endsWith(`Renamed from old/${row.path.slice(4)}.`) === true)).toBe(true);
    expect(rows.filter((row) => row.goneAt !== undefined).map((row) => row.path)).toEqual([`old/${String(FILES)}.md`]);
    const [sync] = await allRows(r.store.table('sourceSyncs'), { where: { source: source.id } });
    expect(sync?.counts).toMatchObject({ renamed: FILES, gone: 1 });
    // the whole sync, listing included: before, it took over five minutes on the same machine
    expect(took).toBeLessThan(150_000);
  }, 300_000);
});
