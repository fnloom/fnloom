/**
 * The Files tab's reads over a real git repository in a temp folder: folders with git marks, a README and sensitive
 * entries left out; paths kept inside the roots; files by kind; search with case, word, regex and include; quick
 * open's list; a zip without secrets; and git's status (untracked files too), diffs, a file's history followed across
 * a rename and paged, the repository's history, one commit, and a picture's earlier bytes.
 */
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import JSZip from 'jszip';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FileService } from '../files.ts';
import { RootGuard } from '../paths.ts';
import { FsProblem } from '../problem.ts';
import { DEFAULT_SENSITIVITY_RULES, GitIgnores, Sensitivity } from '../sensitive.ts';
import { NodeExec } from '../shell.ts';
import { tempFolder } from '../testing.ts';
import { FilesPage, marksOf, searchPattern, type PageCall } from './browse.ts';
import { GitView, checkRev, parseNumstat, parseStatusZ } from './git-view.ts';
import { kindOf } from './kinds.ts';

const exec = new NodeExec({ outputMax: 4_000_000, progressEvery: 1_000 });
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

describe('the Files tab over a git repository', () => {
  let tmp: Awaited<ReturnType<typeof tempFolder>>;
  let root: string;
  let page: FilesPage;
  let call: PageCall;
  const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Ada', '-c', 'user.email=ada@example.com', ...args], { stdio: 'pipe' });

  beforeAll(async () => {
    tmp = await tempFolder();
    root = `${tmp.path}/app`;
    await mkdir(`${root}/src`, { recursive: true });
    execFileSync('git', ['init', '-q', root]);
    await writeFile(`${root}/README.md`, '# App\n\nHello.\n');
    await writeFile(`${root}/.gitignore`, 'dist/\n');
    await writeFile(`${root}/src/main.ts`, 'export const one = 1;\nexport const two = 2;\n');
    await writeFile(`${root}/src/old.ts`, 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\nexport const d = 4;\n');
    await writeFile(`${root}/logo.png`, new Uint8Array([...PNG, 1, 2, 3]));
    git('add', '-A');
    git('commit', '-q', '-m', 'First');
    git('mv', 'src/old.ts', 'src/new.ts');
    await writeFile(`${root}/src/new.ts`, 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\nexport const d = 4;\nexport const renamed = true;\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'Rename old to new');
    // the work tree: a change, an untracked file, a secret, a build folder and a binary
    await writeFile(`${root}/src/main.ts`, 'export const one = 1;\nexport const three = 3;\n');
    await writeFile(`${root}/notes.md`, 'Remember the Loading screen.\nloading twice\n');
    await writeFile(`${root}/.env`, 'TOKEN=secret\n');
    await mkdir(`${root}/dist`);
    await writeFile(`${root}/dist/out.js`, 'built\n');
    await writeFile(`${root}/data.bin`, new Uint8Array([0, 1, 2, 255, 0, 65, 66]));
    await writeFile(`${root}/logo.png`, new Uint8Array([...PNG, 9, 9, 9]));
    const snapshots = { save: () => Promise.reject(new Error('reads only')), load: () => Promise.resolve(undefined) };
    const files = new FileService(snapshots, { readLines: 2_000, fileMax: 5_000_000, listLimit: 1_000, ignore: ['node_modules', '.git'] });
    page = new FilesPage({
      files, git: new GitView({ exec, timeout: 20_000 }), comments: undefined,
      limits: { scanMax: 10_000, lineMax: 300, ignore: ['node_modules', '.git'], grepTimeout: 10_000, testMax: 10_000, folderMax: 1_000, pathsMax: 10_000, diffMax: 400_000, zipReadMax: 10_000_000 },
    });
    call = {
      guard: new RootGuard([{ path: root, name: 'app', writable: false, index: 'none' }]),
      rules: new Sensitivity(DEFAULT_SENSITIVITY_RULES, new GitIgnores(exec, 20_000)),
      signal: new AbortController().signal,
    };
  }, 60_000);
  afterAll(() => tmp.cleanup());

  it('lists a folder with git marks and its README, leaving out what is sensitive', async () => {
    const folder = await page.folder(call, 'app');
    const names = folder.entries.map((e) => e.name);
    expect(names).toEqual(expect.arrayContaining(['src', 'README.md', 'notes.md', 'logo.png', 'data.bin', '.gitignore']));
    expect(names).not.toContain('.env');
    expect(names).not.toContain('dist');
    expect(folder.hidden).toBe(2);
    expect(folder.repo).toBe(true);
    expect(folder.readme).toEqual({ path: 'app/README.md', text: '# App\n\nHello.\n' });
    const marks = Object.fromEntries(folder.entries.map((e) => [e.name, e.git]));
    expect(marks).toMatchObject({ src: 'modified', 'notes.md': 'new', 'logo.png': 'modified', 'README.md': undefined });
    const roots = await page.folder(call, '');
    expect(roots.entries.map((e) => e.path)).toEqual(['app']);
  });

  it('keeps every path inside the roots and refuses sensitive files', async () => {
    await expect(page.folder(call, 'app/../..')).rejects.toBeInstanceOf(FsProblem);
    await expect(page.file(call, 'other/x.txt')).rejects.toThrow('There is no root named "other"');
    await expect(page.file(call, 'app/.env')).rejects.toThrow('is sensitive');
    await expect(page.file(call, 'app/dist/out.js')).rejects.toThrow('is sensitive');
    await expect(page.zip(call, 'app/dist')).rejects.toThrow('is sensitive');
    expect((await page.versions(call, ['app/.env', 'app/README.md'])).versions.map((v) => v.version === null)).toEqual([true, false]);
  });

  it('places a path named as fs/read names it, refusing one outside the roots, missing or sensitive', async () => {
    expect(await page.place(call, 'src/main.ts')).toEqual({ path: 'app/src/main.ts', type: 'file' });
    expect(await page.place(call, 'app/src')).toEqual({ path: 'app/src', type: 'folder' });
    expect(await page.place(call, `${root}/src/main.ts`)).toEqual({ path: 'app/src/main.ts', type: 'file' });
    expect(await page.place(call, root)).toEqual({ path: 'app', type: 'folder' });
    await expect(page.place(call, `${tmp.path}/elsewhere.txt`)).rejects.toThrow('outside the folders');
    await expect(page.place(call, 'src/gone.ts')).rejects.toThrow("doesn't exist");
    await expect(page.place(call, '.env')).rejects.toThrow('is sensitive');
    await expect(page.place(call, 'dist/out.js')).rejects.toThrow('is sensitive');
  });

  it('opens files by kind', async () => {
    const readme = await page.file(call, 'app/README.md');
    expect(readme).toMatchObject({ kind: 'markdown', text: '# App\n\nHello.\n', truncated: false });
    expect(readme.git).toBeUndefined();
    expect(await page.file(call, 'app/src/main.ts')).toMatchObject({ kind: 'code', language: 'typescript', git: 'modified', repo: true });
    expect(await page.file(call, 'app/logo.png')).toMatchObject({ kind: 'image', mime: 'image/png' });
    const binary = await page.file(call, 'app/data.bin');
    expect(binary.kind).toBe('binary');
    expect(Buffer.from(binary.head ?? '', 'base64')).toEqual(Buffer.from([0, 1, 2, 255, 0, 65, 66]));
    expect(kindOf('a.csv', new TextEncoder().encode('a,b\n1,2\n')).kind).toBe('csv');
    expect(kindOf('page.html', new TextEncoder().encode('<p>hi</p>')).kind).toBe('html');
    expect(kindOf('x.svg', new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>')).kind).toBe('svg');
  });

  it('searches with case, whole words, a regular expression and an include glob, and lists files for quick open', async () => {
    const any = await page.search(call, { query: 'loading', regex: false, caseSensitive: false, word: false, limit: 50 });
    expect(any.matches.map((m) => m.line)).toEqual([1, 2]);
    const exact = await page.search(call, { query: 'Loading', regex: false, caseSensitive: true, word: false, limit: 50 });
    expect(exact.matches.map((m) => m.line)).toEqual([1]);
    expect((await page.search(call, { query: 'thre', regex: false, caseSensitive: false, word: true, limit: 50 })).matches).toEqual([]);
    expect((await page.search(call, { query: 'thre+', regex: true, caseSensitive: false, word: false, include: '*.ts', limit: 50 })).matches.map((m) => m.path)).toEqual(['app/src/main.ts']);
    await expect(page.search(call, { query: '(', regex: true, caseSensitive: false, word: false, limit: 50 })).rejects.toThrow('isn\'t a valid regular expression');
    expect(searchPattern('a.b', { regex: false, caseSensitive: true, word: false }).test('axb')).toBe(false);
    const paths = await page.paths(call, undefined);
    expect(paths.paths).toEqual(expect.arrayContaining(['app/README.md', 'app/src/main.ts', 'app/src/new.ts']));
    expect(paths.paths).not.toContain('app/.env');
    expect(paths.paths).not.toContain('app/dist/out.js');
  });

  it('zips a folder without its sensitive files', async () => {
    const zip = await page.zip(call, 'app');
    expect(zip.name).toBe('app.zip');
    const names = Object.keys((await JSZip.loadAsync(Buffer.from(zip.data, 'base64'))).files);
    expect(names).toEqual(expect.arrayContaining(['README.md', 'src/main.ts']));
    expect(names).not.toContain('.env');
    expect(names.some((n) => n.startsWith('dist'))).toBe(false);
  });

  it('gives the status with untracked files and line counts, and the working-tree diff of each', async () => {
    const status = await page.status(call, undefined);
    const repo = status.repos[0];
    expect(repo?.root).toBe('app');
    const byPath = Object.fromEntries((repo?.changes ?? []).map((c) => [c.path, c]));
    expect(byPath['app/notes.md']).toMatchObject({ state: 'new', staged: false });
    expect(byPath['app/src/main.ts']).toMatchObject({ state: 'modified', added: 1, removed: 1 });
    expect(byPath['app/.env']).toBeUndefined();
    const untracked = await page.diff(call, 'app/notes.md', undefined, undefined);
    expect(untracked.diff).toContain('+Remember the Loading screen.');
    const tracked = await page.diff(call, 'app/src/main.ts', undefined, undefined);
    expect(tracked.diff).toContain('-export const two = 2;');
    expect(tracked.diff).toContain('+export const three = 3;');
    await expect(page.diff(call, 'app/.env', undefined, undefined)).rejects.toThrow('is sensitive');
  });

  it('follows a file across a rename, a page at a time, and reads the repository history and one commit', async () => {
    const all = await page.log(call, 'app/src/new.ts', 0, 30);
    expect(all.commits.map((c) => c.subject)).toEqual(['Rename old to new', 'First']);
    expect(all.commits.every((c) => c.state === 'unknown')).toBe(true);
    const first = await page.log(call, 'app/src/new.ts', 0, 1);
    expect(first).toMatchObject({ more: true, commits: [{ subject: 'Rename old to new' }] });
    const second = await page.log(call, 'app/src/new.ts', 1, 1);
    expect(second).toMatchObject({ more: false, commits: [{ subject: 'First' }] });
    const history = await page.history(call, 'app', { skip: 0, limit: 10 });
    expect(history).toMatchObject({ remotes: false, incoming: [], more: false });
    expect(history.commits.map((c) => c.subject)).toEqual(['Rename old to new', 'First']);
    const found = await page.history(call, 'app', { skip: 0, limit: 10, query: 'rename' });
    expect(found.commits.map((c) => c.subject)).toEqual(['Rename old to new']);
    const commit = await page.commit(call, 'app', history.commits[0]?.hash ?? 'HEAD');
    expect(commit.commit).toMatchObject({ subject: 'Rename old to new', author: 'Ada', email: 'ada@example.com' });
    expect(commit.files).toEqual([expect.objectContaining({ path: 'app/src/new.ts', state: 'renamed', from: 'app/src/old.ts' })]);
    const inCommit = await page.diff(call, 'app/src/new.ts', history.commits[0]?.hash, 'app/src/old.ts');
    expect(inCommit.diff).toContain('+export const renamed = true;');
  });

  it('gives a picture as it was in a commit, and refuses a revision that reads as an option', async () => {
    const before = await page.blob(call, 'app/logo.png', 'HEAD');
    expect(before.mime).toBe('image/png');
    expect([...Buffer.from(before.data, 'base64')]).toEqual([...PNG, 1, 2, 3]);
    expect(() => checkRev('--output=/tmp/x')).toThrow('isn\'t a revision');
    expect(() => checkRev('a..b')).toThrow('isn\'t a revision');
    expect(checkRev('HEAD~1')).toBe('HEAD~1');
  });
});

describe('git output, read', () => {
  it('reads a porcelain status with renames and drops paths outside the root', () => {
    const raw = ['## main...origin/main [ahead 2, behind 1]', 'R  app/new.ts', 'app/old.ts', '?? app/notes.md', ' M other/x.ts', ''].join('\0');
    const status = parseStatusZ(raw, (p) => (p.startsWith('app/') ? p.slice(4) : undefined));
    expect(status).toMatchObject({ branch: 'main', upstream: 'origin/main', ahead: 2, behind: 1 });
    expect(status.changes).toEqual([
      { path: 'new.ts', state: 'renamed', staged: true, unstaged: false, from: 'old.ts' },
      { path: 'notes.md', state: 'new', staged: false, unstaged: true },
    ]);
    expect(parseNumstat(['3\t1\ta.ts', '-\t-\tlogo.png', '2\t0\t', 'old.ts', 'new.ts', ''].join('\0'))).toEqual(new Map([['a.ts', { added: 3, removed: 1 }], ['new.ts', { added: 2, removed: 0 }]]));
  });

  it('marks a folder changed when a file under it is', () => {
    const marks = marksOf([{ path: 'src/a.ts', state: 'new', staged: false, unstaged: true }], ['src', 'srcx', 'src/a.ts'], new Set(['src', 'srcx']));
    expect([...marks]).toEqual([['src', 'modified'], ['src/a.ts', 'new']]);
  });
});
