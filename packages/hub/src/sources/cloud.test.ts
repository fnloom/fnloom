/**
 * A hub-listed cloud kind (the way a system's kind runs): a full listing with the service's ids and sharing, then an
 * incremental one that renames a file by its id and removes a folder it says is gone, and a sign-in that ran out
 * pausing the source with why `connection` and telling its owner.
 */
import { ConnectionNeeded, type ContextSourceId, type ListedFile } from '@fnloom/core';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Asking } from '../resources/index.ts';
import { allRows } from '../store/rows.ts';
import type { SourceKindDriver, SourceListingPage } from './kinds.ts';
import { ADMIN, sourceArgs, sourcesRig, type SourcesRig } from './testing.ts';

/** A text matching a pattern, for a matcher inside an object. */
const matching = (pattern: RegExp): unknown => expect.stringMatching(pattern);

const admin: Asking = { actor: ADMIN, admin: true };
const text = (title: string): string => `# ${title}\n\nThis page explains ${title.toLowerCase()} in enough words to be kept as context for the team.\n`;

/** A scripted cloud service: each sync lists the next script's pages; reads answer from `files`. */
function cloud() {
  const files = new Map<string, string>();
  const scripts: Array<{ pages: SourceListingPage[]; incremental: boolean }> = [];
  let refuse = false;
  const driver: SourceKindDriver = {
    kind: 'google-drive', label: 'Drive', about: 'Test.', listing: 'hub', schedules: ['manual'],
    open: () => {
      if (refuse) return Promise.reject(new ConnectionNeeded('Google no longer accepts this sign-in; connect again.'));
      const script = scripts.shift() ?? { pages: [], incremental: true };
      return Promise.resolve({
        incremental: script.incremental,
        *list() { yield* script.pages; },
        read: (file) => {
          const body = files.get(file.externalId ?? file.path);
          return body === undefined ? Promise.reject(new Error('missing')) : Promise.resolve({ bytes: new TextEncoder().encode(body), mime: 'text/markdown' });
        },
      });
    },
  };
  return { driver, files, scripts, refuseNext: () => { refuse = true; } };
}

let r: SourcesRig;
beforeEach(async () => { r = await sourcesRig(); });

async function ledger(source: ContextSourceId) {
  return new Map((await allRows(r.store.table('sourceFiles'), { where: { source } })).map((row) => [row.path, row]));
}

describe('a cloud kind', () => {
  it('keeps the service\'s ids and sharing, renames by id and removes what an incremental listing says is gone', async () => {
    const service = cloud();
    r.kinds.add(service.driver);
    const { source } = await r.sources.add(sourceArgs({ kind: 'google-drive', location: { folder: 'f1' }, connection: 'con_x' }), admin);
    expect(source).toMatchObject({ location: { folder: 'f1' }, connection: 'con_x' });
    service.files.set('id-a', text('Onboarding'));
    service.files.set('id-b', text('Expenses'));
    const sharing = { audience: 'restricted' as const, people: ['ada@example.com'], groups: [], domains: [] };
    const full: ListedFile[] = [
      { path: 'a.md', size: 10, externalId: 'id-a', sharing },
      { path: 'docs', dir: true, size: 0, externalId: 'id-docs' },
      { path: 'docs/b.md', size: 10, externalId: 'id-b' },
    ];
    service.scripts.push({ pages: [{ files: full, cursor: 'c1' }], incremental: false });
    await r.sources.sync({ source: source.id }, admin);
    await r.sources.settled(source.id);
    let rows = await ledger(source.id);
    expect(rows.get('a.md')).toMatchObject({ import: 'imported', externalId: 'id-a', sharing });
    expect(rows.get('docs/b.md')?.import).toBe('imported');
    const items = rows.get('a.md')?.items ?? [];
    const bItems = rows.get('docs/b.md')?.items ?? [];
    expect(items.length).toBeGreaterThan(0);
    expect((await r.store.table('contextSources').get(source.id))?.cursor).toBe('c1');

    // only the changes: a.md moved, and the docs folder (with b.md) went away
    service.scripts.push({ pages: [{ files: [{ path: 'moved/a.md', size: 10, externalId: 'id-a' }, { path: 'docs', size: 0, gone: true }], cursor: 'c2' }], incremental: true });
    await r.sources.sync({ source: source.id }, admin);
    await r.sources.settled(source.id);
    rows = await ledger(source.id);
    expect(rows.has('a.md')).toBe(false);
    expect(rows.get('moved/a.md')).toMatchObject({ decision: 'included', items, externalId: 'id-a' });
    expect(rows.get('docs/b.md')?.goneAt).toBeDefined();
    expect(rows.get('docs/b.md')?.items).toEqual([]);
    expect(rows.get('docs')?.goneAt).toBeDefined();
    for (const name of bItems) expect(await r.store.table('context').get(name)).toBeUndefined();
    for (const name of items) expect(await r.store.table('context').get(name)).toBeDefined();
    expect((await r.store.table('contextSources').get(source.id))?.cursor).toBe('c2');
  });

  it('pauses with why `connection` and tells its owner when the sign-in ran out', async () => {
    const service = cloud();
    r.kinds.add(service.driver);
    const { source } = await r.sources.add(sourceArgs({ kind: 'google-drive', connection: 'con_x' }), admin);
    service.refuseNext();
    await r.sources.sync({ source: source.id }, admin);
    await r.sources.settled(source.id);
    const stored = await r.store.table('contextSources').get(source.id);
    expect(stored).toMatchObject({ state: 'paused', paused: { why: 'connection' } });
    expect(r.notices.at(-1)).toMatchObject({ user: ADMIN, title: matching(/sign in again/), link: { source: source.id } });
    // a dry run says so too
    await r.sources.pause({ source: source.id, paused: false }, admin);
    await expect(r.sources.sync({ source: source.id, dryRun: true }, admin)).rejects.toMatchObject({ code: 'CONNECTION_NEEDED' });
  });
});
