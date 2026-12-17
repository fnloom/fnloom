/**
 * Folders as a context source (`sources.fs`): the folder picker over the roots, listings a page at a time with what fs
 * never hands over left out (ignored folders, env files, keys, links), reads only under the chosen folders and never of
 * a secret, and the watch telling the hub once per burst of changes.
 */
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { ContextSourceId, type ListedFile, type SourceListRequest } from '@fnloom/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FileService } from './files.ts';
import type { FsConfig } from './index.ts';
import { RootGuard } from './paths.ts';
import { DEFAULT_SENSITIVITY_RULES, Sensitivity } from './sensitive.ts';
import { DiskSnapshots } from './snapshots.ts';
import { FsSources } from './sources.ts';
import { NO_IGNORES, systemCtx, tempFolder } from './testing.ts';

const SOURCE = ContextSourceId.parse('csr_folders01');

describe('fs folders as a context source', () => {
  let tmp: Awaited<ReturnType<typeof tempFolder>>;
  let config: FsConfig;
  let sources: FsSources;
  let watched: Array<{ folder: string; listener: (event: 'rename' | 'change', file: string) => void; stopped: boolean }>;

  beforeEach(async () => {
    tmp = await tempFolder();
    const work = `${tmp.path}/work`;
    await mkdir(`${work}/docs/guides`, { recursive: true });
    await mkdir(`${work}/docs/node_modules/pkg`, { recursive: true });
    await mkdir(`${work}/src`, { recursive: true });
    await writeFile(`${work}/docs/readme.md`, '# Readme\n');
    await writeFile(`${work}/docs/guides/start.md`, '# Start\n');
    await writeFile(`${work}/docs/node_modules/pkg/index.js`, 'module.exports = 1;\n');
    await writeFile(`${work}/docs/.env`, 'API_KEY=secret\n');
    await writeFile(`${work}/docs/key.txt`, '-----BEGIN RSA PRIVATE KEY-----\nabc\n');
    await writeFile(`${work}/src/app.ts`, 'export const app = 1;\n');
    await writeFile(`${tmp.path}/outside.md`, 'not served\n');
    config = { roots: [{ path: work, name: 'work', writable: true, index: 'all' }] };
    watched = [];
    const guards = new Map<FsConfig, RootGuard>();
    sources = new FsSources({
      guard: (c) => { const known = guards.get(c) ?? new RootGuard(c.roots); guards.set(c, known); return known; },
      sensitivity: () => new Sensitivity(DEFAULT_SENSITIVITY_RULES, NO_IGNORES),
      files: new FileService(new DiskSnapshots(`${tmp.path}/.snapshots`), { readLines: 2000, fileMax: 1_000_000, listLimit: 1000, ignore: ['node_modules', '.git'] }),
      watch: (folder, listener) => { const one = { folder, listener, stopped: false }; watched.push(one); return () => { one.stopped = true; }; },
      limits: { page: 3, ignore: ['node_modules', '.git'], debounce: 50, keep: 60_000 },
      now: () => 1_000,
    });
  });
  afterEach(async () => { await tmp.cleanup(); });

  const ctx = () => systemCtx({ config });
  const request = (folders: string, page?: string): SourceListRequest => ({ kind: 'fs', source: { id: SOURCE, location: { instance: 'main', folders } }, ...(page === undefined ? {} : { page }) });

  /** Every page of a listing. */
  async function listAll(folders: string): Promise<{ files: ListedFile[]; pages: number }> {
    const files: ListedFile[] = [];
    let page: string | undefined;
    let pages = 0;
    do {
      const answer = await sources.list(request(folders, page), ctx());
      files.push(...answer.files);
      pages += 1;
      page = answer.next;
    } while (page !== undefined);
    return { files, pages };
  }

  it('offers the roots, then a folder\'s folders, never an ignored one', async () => {
    const top = await sources.choices({ kind: 'fs', field: 'folders', location: { instance: 'main' } }, ctx());
    expect(top).toEqual([expect.objectContaining({ value: 'work', label: 'work', more: true })]);
    const inside = await sources.choices({ kind: 'fs', field: 'folders', location: { instance: 'main' }, parent: 'work' }, ctx());
    expect(inside.map((one) => one.value)).toEqual(['work/docs', 'work/src']);
    const docs = await sources.choices({ kind: 'fs', field: 'folders', location: { instance: 'main' }, parent: 'work/docs' }, ctx());
    expect(docs.map((one) => one.value)).toEqual(['work/docs/guides']);
    await expect(sources.choices({ kind: 'fs', field: 'folders', location: {}, parent: 'elsewhere' }, ctx())).rejects.toThrow(/roots/);
  });

  it('lists the chosen folders a page at a time, from the root\'s name, leaving out ignored folders and secrets', async () => {
    const { files, pages } = await listAll('work/docs\nwork/src');
    expect(pages).toBeGreaterThan(1);
    expect(files.map((one) => one.path).sort()).toEqual(['work/docs/guides', 'work/docs/guides/start.md', 'work/docs/readme.md', 'work/src/app.ts']);
    expect(files.find((one) => one.path === 'work/docs/guides')).toMatchObject({ dir: true });
    const readme = files.find((one) => one.path === 'work/docs/readme.md');
    expect(readme?.size).toBe(9);
    expect(typeof readme?.modified).toBe('number');
    // a folder inside another chosen one isn't listed twice
    const nested = await listAll('work/docs\nwork/docs/guides');
    expect(nested.files.filter((one) => one.path === 'work/docs/guides/start.md')).toHaveLength(1);
  });

  it('walks again and skips what was sent when the walk between pages was dropped', async () => {
    const first = await sources.list(request('work/docs\nwork/src'), ctx());
    if (first.next === undefined) { throw new Error('expected more pages'); }
    const [, given] = first.next.split(':');
    // a page cursor of a walk this fs doesn't have (it restarted)
    const again = await sources.list(request('work/docs\nwork/src', `unknown:${given ?? '0'}`), ctx());
    const all = [...first.files, ...again.files];
    let page = again.next;
    while (page !== undefined) { const next = await sources.list(request('work/docs\nwork/src', page), ctx()); all.push(...next.files); page = next.next; }
    expect(all.map((one) => one.path).sort()).toEqual(['work/docs/guides', 'work/docs/guides/start.md', 'work/docs/readme.md', 'work/src/app.ts']);
  });

  it('reads only under the chosen folders, never a secret, never more than asked', async () => {
    const read = (path: string, maxBytes = 1_000) => sources.read({ ...request('work/docs'), file: { path }, maxBytes }, ctx());
    expect(new TextDecoder().decode((await read('work/docs/readme.md')).bytes)).toBe('# Readme\n');
    await expect(read('work/src/app.ts')).rejects.toThrow(/isn't in this source's folders/);
    await expect(read('work/docs/.env')).rejects.toThrow(/sensitive/);
    await expect(read('work/docs/key.txt')).rejects.toThrow(/sensitive/);
    await expect(read('work/docs/../../outside.md')).rejects.toThrow();
    await expect(read('work/docs/readme.md', 3)).rejects.toThrow(/larger/);
  });

  it('never follows a link out of the roots', async () => {
    try { await symlink(tmp.path, `${tmp.path}/work/docs/out`, 'junction'); } catch { return; }
    const { files } = await listAll('work/docs');
    expect(files.map((one) => one.path)).not.toContain('work/docs/out/outside.md');
  });

  it('watches the chosen folders and tells the hub once per burst of changes, then stops', async () => {
    vi.useFakeTimers();
    try {
      const changed = vi.fn();
      const stop = sources.watch({ kind: 'fs', source: { id: SOURCE, location: { instance: 'main', folders: 'work/docs' } }, on: true }, { ...ctx(), changed, token: () => Promise.reject(new Error('no token')) });
      expect(watched.map((one) => one.folder)).toEqual([expect.stringMatching(/work\/docs$/)]);
      watched[0]?.listener('change', 'readme.md');
      watched[0]?.listener('change', 'guides/start.md');
      // a change in an ignored folder says nothing
      watched[0]?.listener('change', 'node_modules/pkg/index.js');
      await vi.advanceTimersByTimeAsync(60);
      expect(changed).toHaveBeenCalledTimes(1);
      stop();
      expect(watched[0]?.stopped).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
