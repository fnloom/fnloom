import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import type { ResourceChange } from '@fnloom/core';
import { createDefaultResourceRegistry } from '@aeye/resources/default';
import { createDocumentRegistry } from '@fnloom/sdk/server/documents';
import { pdfFile, workbookFile } from '@fnloom/sdk/server/documents/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AeyeDocuments, linkPath, plainText, toResourceLink } from './documents.ts';
import { FileService } from './files.ts';
import { RootGuard, fileUri } from './paths.ts';
import { DEFAULT_SENSITIVITY_RULES, Sensitivity } from './sensitive.ts';
import { FsResources, versionOf } from './resources.ts';
import { DiskSnapshots } from './snapshots.ts';
import { NO_IGNORES, ignoring, tempFolder } from './testing.ts';

type Listener = (event: 'rename' | 'change', file: string) => void;

describe('FsResources', () => {
  let tmp: Awaited<ReturnType<typeof tempFolder>>;
  let resources: FsResources;
  const listeners = new Map<string, Listener>();

  beforeEach(async () => {
    tmp = await tempFolder();
    await mkdir(`${tmp.path}/docs`);
    await mkdir(`${tmp.path}/node_modules`);
    await writeFile(`${tmp.path}/docs/guide.md`, '# Guide\n\nSee [the code](../src/a.ts) and [site](https://example.com).\n');
    await mkdir(`${tmp.path}/src`);
    await writeFile(`${tmp.path}/src/a.ts`, "import { b } from './b.ts';\nimport { z } from 'zod';\nexport const a = b;\n");
    for (const n of [1, 2, 3]) { await writeFile(`${tmp.path}/f${n}.txt`, `file ${n}`); }
    const guard = new RootGuard([{ path: tmp.path, name: 'work', writable: false, index: 'on-read' }]);
    const files = new FileService(new DiskSnapshots(`${tmp.path}/../.s`), { readLines: 100, fileMax: 10_000, listLimit: 100, ignore: ['node_modules'] });
    resources = new FsResources({
      guard: () => guard,
      secrets: () => new Sensitivity(DEFAULT_SENSITIVITY_RULES, NO_IGNORES),
      files,
      documents: new AeyeDocuments(createDefaultResourceRegistry()),
      limits: { page: 2, textMax: 1_000, bytesMax: 25_000_000, ignore: ['node_modules'], debounce: 50 },
      watch: (folder, listener) => { listeners.set(folder, listener); return () => { listeners.delete(folder); }; },
    });
  });
  afterEach(() => tmp.cleanup());

  it('serves each root with its index mode', async () => {
    expect(await resources.roots()).toEqual([{
      uri: fileUri(tmp.path), name: 'work', description: `Files under ${tmp.path} (read-only).`, index: 'on-read', ignore: ['**/node_modules/**'], watch: true,
      path: tmp.path, writable: false,
    }]);
  });

  it('lists folders by page with a cursor, leaving out ignored folders', async () => {
    const first = await resources.list(fileUri(tmp.path));
    expect(first.items.map((s) => s.name)).toEqual(['docs', 'src']);
    expect(first.cursor).toBe('2');
    const second = await resources.list(fileUri(tmp.path), first.cursor);
    expect(second.items.map((s) => s.name)).toEqual(['f1.txt', 'f2.txt']);
    const last = await resources.list(fileUri(tmp.path), second.cursor);
    expect(last.items.map((s) => s.name)).toEqual(['f3.txt']);
    expect(last.cursor).toBeUndefined();
  });

  it('stats files with a format, size and version, and the root by its name', async () => {
    const stat = await resources.stat(fileUri(`${tmp.path}/docs/guide.md`));
    expect(stat).toMatchObject({ name: 'guide.md', type: 'file', format: 'markdown', size: 70 });
    expect(stat?.version).toMatch(/^\d+-70$/);
    expect((await resources.stat(fileUri(tmp.path)))?.name).toBe('work');
    expect(await resources.stat(fileUri(`${tmp.path}/missing`))).toBeUndefined();
    expect(await resources.stat('https://example.com/x')).toBeUndefined();
    expect(versionOf(new Date(5), 3)).toBe('5-3');
  });

  it('tells what a file is from its bytes, then its name in any case, and sends pictures and pdfs as their bytes', async () => {
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0, 0, 0, 0]);
    await writeFile(`${tmp.path}/IMG_2890.JPG`, jpeg);
    await writeFile(`${tmp.path}/really a photo.txt`, jpeg);
    await writeFile(`${tmp.path}/scan.pdf`, '%PDF-1.4\n%âã\n1 0 obj\n<<>>\nendobj\n');
    await writeFile(`${tmp.path}/not a photo.jpg`, 'just text');
    const stat = await resources.stat(fileUri(`${tmp.path}/IMG_2890.JPG`));
    expect(stat).toMatchObject({ mime: 'image/jpeg', format: 'image' });
    expect(await resources.stat(fileUri(`${tmp.path}/really a photo.txt`))).toMatchObject({ mime: 'image/jpeg', format: 'image' });
    expect(await resources.stat(fileUri(`${tmp.path}/not a photo.jpg`))).toMatchObject({ mime: 'text/plain; charset=utf-8', format: 'text' });
    expect(await resources.stat(fileUri(`${tmp.path}/docs/guide.md`))).toMatchObject({ mime: 'text/markdown', format: 'markdown' });
    // what the hub asks for: the bytes, never this system's (empty) text of a picture
    const read = await resources.read(fileUri(`${tmp.path}/IMG_2890.JPG`), ['bytes', 'text', 'links']);
    expect(read.text).toBeUndefined();
    expect(read.bytes).toEqual({ data: jpeg, mime: 'image/jpeg' });
    const pdf = await resources.read(fileUri(`${tmp.path}/scan.pdf`), ['bytes', 'text', 'links']);
    expect(pdf.bytes).toMatchObject({ mime: 'application/pdf' });
    // text still goes as text
    const text = await resources.read(fileUri(`${tmp.path}/not a photo.jpg`), ['bytes', 'text', 'links']);
    expect(text.bytes).toBeUndefined();
    expect(text.text).toEqual({ inline: 'just text' });
  });

  it('reads a folder as its children', async () => {
    const read = await resources.read(fileUri(`${tmp.path}/src`), ['links', 'text']);
    expect(read.links).toEqual([{ uri: fileUri(`${tmp.path}/src/a.ts`), raw: 'a.ts', kind: 'child', title: 'a.ts' }]);
    expect(read.text).toEqual({ inline: 'a.ts' });
    expect((await resources.read(fileUri(`${tmp.path}/src`), [])).links).toBeUndefined();
  });

  it('reads markdown with its links resolved to file URIs', async () => {
    const read = await resources.read(fileUri(`${tmp.path}/docs/guide.md`), ['text', 'links']);
    expect(read.text !== undefined && 'inline' in read.text ? read.text.inline : '').toContain('# Guide');
    expect(read.links).toContainEqual({ raw: '../src/a.ts', kind: 'link', uri: fileUri(`${tmp.path}/src/a.ts`), title: 'the code' });
    expect(read.links?.some((l) => l.kind === 'external' && l.raw.startsWith('https://example.com'))).toBe(true);
  });

  it('reads code with its imports resolved the way TypeScript resolves them, to files that exist', async () => {
    await mkdir(`${tmp.path}/app/lib`, { recursive: true });
    await writeFile(`${tmp.path}/app/main.ts`, "import { b } from './b.ts';\nimport { c } from './c.js';\nimport { d } from './lib';\nimport { e } from './gone';\nimport { z } from 'zod';\n");
    for (const file of ['b.ts', 'c.ts', 'lib/index.ts']) { await writeFile(`${tmp.path}/app/${file}`, 'export const x = 1;\n'); }
    const read = await resources.read(fileUri(`${tmp.path}/app/main.ts`), ['links']);
    expect(read.links).toContainEqual({ raw: './b.ts', kind: 'import', uri: fileUri(`${tmp.path}/app/b.ts`) });
    expect(read.links).toContainEqual({ raw: './c.js', kind: 'import', uri: fileUri(`${tmp.path}/app/c.ts`) });
    expect(read.links).toContainEqual({ raw: './lib', kind: 'import', uri: fileUri(`${tmp.path}/app/lib/index.ts`) });
    expect(read.links).toContainEqual({ raw: './gone', kind: 'import' });
    expect(read.links).toContainEqual({ raw: 'zod', kind: 'import' });
  });

  it('refuses URIs outside the roots and reads only the stat when nothing else is wanted', async () => {
    await expect(resources.read('file:///definitely/elsewhere.txt', ['text'])).rejects.toThrow(/isn't served/);
    await expect(resources.read(fileUri(`${tmp.path}/gone.txt`), ['text'])).rejects.toThrow(/doesn't exist/);
    expect(Object.keys(await resources.read(fileUri(`${tmp.path}/f1.txt`), ['bytes']))).toEqual(['stat']);
  });

  it('never lists, stats, reads or reports secrets, but serves the env example', async () => {
    await writeFile(`${tmp.path}/.env`, 'KEY=secret');
    await writeFile(`${tmp.path}/.env.example`, 'KEY=');
    await writeFile(`${tmp.path}/docs/site.pem`, 'pem');
    const names = (await resources.read(fileUri(tmp.path), ['links'])).links?.map((link) => link.title);
    expect(names).toContain('.env.example');
    expect(names).not.toContain('.env');
    expect((await resources.list(fileUri(`${tmp.path}/docs`))).items.map((item) => item.name)).toEqual(['guide.md']);
    expect(await resources.stat(fileUri(`${tmp.path}/.env`))).toBeUndefined();
    await expect(resources.read(fileUri(`${tmp.path}/docs/site.pem`), ['text'])).rejects.toThrow(/secret/);
    vi.useFakeTimers();
    try {
      const seen: ResourceChange[][] = [];
      const stop = resources.watch([fileUri(tmp.path)], (changes) => { seen.push(changes); });
      listeners.get(tmp.path)?.('change', '.env');
      await vi.advanceTimersByTimeAsync(60);
      expect(seen).toEqual([]);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('never serves gitignored files or files holding a token', async () => {
    const token = `sk-proj-${'a'.repeat(40)}`;
    await writeFile(`${tmp.path}/src/config.ts`, `export const key = '${token}';\n`);
    await writeFile(`${tmp.path}/docs/local.json`, '{}');
    const guard = new RootGuard([{ path: tmp.path, name: 'work', writable: false, index: 'on-read' }]);
    const strict = new FsResources({
      guard: () => guard,
      secrets: () => new Sensitivity(DEFAULT_SENSITIVITY_RULES, ignoring([`${tmp.path}/docs/local.json`])),
      files: new FileService(new DiskSnapshots(`${tmp.path}/../.s`), { readLines: 100, fileMax: 10_000, listLimit: 100, ignore: ['node_modules'] }),
      documents: new AeyeDocuments(createDefaultResourceRegistry()),
      limits: { page: 10, textMax: 1_000, bytesMax: 25_000_000, ignore: ['node_modules'], debounce: 50 },
      watch: (folder, listener) => { listeners.set(folder, listener); return () => { listeners.delete(folder); }; },
    });
    expect((await strict.list(fileUri(`${tmp.path}/src`))).items.map((item) => item.name)).toEqual(['a.ts']);
    expect((await strict.list(fileUri(`${tmp.path}/docs`))).items.map((item) => item.name)).toEqual(['guide.md']);
    expect(await strict.stat(fileUri(`${tmp.path}/docs/local.json`))).toBeUndefined();
    await expect(strict.read(fileUri(`${tmp.path}/src/config.ts`), ['text'])).rejects.toThrow(/secret/);
    vi.useFakeTimers();
    try {
      const seen: ResourceChange[][] = [];
      const stop = strict.watch([fileUri(tmp.path)], (changes) => { seen.push(changes); });
      listeners.get(tmp.path)?.('change', 'src/config.ts');
      listeners.get(tmp.path)?.('change', 'docs/local.json');
      await vi.advanceTimersByTimeAsync(60);
      expect(seen).toEqual([]);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports watched changes once per path after the debounce, skipping ignored folders', async () => {
    vi.useFakeTimers();
    try {
      const seen: ResourceChange[][] = [];
      const stop = resources.watch([fileUri(`${tmp.path}/docs`)], (changes) => { seen.push(changes); });
      const listener = listeners.get(tmp.path);
      if (listener === undefined) { throw new Error('not watching'); }
      await writeFile(`${tmp.path}/docs/new.md`, 'new');
      listener('rename', 'docs/new.md');
      listener('change', 'docs/new.md');
      listener('change', 'docs/guide.md');
      listener('change', 'src/a.ts');
      listener('change', 'node_modules/x.js');
      await rm(`${tmp.path}/docs/guide.md`);
      await vi.advanceTimersByTimeAsync(60);
      await vi.waitFor(() => { expect(seen).toHaveLength(1); });
      expect(seen[0]?.map((c) => [c.uri.slice(-6), c.change])).toEqual([['new.md', 'added'], ['ide.md', 'removed']]);
      stop();
      expect(listeners.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('links', () => {
  const from = '/srv/work/src/a.ts';

  it('keeps URLs, uses the resolved path and leaves packages raw', () => {
    expect(toResourceLink({ value: 'https://x.io/a', kind: 'external' }, 'markdown', undefined)).toEqual({ raw: 'https://x.io/a', kind: 'external', uri: 'https://x.io/a' });
    expect(toResourceLink({ value: 'mailto me', kind: 'external' }, undefined, undefined)).toEqual({ raw: 'mailto me', kind: 'external' });
    expect(toResourceLink({ value: '#top', kind: 'resource', title: 'Top' }, 'markdown', undefined)).toEqual({ raw: '#top', kind: 'link', title: 'Top' });
    expect(toResourceLink({ value: 'react', kind: 'resource' }, 'typescript', undefined)).toEqual({ raw: 'react', kind: 'import' });
    expect(toResourceLink({ value: './b', kind: 'resource' }, 'typescript', '/srv/work/src/b.ts')).toEqual({ raw: './b', kind: 'import', uri: fileUri('/srv/work/src/b.ts') });
  });

  it('finds the path a relative link names, without its fragment', () => {
    expect(linkPath({ value: '../docs/a.md#intro', kind: 'resource' }, from)).toMatch(/\/srv\/work\/docs\/a\.md$/);
    expect(linkPath({ value: 'react', kind: 'resource' }, from)).toBeUndefined();
    expect(linkPath({ value: '#top', kind: 'resource' }, from)).toBeUndefined();
    expect(linkPath({ value: 'https://x.io', kind: 'external' }, from)).toBeUndefined();
  });
});

describe('AeyeDocuments', () => {
  let tmp: Awaited<ReturnType<typeof tempFolder>>;
  beforeEach(async () => { tmp = await tempFolder(); });
  afterEach(() => tmp.cleanup());

  it('asks its file check for each import candidate in turn, stopping at the first file', async () => {
    await writeFile(`${tmp.path}/a.ts`, "import { x } from './x';\n");
    const asked: string[] = [];
    const documents = new AeyeDocuments(createDefaultResourceRegistry(), (path) => { asked.push(path); return Promise.resolve(path.endsWith('/x.tsx')); });
    const read = await documents.read(`${tmp.path}/a.ts`);
    expect(read.links).toEqual([{ raw: './x', kind: 'import', uri: fileUri(`${tmp.path}/x.tsx`) }]);
    expect(asked.map((p) => p.slice(tmp.path.length))).toEqual(['/x', '/x.ts', '/x.tsx']);
  });

  it('reads an unparsable text file as text, but not a binary one', async () => {
    const documents = new AeyeDocuments(createDefaultResourceRegistry());
    await writeFile(`${tmp.path}/notes.unknown`, 'plain words');
    expect(await documents.read(`${tmp.path}/notes.unknown`)).toMatchObject({ text: 'plain words', links: [] });
    await writeFile(`${tmp.path}/blob.unknown`, new Uint8Array([0x89, 0x00, 0x01, 0xff]));
    await expect(documents.read(`${tmp.path}/blob.unknown`)).rejects.toThrow();
    await writeFile(`${tmp.path}/broken.pdf`, 'not really a pdf');
    await expect(documents.read(`${tmp.path}/broken.pdf`)).rejects.toThrow();
    expect(await readFile(`${tmp.path}/broken.pdf`, 'utf8')).toBe('not really a pdf');
  });

  it('reads workbooks and pdfs, and says why one can\'t be read', async () => {
    const documents = new AeyeDocuments(createDocumentRegistry());
    await writeFile(`${tmp.path}/book.xlsx`, workbookFile({ Q1: [['item', 'cost'], ['desk', 120]] }));
    expect((await documents.read(`${tmp.path}/book.xlsx`)).text).toContain('| desk | 120 |');
    await writeFile(`${tmp.path}/report.pdf`, pdfFile([['Page one'], ['Page two']]));
    expect(await documents.read(`${tmp.path}/report.pdf`)).toMatchObject({ format: 'pdf', text: 'Page one\n\nPage two' });
    await writeFile(`${tmp.path}/old.xls`, new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]));
    await expect(documents.read(`${tmp.path}/old.xls`)).rejects.toThrow('save it as .xlsx or CSV');
  });

  it('tells text bytes from binary ones', () => {
    expect(plainText(new TextEncoder().encode('héllo'))).toBe('héllo');
    expect(plainText(new Uint8Array([104, 0, 105]))).toBeUndefined();
    expect(plainText(new Uint8Array([0xc3, 0x28]))).toBeUndefined();
  });
});
