/**
 * The Files tab's file viewers and what they stand on, in happy-dom over the fake machine: the state store (loads that
 * race, fail and reset, the URL query it keeps its place in, comments kept in place, the tree's folders, live reload
 * when a version moves on), the api's every call to the hub (quiet reads with their args, writes as the person's runs,
 * a refused write), the ink (strokes drawn halo first, a marked-up copy, shrinking photos), the code view (highlighting
 * once a grammar loads, change bars, choosing lines or text, long files), the file pane for every kind (SVG, a picture
 * that won't download, audio, video, pdf, HTML, binary as hex, plain and long text, broken JSON, each tab, download,
 * comments on the whole file that fail or go through), the picture's markup (fit and full size, drawing, undo, clear,
 * pins), the tree's folders and the JSON tree, and the pure parts' remaining cases.
 */
import { CODE_HIGHLIGHTER, type CodeHighlighter, type CodeToken, type PageRuns } from '@fnloom/sdk';
import { jsonOf, type Json } from '@fnloom/core';
import { flushPromises, mount, type DOMWrapper } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { Comment, FileView, FolderEntry } from '../../../shared/files-page.ts';
import { hubFilesApi, type FilesApi } from './api.ts';
import CodeView from './CodeView.vue';
import { FakeFilesApi, fakeHost, fakeHub, startingComments } from './fakes.ts';
import FilePane from './FilePane.vue';
import ImageView from './ImageView.vue';
import { INK, drawStrokes, markedCopy, markupStrokes, shrinkPhoto } from './ink.ts';
import { chatText, formatSize, fromBase64, fuzzyScore, hexRows, parseCsv, placeOf, quickMatches, rangeOf, splitPath, tabsFor } from './logic.ts';
import { FILES_CONTEXT, FilesState, Load, QUERY, linesOf, useFiles, type FilesContext } from './state.ts';
import TreeNode from './TreeNode.vue';
import JsonView from './viewers/JsonView.vue';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

/** A promise settled from outside. */
function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  let reject: (error: unknown) => void = () => undefined;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

async function settle(times = 4): Promise<void> {
  for (let i = 0; i < times; i++) { await flushPromises(); }
}

/** One of the comments the fake machine starts with. */
function comment(at: 0 | 1): Comment {
  const found = startingComments()[at];
  if (found === undefined) { throw new Error('fixtures'); }
  return found;
}

/** A file of any kind, for the fake machine to open. */
function fileOf(path: string, more: Partial<FileView> = {}): FileView {
  const name = path.split('/').at(-1) ?? path;
  return { path, uri: `file:///work/${path}`, name, kind: 'text', mime: 'text/plain', size: 100, modifiedAt: 0, version: '1', truncated: false, repo: false, ...more };
}

/** The fake machine with extra files, versions that can move on, and parts that fail on purpose. */
class Machine extends FakeFilesApi {
  readonly extra = new Map<string, FileView>();
  readonly seen = new Map<string, string>();
  failDownload = '';
  failDiff = false;
  failAdd = '';
  failVersions = false;
  failComments = '';
  others: Comment[] = [];

  override file(path: string): Promise<FileView> {
    const made = this.extra.get(path);
    if (made === undefined) { return super.file(path); }
    this.calls.push({ fn: 'file', args: path });
    return Promise.resolve(made);
  }
  override download(uri: string) {
    this.calls.push({ fn: 'download', args: uri });
    return this.failDownload === '' ? super.download(uri) : Promise.reject(new Error(this.failDownload));
  }
  override diff(path: string) {
    this.calls.push({ fn: 'diff', args: path });
    return this.failDiff ? Promise.reject(new Error('git is busy')) : super.diff(path);
  }
  override addComment(comment: Parameters<FakeFilesApi['addComment']>[0]) {
    return this.failAdd === '' ? super.addComment(comment) : Promise.reject(new Error(this.failAdd));
  }
  override versions(paths: readonly string[]) {
    this.calls.push({ fn: 'versions', args: [...paths] });
    if (this.failVersions) { return Promise.reject(new Error('offline')); }
    return Promise.resolve({ versions: paths.map((path) => ({ path, version: this.seen.get(path) ?? '1' })) });
  }
  override comments(path: string | undefined) {
    if (this.failComments !== '') { return Promise.reject(new Error(this.failComments)); }
    return Promise.resolve({ comments: [...this.commentsOf(path).map((c) => ({ ...c })), ...this.others], more: false });
  }
  count(fn: string, args?: unknown): number {
    return this.calls.filter((c) => c.fn === fn && (args === undefined || c.args === args)).length;
  }
}

/** The tab's shared state over a machine, at a place given as the URL query. */
function context(api: FilesApi = new Machine(), query: Record<string, string> = {}) {
  const host = fakeHost(undefined, query);
  const state = new FilesState(api, host);
  const ctx: FilesContext = { api, host, ui: host.components, state };
  return { api, host, state, ctx, provide: { [FILES_CONTEXT]: ctx } };
}

/** A canvas 2D context that writes down what is drawn. */
class Pen {
  readonly drawn: string[] = [];
  lineCap = '';
  lineJoin = '';
  strokeStyle = '';
  lineWidth = 0;
  failImage = false;
  beginPath(): void { this.drawn.push('begin'); }
  moveTo(x: number, y: number): void { this.drawn.push(`move ${x},${y}`); }
  lineTo(x: number, y: number): void { this.drawn.push(`line ${x},${y}`); }
  stroke(): void { this.drawn.push(`stroke ${this.strokeStyle} ${this.lineWidth}`); }
  clearRect(): void { this.drawn.push('clear'); }
  drawImage(_img: unknown, x: number, y: number, w: number, h: number): void {
    if (this.failImage) { throw new Error('The canvas has been tainted by cross-origin data.'); }
    this.drawn.push(`image ${x},${y} ${w}x${h}`);
  }
  get context(): CanvasRenderingContext2D {
    if (!drawsLikeACanvas(this)) { throw new Error('not a pen'); }
    return this;
  }
}

/** Whether something has the 2D context's parts the ink uses (all a test's pen needs to stand in for one). */
function drawsLikeACanvas(pen: object): pen is CanvasRenderingContext2D {
  return ['beginPath', 'moveTo', 'lineTo', 'stroke', 'clearRect', 'drawImage'].every((part) => typeof Reflect.get(pen, part) === 'function');
}

/** Canvases draw with `pen` (or have no 2D context), and give back a data URL of the type asked. */
function canvasesDrawWith(pen: Pen | null) {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => pen?.context ?? null);
  return vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockImplementation((type?: string) => `data:${type ?? 'image/png'};base64,QUJD`);
}

describe('the Files tab state', () => {
  it('keeps only the latest load\'s answer, says why one failed, and keeps the old value while reloading when asked', async () => {
    const load = new Load<string>();
    const first = deferred<string>();
    const second = deferred<string>();
    const a = load.load(() => first.promise);
    const b = load.load(() => second.promise);
    expect(load.loading.value).toBe(true);
    second.resolve('new');
    await b;
    expect([load.value.value, load.loading.value]).toEqual(['new', false]);
    first.resolve('old');
    await a;
    expect(load.value.value).toBe('new');

    const later = deferred<string>();
    const kept = load.load(() => later.promise, true);
    expect([load.value.value, load.loading.value]).toEqual(['new', true]);
    later.reject(new Error('The machine went away.'));
    expect(await kept).toBeUndefined();
    expect([load.value.value, load.problem.value, load.loading.value]).toEqual(['new', 'The machine went away.', false]);

    const offline = deferred<string>();
    offline.reject('offline');
    await load.load(() => offline.promise);
    expect([load.value.value, load.problem.value]).toEqual([undefined, 'offline']);
    await load.load(() => Promise.resolve('back'));
    expect([load.value.value, load.problem.value]).toEqual(['back', '']);
  });

  it('drops an answer that comes after a reset', async () => {
    const load = new Load<string>();
    const slow = deferred<string>();
    const pending = load.load(() => slow.promise);
    load.reset();
    expect([load.value.value, load.loading.value, load.problem.value]).toEqual([undefined, false, '']);
    slow.reject(new Error('late'));
    await pending;
    expect([load.value.value, load.loading.value, load.problem.value]).toEqual([undefined, false, '']);
  });

  it('reads its place from the URL query, ignoring words it doesn\'t know, and moves by setting it', () => {
    const { state, host } = context(undefined, { [QUERY.dir]: 'app', [QUERY.pane]: 'history', [QUERY.view]: 'search' });
    expect([state.dir.value, state.open.value, state.pane.value, state.view.value]).toEqual(['app', '', 'history', 'search']);
    host.query.set({ [QUERY.pane]: 'nonsense', [QUERY.view]: 'nonsense' });
    expect([state.pane.value, state.view.value]).toEqual(['', 'browse']);
    for (const pane of ['preview', 'source', 'changes', 'compare'] as const) { host.query.set({ [QUERY.pane]: pane }); expect(state.pane.value).toBe(pane); }
    for (const view of ['changes', 'history'] as const) { host.query.set({ [QUERY.view]: view }); expect(state.view.value).toBe(view); }

    state.openFile('app/src/main.ts', 'changes');
    expect({ ...host.query.values }).toEqual({ [QUERY.dir]: 'app/src', [QUERY.open]: 'app/src/main.ts', [QUERY.pane]: 'changes' });
    state.setPane('history');
    expect(state.pane.value).toBe('history');
    state.setPane('preview');
    expect(host.query.get(QUERY.pane)).toBeUndefined();
    state.closeFile();
    expect({ ...host.query.values }).toEqual({ [QUERY.dir]: 'app/src' });
    state.openFile('app');
    expect(host.query.get(QUERY.dir)).toBe('app');
    state.setView('history');
    host.query.set({ [QUERY.commit]: 'c3f2a9c' });
    state.setView('browse');
    expect([host.query.get(QUERY.view), host.query.get(QUERY.commit)]).toEqual([undefined, undefined]);
    state.goFolder('app/docs');
    expect({ ...host.query.values }).toEqual({ [QUERY.dir]: 'app/docs' });
  });

  it('goes to a path asked for with find (as fs/read names it), keeping the lines asked for, and says why it can\'t', async () => {
    const api = new Machine();
    const { state, host } = context(api, { [QUERY.find]: '/work/app/src/main.ts', [QUERY.line]: '6-7' });
    const finding = state.find();
    expect(state.finding.value).toBe(true);
    await finding;
    expect(state.finding.value).toBe(false);
    expect({ ...host.query.values }).toEqual({ [QUERY.dir]: 'app/src', [QUERY.open]: 'app/src/main.ts', [QUERY.line]: '6-7' });
    expect(state.lines.value).toEqual({ start: 6, end: 7 });
    expect(api.calls.filter((c) => c.fn === 'locate')).toEqual([{ fn: 'locate', args: '/work/app/src/main.ts' }]);
    // moving on drops the lines
    state.goFolder('app');
    expect(state.lines.value).toBeUndefined();

    const folder = context(undefined, { [QUERY.find]: 'src', [QUERY.open]: 'app/README.md' });
    await folder.state.find();
    expect({ ...folder.host.query.values }).toEqual({ [QUERY.dir]: 'app/src' });

    const missing = context(undefined, { [QUERY.find]: 'src/gone.ts', [QUERY.line]: '3' });
    await missing.state.find();
    expect(missing.state.findProblem.value).toBe("Couldn't open src/gone.ts: src/gone.ts doesn't exist.");
    expect({ ...missing.host.query.values }).toEqual({});

    const none = context();
    await none.state.find();
    expect([none.state.finding.value, none.state.findProblem.value]).toEqual([false, '']);
  });

  it('reads the lines asked for as one line or a range, either way round, and nothing else', () => {
    expect([linesOf('12'), linesOf('12-18'), linesOf('18-12')]).toEqual([{ start: 12, end: 12 }, { start: 12, end: 18 }, { start: 12, end: 18 }]);
    expect([linesOf(undefined), linesOf(''), linesOf('0'), linesOf('a-3'), linesOf('3-')]).toEqual([undefined, undefined, undefined, undefined, undefined]);
  });

  it('loads the open file with only its own comments, and clears both when nothing is open', async () => {
    const api = new Machine();
    api.others = [{ ...comment(0), id: 'c_other', path: 'app/src/main.ts.bak' }];
    const { state, host } = context(api, { [QUERY.open]: 'app/src/main.ts' });
    await state.loadFile();
    expect(state.file.value.value?.name).toBe('main.ts');
    expect(state.comments.value.value?.map((c) => c.id)).toEqual(['c_lines']);
    host.query.set({ [QUERY.open]: undefined });
    await state.loadFile();
    expect([state.file.value.value, state.comments.value.value]).toEqual([undefined, undefined]);
    await state.loadComments();
    expect(state.comments.value.value).toBeUndefined();
  });

  it('puts a changed comment in place of the one shown, adds a new one first, and takes a deleted one away', async () => {
    const { state } = context(undefined, { [QUERY.open]: 'app/src/main.ts' });
    state.updateComment({ ...comment(1), id: 'c_first' });
    expect(state.comments.value.value?.map((c) => c.id)).toEqual(['c_first']);
    await state.loadComments();
    const shown = state.comments.value.value?.[0];
    if (shown === undefined) { throw new Error('no comment'); }
    state.updateComment({ ...shown, body: 'Edited' });
    state.updateComment({ ...shown, id: 'c_new' });
    expect(state.comments.value.value?.map((c) => [c.id, c.body.slice(0, 6)])).toEqual([['c_new', 'Should'], ['c_lines', 'Edited']]);
    state.removeComment('c_lines');
    expect(state.comments.value.value?.map((c) => c.id)).toEqual(['c_new']);
    const empty = context().state;
    empty.removeComment('c_lines');
    expect(empty.comments.value.value).toEqual([]);
  });

  it('loads each tree folder once, however often it is asked for', async () => {
    const api = new Machine();
    const { state } = context(api);
    const src = state.treeFolder('app/src');
    expect(state.treeFolder('app/src')).toBe(src);
    await settle();
    expect(src.value.value?.entries.map((e) => e.name)).toEqual(['main.ts', 'cart.ts']);
    expect(api.count('folder', 'app/src')).toBe(1);
  });

  it('only notes versions the first time, then reloads the folder, its tree folder and the file when they move on', async () => {
    const api = new Machine();
    const { state } = context(api, { [QUERY.dir]: 'app/src', [QUERY.open]: 'app/src/main.ts' });
    await state.loadFolder();
    await state.loadFile();
    state.treeFolder('app/src');
    await settle();
    expect([api.count('folder', 'app/src'), api.count('file', 'app/src/main.ts')]).toEqual([2, 1]);
    await state.refreshIfChanged();
    await settle();
    expect(api.calls.at(-1)).toEqual({ fn: 'versions', args: ['app/src', 'app/src/main.ts'] });
    expect([api.count('folder', 'app/src'), api.count('file', 'app/src/main.ts')]).toEqual([2, 1]);

    api.seen.set('app/src', '2');
    await state.refreshIfChanged();
    // what is shown stays while the new one loads
    expect(state.folder.value.value?.path).toBe('app/src');
    await settle();
    expect([api.count('folder', 'app/src'), api.count('file', 'app/src/main.ts')]).toEqual([4, 1]);

    api.seen.set('app/src/main.ts', '2');
    await state.refreshIfChanged();
    await settle();
    expect([api.count('folder', 'app/src'), api.count('file', 'app/src/main.ts')]).toEqual([4, 2]);

    api.failVersions = true;
    api.seen.set('app/src', '3');
    await expect(state.refreshIfChanged()).resolves.toBeUndefined();
    await settle();
    expect(api.count('folder', 'app/src')).toBe(4);
  });

  it('looks only at the folder when no file is open, and Refresh loads every folder and the file again', async () => {
    const api = new Machine();
    const { state, host } = context(api, { [QUERY.dir]: 'app' });
    await state.refreshIfChanged();
    expect(api.calls.at(-1)).toEqual({ fn: 'versions', args: ['app'] });
    state.treeFolder('app');
    state.treeFolder('app/docs');
    await settle();
    host.query.set({ [QUERY.open]: 'app/docs/plan.md' });
    await state.refresh();
    await settle();
    expect([api.count('folder', 'app'), api.count('folder', 'app/docs'), api.count('file', 'app/docs/plan.md')]).toEqual([3, 2, 1]);
    expect(state.file.value.value?.kind).toBe('markdown');
  });

  it('refuses to draw a part outside the Files tab', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const entry: FolderEntry = { name: 'app', path: 'app', uri: 'file:///work/app', type: 'folder', size: 0, modifiedAt: 0, comments: 0 };
    expect(() => mount(TreeNode, { props: { entry, depth: 0 } })).toThrow('A Files tab part was drawn outside the Files tab.');
    expect(() => useFiles()).toThrow();
  });
});

describe('the Files tab api, every call', () => {
  it('asks each read of the picked machine with its args, leaving out the ones not given, and downloads through the hub', async () => {
    const fake = new FakeFilesApi();
    const answers: Record<string, unknown> = {
      'fs/files_folder': await fake.folder('app'), 'fs/files_file': await fake.file('app/src/main.ts'), 'fs/files_paths': await fake.paths(),
      'fs/files_search': await fake.search({ query: 'cart', caseSensitive: false }), 'fs/files_zip': await fake.zip('app'), 'fs/files_versions': await fake.versions(['app']),
      'fs/git_status': await fake.status(), 'fs/git_diff': await fake.diff('app/src/main.ts'), 'fs/git_log': await fake.log('app', 0, 2), 'fs/git_history': await fake.history(),
      'fs/git_commit': await fake.commit('app', 'c3f2a9c'), 'fs/git_blob': await fake.blob(), 'fs/commented_files': await fake.commentedFiles(), 'fs/comment_photo': await fake.photo(),
    };
    const { hub, asked } = fakeHub((name, body) => {
      if (name === 'downloadResource') { return { url: 'https://bucket.test/logo.png?sig=1', mime: 'image/png', size: 48_211 }; }
      const fn = typeof body === 'object' && body !== null ? String(Reflect.get(body, 'fn')) : '';
      if (name !== 'readFn' || !(fn in answers)) { throw new Error(`no ${name} ${fn}`); }
      return answers[fn];
    });
    const api = hubFilesApi(fakeHost(undefined, {}, { hub }), 'desk');
    expect((await api.folder('app')).entries).toHaveLength(6);
    expect((await api.file('app/src/main.ts')).language).toBe('typescript');
    expect((await api.paths()).paths).toContain('app/src/main.ts');
    await api.paths('app');
    expect((await api.search({ query: 'cart', regex: false, caseSensitive: false, word: true, include: '*.ts' })).matches.length).toBeGreaterThan(0);
    expect((await api.zip('app')).name).toBe('app.zip');
    expect((await api.versions(['app'])).versions).toEqual([{ path: 'app', version: '1' }]);
    expect((await api.status()).repos[0]?.branch).toBe('main');
    expect((await api.diff('app/src/main.ts')).diff).toContain('loadSettings');
    await api.diff('app/src/main.ts', 'c3f2a9c', 'b2e1d8f');
    expect((await api.log('app/src/main.ts', 0, 30)).more).toBe(true);
    expect((await api.history('app', 0, 30, '')).upstream).toBe('origin/main');
    await api.history('app', 30, 30, 'pay');
    expect((await api.commit('app', 'c3f2a9c')).commit.email).toBe('ada@example.com');
    expect((await api.blob('app/assets/logo.png', 'HEAD')).mime).toBe('image/svg+xml');
    expect((await api.commentedFiles()).files).toEqual([]);
    expect((await api.photo('p_1')).size).toBe(1000);
    expect(await api.download('file:///work/app/assets/logo.png')).toEqual({ url: 'https://bucket.test/logo.png?sig=1', mime: 'image/png', size: 48_211 });

    const reads = asked.filter((a) => a.name === 'readFn').map((a) => a.body);
    expect(reads).toEqual([
      { fn: 'fs/files_folder', args: { path: 'app' }, on: 'desk' },
      { fn: 'fs/files_file', args: { path: 'app/src/main.ts' }, on: 'desk' },
      { fn: 'fs/files_paths', args: {}, on: 'desk' },
      { fn: 'fs/files_paths', args: { root: 'app' }, on: 'desk' },
      { fn: 'fs/files_search', args: { query: 'cart', regex: false, caseSensitive: false, word: true, include: '*.ts' }, on: 'desk' },
      { fn: 'fs/files_zip', args: { path: 'app' }, on: 'desk' },
      { fn: 'fs/files_versions', args: { paths: ['app'] }, on: 'desk' },
      { fn: 'fs/git_status', args: {}, on: 'desk' },
      { fn: 'fs/git_diff', args: { path: 'app/src/main.ts' }, on: 'desk' },
      { fn: 'fs/git_diff', args: { path: 'app/src/main.ts', rev: 'c3f2a9c', from: 'b2e1d8f' }, on: 'desk' },
      { fn: 'fs/git_log', args: { path: 'app/src/main.ts', skip: 0, limit: 30 }, on: 'desk' },
      { fn: 'fs/git_history', args: { root: 'app', skip: 0, limit: 30 }, on: 'desk' },
      { fn: 'fs/git_history', args: { root: 'app', skip: 30, limit: 30, query: 'pay' }, on: 'desk' },
      { fn: 'fs/git_commit', args: { root: 'app', rev: 'c3f2a9c' }, on: 'desk' },
      { fn: 'fs/git_blob', args: { path: 'app/assets/logo.png', rev: 'HEAD' }, on: 'desk' },
      { fn: 'fs/commented_files', args: { status: 'all' }, on: 'desk' },
      { fn: 'fs/comment_photo', args: { photo: 'p_1' }, on: 'desk' },
    ]);
    expect(asked.find((a) => a.name === 'downloadResource')?.body).toEqual({ uri: 'file:///work/app/assets/logo.png' });
  });

  it('rejects an answer that isn\'t what the fn returns', async () => {
    const { hub } = fakeHub(() => ({ path: 'app' }));
    const api = hubFilesApi(fakeHost(undefined, {}, { hub }), 'desk');
    await expect(api.folder('app')).rejects.toThrow();
  });

  it('writes comments, photos, answers and deletes as the person\'s runs in one chat, and says why a write was refused', async () => {
    const comment = startingComments()[0];
    if (comment === undefined) { throw new Error('fixtures'); }
    const outputs: Record<string, Json> = {
      'fs/comment_add': jsonOf({ ...comment, id: 'c_9', body: 'Lazy import' }),
      'fs/comment_photo_add': jsonOf({ photo: { id: 'p_9', mime: 'image/jpeg', size: 12 }, count: 1 }),
      'fs/comment_resolve': jsonOf({ ...comment, status: 'resolved' }),
      'fs/comment_delete': jsonOf({ deleted: true }),
    };
    const runs: Array<{ fn: string; args: Json }> = [];
    let chats = 0;
    const pageRuns: PageRuns = {
      approvals: [], problem: '', argsOf: () => undefined, attach: () => undefined, approve: () => Promise.resolve(true), refresh: () => undefined, close: () => undefined,
      run: (fn, args) => {
        runs.push({ fn, args });
        const output = outputs[fn];
        return Promise.resolve(output === undefined ? { ok: false as const, problem: 'Only the comment\'s author can do that.' } : { ok: true as const, output });
      },
    };
    const host = { ...fakeHost(), runs: () => { chats++; return pageRuns; } };
    const api = hubFilesApi(host, 'desk');
    expect((await api.addComment({ path: 'app/src/main.ts', body: 'Lazy import', line: 2, endLine: undefined, quote: undefined })).id).toBe('c_9');
    await expect(api.addPhoto('c_9', { mime: 'image/jpeg', data: 'QUJD' })).resolves.toBeUndefined();
    expect((await api.resolve('c_lines', true)).status).toBe('resolved');
    expect(await api.remove('c_lines')).toBe(true);
    await expect(api.reply('c_lines', 'No')).rejects.toThrow('Only the comment\'s author can do that.');
    expect(chats).toBe(1);
    expect(runs).toEqual([
      { fn: 'fs/comment_add', args: { path: 'app/src/main.ts', body: 'Lazy import', line: 2 } },
      { fn: 'fs/comment_photo_add', args: { id: 'c_9', mime: 'image/jpeg', data: 'QUJD' } },
      { fn: 'fs/comment_resolve', args: { id: 'c_lines', resolved: true } },
      { fn: 'fs/comment_delete', args: { id: 'c_lines' } },
      { fn: 'fs/comment_reply', args: { id: 'c_lines', body: 'No' } },
    ]);
  });

  it('sends a comment to a chat without a link when the file has none', async () => {
    const started: unknown[] = [];
    const host = { ...fakeHost(), openChat: (start: unknown) => { started.push(start); return Promise.resolve(); } };
    const comment = startingComments()[1];
    if (comment === undefined) { throw new Error('fixtures'); }
    await hubFilesApi(host, 'desk').sendToChat(comment, undefined);
    expect(started).toEqual([{ title: 'Comment on app/assets/logo.png', run: { fn: 'fs/comment', args: { id: 'c_area' } } }]);
  });
});

describe('the ink', () => {
  it('draws each stroke twice, the halo under the ink, and a single point as a dot', () => {
    const pen = new Pen();
    drawStrokes(pen.context, [[0.5, 0.5], [0, 0, 1, 1]], 200, 100, 4);
    expect([pen.lineCap, pen.lineJoin]).toEqual(['round', 'round']);
    const strokes = pen.drawn.filter((d) => d.startsWith('stroke'));
    expect(strokes).toEqual(['stroke rgba(255,255,255,.85) 8', 'stroke rgba(255,255,255,.85) 8', `stroke ${INK} 4`, `stroke ${INK} 4`]);
    expect(pen.drawn.slice(0, 4)).toEqual(['begin', 'move 100,50', 'line 100.1,50', 'stroke rgba(255,255,255,.85) 8']);
    expect(pen.drawn.slice(4, 8)).toEqual(['begin', 'move 0,0', 'line 200,100', 'stroke rgba(255,255,255,.85) 8']);
  });

  it('makes a marked-up copy no bigger than a photo, or none when the picture can\'t be read back', () => {
    const pen = new Pen();
    const toUrl = canvasesDrawWith(pen);
    const img = document.createElement('img');
    Object.defineProperty(img, 'naturalWidth', { value: 4096 });
    Object.defineProperty(img, 'naturalHeight', { value: 1024 });
    expect(markedCopy(img, [[0.1, 0.1, 0.2, 0.2]])).toBe('QUJD');
    expect(pen.drawn[0]).toBe('image 0,0 2048x512');
    expect(pen.drawn).toContain(`stroke ${INK} 8.192`);
    expect(toUrl).toHaveBeenCalledWith('image/png');

    // a small picture keeps its size and the line is never thinner than 3px
    const small = new Pen();
    canvasesDrawWith(small);
    const tiny = document.createElement('img');
    Object.defineProperty(tiny, 'clientWidth', { value: 100 });
    Object.defineProperty(tiny, 'clientHeight', { value: 50 });
    expect(markedCopy(tiny, [[0.5, 0.5]])).toBe('QUJD');
    expect(small.drawn[0]).toBe('image 0,0 100x50');
    expect(small.drawn).toContain(`stroke ${INK} 3`);

    pen.failImage = true;
    canvasesDrawWith(pen);
    expect(markedCopy(img, [[0.1, 0.1]])).toBeUndefined();
    canvasesDrawWith(null);
    expect(markedCopy(img, [[0.1, 0.1]])).toBeUndefined();
  });

  /** Pictures that load (or fail) as soon as they are given a URL, at a size. */
  function picturesLoad(width: number, height: number) {
    class Picture {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      readonly naturalWidth = width;
      readonly naturalHeight = height;
      set src(url: string) { queueMicrotask(() => { if (url.includes('broken')) { this.onerror?.(); } else { this.onload?.(); } }); }
    }
    vi.stubGlobal('Image', Picture);
    const revoked: string[] = [];
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url) => { revoked.push(url); });
    return revoked;
  }

  it('shrinks a photo to at most 2048px: a small PNG screenshot stays PNG, a big one or a camera photo turns JPEG', async () => {
    const revoked = picturesLoad(3000, 1500);
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:photo');
    const pen = new Pen();
    const toUrl = canvasesDrawWith(pen);
    const shot = await shrinkPhoto(new File([new Uint8Array(10)], 'shot.png', { type: 'image/png' }));
    expect(shot).toEqual({ mime: 'image/png', data: 'QUJD', url: 'data:image/png;base64,QUJD' });
    expect(pen.drawn[0]).toBe('image 0,0 2048x1024');
    const big = await shrinkPhoto(new File([new Uint8Array(1.6 * 1024 * 1024)], 'big.png', { type: 'image/png' }));
    expect(big.mime).toBe('image/jpeg');
    const camera = await shrinkPhoto(new File([new Uint8Array(10)], 'cat.jpg', { type: 'image/jpeg' }));
    expect(camera).toEqual({ mime: 'image/jpeg', data: 'QUJD', url: 'data:image/jpeg;base64,QUJD' });
    expect(toUrl).toHaveBeenLastCalledWith('image/jpeg', 0.85);
    expect(revoked).toEqual(['blob:photo', 'blob:photo', 'blob:photo']);
  });

  it('says when a photo can\'t be read or shrunk, and lets go of its URL either way', async () => {
    const revoked = picturesLoad(10, 10);
    vi.spyOn(URL, 'createObjectURL').mockReturnValueOnce('blob:broken').mockReturnValueOnce('blob:fine');
    canvasesDrawWith(null);
    const file = new File([new Uint8Array(4)], 'x.png', { type: 'image/png' });
    await expect(shrinkPhoto(file)).rejects.toThrow('That picture couldn\'t be read.');
    await expect(shrinkPhoto(file)).rejects.toThrow('This browser can\'t shrink pictures.');
    expect(revoked).toEqual(['blob:broken', 'blob:fine']);
  });
});

/** A highlighter whose grammar arrives when `ready` settles: plain text until then, `const` as a keyword after. */
function highlighter(ready: Promise<boolean>) {
  let better = false;
  const prepared: string[] = [];
  const hl: CodeHighlighter = {
    tokens: (code: string): readonly CodeToken[] => (better
      ? code.split(/(\bconst\b)/).filter((t) => t !== '').map((t): CodeToken => ({ kind: t === 'const' ? 'keyword' : 'plain', text: t }))
      : [{ kind: 'plain', text: code }]),
    prepare: (language: string) => { prepared.push(language); return ready.then((b) => { better = b; return b; }); },
    knows: () => true,
  };
  return { hl, prepared };
}

const CODE = ['const a = 1;', 'const b = 2;', '', 'export { a, b };'].join('\n');

describe('the code view', () => {
  it('draws plain text with a line for each, no empty line after the last newline, and \\r\\n endings trimmed', () => {
    const wrapper = mount(CodeView, { props: { text: 'one\r\ntwo\r\n\r\nfour\n' } });
    const lines = wrapper.findAll('.line');
    expect(lines.map((l) => l.find('.text').text())).toEqual(['one', 'two', '', 'four']);
    // a blank line still holds its row
    const blank = mount(CodeView, { props: { text: 'one\n\nthree' } }).findAll('.line .text');
    expect(blank.map((t) => t.findAll('span').length)).toEqual([1, 0, 1]);
    expect(blank[1]?.element.innerHTML).toBe(' ');
    expect(lines.map((l) => l.find('.num').element.tagName)).toEqual(['SPAN', 'SPAN', 'SPAN', 'SPAN']);
    expect(wrapper.find('.all').exists()).toBe(false);
    expect(mount(CodeView, { props: { text: '' } }).findAll('.line')).toHaveLength(1);
  });

  it('colours code once its grammar loads, and stays plain when the grammar doesn\'t come', async () => {
    const ready = deferred<boolean>();
    const { hl, prepared } = highlighter(ready.promise);
    const wrapper = mount(CodeView, { props: { text: CODE, language: 'typescript' }, global: { provide: { [CODE_HIGHLIGHTER]: hl } } });
    expect(prepared).toEqual(['typescript']);
    expect(wrapper.findAll('.tok-keyword')).toHaveLength(0);
    ready.resolve(true);
    await settle();
    expect(wrapper.findAll('.tok-keyword').map((t) => t.text())).toEqual(['const', 'const']);
    expect(wrapper.findAll('.line')[1]?.find('.text').text()).toBe('const b = 2;');

    const never = highlighter(Promise.resolve(false));
    const plain = mount(CodeView, { props: { text: CODE, language: 'cobol' }, global: { provide: { [CODE_HIGHLIGHTER]: never.hl } } });
    await settle();
    expect(plain.findAll('.tok-keyword')).toHaveLength(0);
    const failing: CodeHighlighter = { ...never.hl, prepare: () => Promise.reject(new Error('no grammar')) };
    const broken = mount(CodeView, { props: { text: CODE, language: 'cobol' }, global: { provide: { [CODE_HIGHLIGHTER]: failing } } });
    await settle();
    expect(broken.findAll('.tok-plain')).toHaveLength(3);
    const untyped = highlighter(Promise.resolve(true));
    mount(CodeView, { props: { text: CODE }, global: { provide: { [CODE_HIGHLIGHTER]: untyped.hl } } });
    expect(untyped.prepared).toEqual([]);
  });

  it('draws change bars for added and changed lines and where lines were removed, and none for an empty diff', () => {
    const diff = ['@@ -1,4 +1,4 @@', '-const a = 0;', '+const a = 1;', ' const b = 2;', '-gone', ' ', '+export { a, b };'].join('\n');
    const wrapper = mount(CodeView, { props: { text: CODE, diff } });
    expect(wrapper.findAll('.bar').map((b) => b.classes().filter((c) => c !== 'bar'))).toEqual([['modified'], [], ['removed'], ['added']]);
    const none = mount(CodeView, { props: { text: CODE, diff: '' } });
    expect(none.findAll('.bar').every((b) => b.classes().length === 1)).toBe(true);
  });

  it('chooses a line, stretches the choice with shift, and asks to comment on just those lines', async () => {
    const wrapper = mount(CodeView, { props: { text: CODE, commentable: true } });
    const num = (n: number) => wrapper.findAll('.num')[n - 1];
    await num(3)?.trigger('click');
    await num(1)?.trigger('click', { shiftKey: true });
    expect(wrapper.findAll('.line').map((l) => l.classes('chosen'))).toEqual([true, true, true, false]);
    expect(num(2)?.attributes('aria-pressed')).toBe('true');
    expect(wrapper.find('.ask-button').text()).toBe('Comment on lines 1–3');
    await wrapper.find('.ask-button').trigger('click');
    expect(wrapper.emitted('comment')).toEqual([[{ line: 1, endLine: 3, quote: 'const a = 1;\nconst b = 2;\n', selected: false }]]);
    expect(wrapper.find('.ask').exists()).toBe(false);

    await num(4)?.trigger('click');
    expect(wrapper.find('.ask-button').text()).toBe('Comment on line 4');
    await num(4)?.trigger('click');
    expect(wrapper.find('.ask').exists()).toBe(false);
    // shift with nothing chosen yet starts a choice
    await num(2)?.trigger('click', { shiftKey: true });
    expect(wrapper.find('.ask-button').text()).toBe('Comment on line 2');
  });

  it('comments on text selected across lines, and ignores selections that are empty or outside the code', async () => {
    const wrapper = mount(CodeView, { props: { text: CODE, commentable: true }, attachTo: document.body });
    const textOf = (n: number): Node => {
      const node = wrapper.findAll('.line')[n - 1]?.find('.text span').element.firstChild;
      if (node === undefined || node === null) { throw new Error(`no text on line ${n}`); }
      return node;
    };
    const select = async (from: Node, at: number, to: Node, end: number) => {
      const range = document.createRange();
      range.setStart(from, at);
      range.setEnd(to, end);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
      await wrapper.find('.code').trigger('mouseup');
    };
    await wrapper.findAll('.num')[0]?.trigger('click');
    await select(textOf(1), 6, textOf(2), 7);
    expect(wrapper.findAll('.line.chosen')).toHaveLength(0);
    expect(wrapper.find('.ask-button').text()).toBe('Comment on the selected text');
    // the button sits under the selection's last line
    expect(wrapper.find('.line[data-line="2"] + .ask').exists()).toBe(true);
    await wrapper.find('.ask-button').trigger('click');
    const sent = wrapper.emitted('comment')?.[0]?.[0];
    expect(sent).toMatchObject({ line: 1, endLine: 2, selected: true });
    // the selected text, as the browser gives it
    expect(JSON.stringify(sent)).toMatch(/"quote":"[^"]*\w/);
    expect(wrapper.find('.ask').exists()).toBe(false);

    await select(textOf(1), 2, textOf(1), 2);
    expect(wrapper.find('.ask').exists()).toBe(false);
    const outside = document.createElement('p');
    outside.textContent = 'not code';
    document.body.append(outside);
    const away = outside.firstChild;
    if (away === null) { throw new Error('no text'); }
    await select(away, 0, away, 3);
    expect(wrapper.find('.ask').exists()).toBe(false);
  });

  it('lets nothing be chosen when it isn\'t commentable', async () => {
    const wrapper = mount(CodeView, { props: { text: CODE }, attachTo: document.body });
    const range = document.createRange();
    range.selectNodeContents(wrapper.find('.line .text').element);
    window.getSelection()?.addRange(range);
    await wrapper.find('.code').trigger('mouseup');
    expect(wrapper.find('.ask').exists()).toBe(false);
  });

  it('draws a long file\'s first 3000 lines and the lines with threads past them, until asked for all', async () => {
    const text = Array.from({ length: 3005 }, (_, i) => `line ${i + 1}`).join('\n');
    const wrapper = mount(CodeView, { props: { text, marked: new Set([3004, 10, 9999]) } });
    const shown = () => wrapper.findAll('.line').map((l) => Number(l.attributes('data-line')));
    expect(shown()).toHaveLength(3001);
    expect(shown().at(-1)).toBe(3004);
    await wrapper.find('.all').trigger('click');
    expect(wrapper.find('.all').exists()).toBe(false);
    expect(shown()).toHaveLength(3005);
  });
});

/**
 * Mount one open file's pane over a machine and load the file (and its comments): as when a file is opened, the pane
 * is drawn first and the file loads after, or (`loaded`) the file is already loaded when the pane is drawn, as when
 * coming back to it from the Changes view.
 */
async function pane(path: string, setup: (api: Machine) => void = () => undefined, query: Record<string, string> = {}, loaded = false) {
  const api = new Machine();
  setup(api);
  const dir = path.slice(0, path.lastIndexOf('/'));
  const c = context(api, { [QUERY.dir]: dir, [QUERY.open]: path, ...query });
  if (loaded) { await c.state.loadFile(); }
  const wrapper = mount(FilePane, { attachTo: document.body, global: { provide: c.provide } });
  if (!loaded) { await c.state.loadFile(); }
  await settle();
  return { ...c, api, wrapper };
}
/** Something to look inside: a mounted component or one of its elements. */
type Findable = Pick<DOMWrapper<Element>, 'findAll'>;
const tabNames = (wrapper: Findable) => wrapper.findAll('.tab').map((t) => t.text());
const button = (wrapper: Findable, text: string) => {
  const found = wrapper.findAll('button').find((b) => b.text() === text);
  if (found === undefined) { throw new Error(`no ${text} button`); }
  return found;
};

describe('the file pane', () => {
  it('draws an SVG from its own text, with Source, Compare and History tabs, and without downloading it', async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>';
    const { wrapper, api } = await pane('app/assets/mark.svg', (m) => { m.extra.set('app/assets/mark.svg', fileOf('app/assets/mark.svg', { kind: 'svg', mime: 'image/svg+xml', text: svg, repo: true, git: 'modified' })); });
    expect(wrapper.find('.image img').attributes('src')).toBe(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`);
    expect(tabNames(wrapper)).toEqual(['Preview', 'Source', 'Compare', 'History']);
    expect(api.count('download')).toBe(0);
    expect(wrapper.find('.mark.modified').text()).toBe('Changed');
    expect(wrapper.find('.comments > p.dim').text()).toContain(', mark an area of the picture');
  });

  it('says why a picture couldn\'t be downloaded', async () => {
    const { wrapper } = await pane('app/assets/logo.png', (m) => { m.failDownload = 'The machine is offline.'; });
    expect(wrapper.find('.image').exists()).toBe(false);
    expect(wrapper.find('.view .bad').text()).toBe('The machine is offline.');
  });

  it('plays audio and video and shows a pdf from their downloads, with a placeholder until the bytes are there', async () => {
    const kinds = [['app/media/song.mp3', 'audio', 'audio.media'], ['app/media/clip.mp4', 'video', 'video.media'], ['app/docs/guide.pdf', 'pdf', 'iframe.pdf']] as const;
    for (const [path, kind, selector] of kinds) {
      const { wrapper } = await pane(path, (m) => { m.extra.set(path, fileOf(path, { kind, mime: 'application/octet-stream' })); });
      expect(wrapper.find(selector).attributes('src')).toBe('about:blank');
      expect(tabNames(wrapper)).toEqual([]);
    }
    const slow = deferred<{ url: string; mime: string; size: number }>();
    const { wrapper } = await pane('app/media/song.mp3', (m) => {
      m.extra.set('app/media/song.mp3', fileOf('app/media/song.mp3', { kind: 'audio', mime: 'audio/mpeg' }));
      m.download = () => slow.promise;
    });
    expect(wrapper.find('[data-ui="Skeleton"]').exists()).toBe(true);
    slow.resolve({ url: 'https://bucket.test/song.mp3', mime: 'audio/mpeg', size: 100 });
    await settle();
    expect(wrapper.find('audio').attributes('src')).toBe('https://bucket.test/song.mp3');
  });

  it('draws HTML in a frame with no scripts, and a binary file as a hex dump of its first bytes', async () => {
    const html = await pane('app/site/index.html', (m) => { m.extra.set('app/site/index.html', fileOf('app/site/index.html', { kind: 'html', mime: 'text/html', text: '<p>Hello</p><script>alert(1)</script>', repo: true })); });
    const frame = html.wrapper.find('iframe.frame');
    expect([frame.attributes('sandbox'), frame.attributes('srcdoc'), frame.attributes('title')]).toEqual(['', '<p>Hello</p><script>alert(1)</script>', 'index.html']);
    expect(html.wrapper.find('.note').text()).toContain('Shown without its scripts.');
    expect(tabNames(html.wrapper)).toEqual(['Preview', 'Source', 'History']);

    const head = btoa('PNG\u0000\u0001ABCDEFGHIJKLMNOP');
    const bin = await pane('app/data/blob.bin', (m) => { m.extra.set('app/data/blob.bin', fileOf('app/data/blob.bin', { kind: 'binary', mime: 'application/octet-stream', head, size: 2048 })); });
    const rows = bin.wrapper.findAll('.hex .row');
    expect(rows.map((r) => r.find('.off').text())).toEqual(['00000000', '00000010']);
    expect(rows[0]?.find('.text').text()).toBe('PNG..ABCDEFGHIJK');
    expect(bin.wrapper.find('.hex + .note').text()).toBe('The first 21 B of 2.0 KB.');

    const whole = await pane('app/data/small.bin', (m) => { m.extra.set('app/data/small.bin', fileOf('app/data/small.bin', { kind: 'binary', mime: 'application/octet-stream', head: btoa('AB'), size: 2 })); });
    expect(whole.wrapper.find('.hex .row .bytes').text()).toBe('41 42');
    expect(whole.wrapper.find('.hex + .note').exists()).toBe(false);
    const empty = await pane('app/data/empty.bin', (m) => { m.extra.set('app/data/empty.bin', fileOf('app/data/empty.bin', { kind: 'binary', mime: 'application/octet-stream', size: 0 })); });
    expect(empty.wrapper.findAll('.hex .row')).toHaveLength(0);
  });

  it('draws plain text and an empty file as code, and says when a long file was cut', async () => {
    const { wrapper } = await pane('app/notes.txt', (m) => { m.extra.set('app/notes.txt', fileOf('app/notes.txt', { text: 'first\nsecond', truncated: true, size: 3 * 1024 * 1024 })); });
    expect(wrapper.findAll('.code .line .text').map((t) => t.text())).toEqual(['first', 'second']);
    expect(wrapper.find('.note').text()).toBe('This file is long; only its start is shown.');
    expect(wrapper.find('.meta').text()).toBe('3.0 MB');
    expect(wrapper.find('.comments > p.dim').text()).not.toContain('picture');
    const empty = await pane('app/empty.txt', (m) => { m.extra.set('app/empty.txt', fileOf('app/empty.txt', { size: 0 })); });
    expect(empty.wrapper.findAll('.code .line')).toHaveLength(1);
    expect(empty.wrapper.find('.meta').text()).toBe('0 B');
  });

  it('says why JSON that isn\'t valid can\'t be drawn as a tree', async () => {
    const { wrapper } = await pane('app/broken.json', (m) => { m.extra.set('app/broken.json', fileOf('app/broken.json', { kind: 'json', mime: 'application/json', text: '{"name": ' })); });
    expect(wrapper.find('.view .bad').text()).toMatch(/^This isn't valid JSON \(.+\)\. The Source tab shows it as it is\.$/);
    await button(wrapper, 'Source').trigger('click');
    expect(wrapper.find('.code .line .text').element.textContent).toBe('{"name": ');
  });

  it('shows a markdown file\'s source on its Source tab, where a line can be commented on', async () => {
    const { wrapper, api } = await pane('app/docs/plan.md', undefined, { [QUERY.pane]: 'source' });
    expect(wrapper.find('.doc').exists()).toBe(false);
    const lines = wrapper.findAll('.code .line');
    expect(lines[0]?.find('.text').text()).toBe('# Checkout plan');
    await lines[2]?.find('.num').trigger('click');
    await wrapper.find('.ask-button').trigger('click');
    expect(wrapper.find('.thread-row .composer .title').text()).toBe('Comment on line 3');
    expect(wrapper.find('.thread-row .composer .photo').exists()).toBe(true);
    await wrapper.find('.thread-row textarea').setValue('Card first.');
    await wrapper.find('.thread-row form').trigger('submit');
    await settle();
    expect(api.calls.find((c) => c.fn === 'addComment')?.args).toMatchObject({ path: 'app/docs/plan.md', line: 3, endLine: 3, quote: '1. Pay by card.', body: 'Card first.' });
    expect(wrapper.find('.thread-row .composer').exists()).toBe(false);
    expect(wrapper.findAll('.thread-row [data-comment]')).toHaveLength(1);
  });

  it('falls back to Preview for a tab the file doesn\'t have', async () => {
    const { wrapper } = await pane('app/package.json', undefined, { [QUERY.pane]: 'compare' });
    expect(wrapper.find('.json').exists()).toBe(true);
    expect(wrapper.find('.tab[aria-selected="true"]').text()).toBe('Preview');
  });

  it('shows the changes of a file, waits on them while they load, and opens its history and a picture\'s compare', async () => {
    const changed = await pane('app/src/main.ts', undefined, { [QUERY.pane]: 'changes' });
    expect(changed.wrapper.find('.tab[aria-selected="true"]').text()).toBe('Changes');
    expect(changed.wrapper.find('.view').text()).toContain('loadSettings');
    const stuck = await pane('app/src/main.ts', (m) => { m.failDiff = true; }, { [QUERY.pane]: 'changes' });
    expect(stuck.wrapper.find('.view [data-ui="Skeleton"]').exists()).toBe(true);
    // without the diff the code has no change bars
    await button(stuck.wrapper, 'Preview').trigger('click');
    expect(stuck.wrapper.findAll('.code .bar.modified')).toHaveLength(0);
    await button(stuck.wrapper, 'History').trigger('click');
    await settle();
    expect(stuck.host.query.get(QUERY.pane)).toBe('history');
    expect(stuck.wrapper.find('.view').text()).toContain('Checkout: pay later');
    const picture = await pane('app/assets/logo.png', undefined, { [QUERY.pane]: 'compare' });
    expect(picture.api.calls.some((c) => c.fn === 'download')).toBe(true);
    expect(picture.wrapper.find('.view img').exists()).toBe(true);
  });

  it('draws a file already loaded when it is drawn (back from Changes): the picture downloads and code has its change bars', async () => {
    const picture = await pane('app/assets/logo.png', undefined, {}, true);
    expect(picture.api.count('download')).toBe(1);
    expect(picture.wrapper.find('.image').exists()).toBe(true);
    const code = await pane('app/src/main.ts', undefined, {}, true);
    expect(code.wrapper.findAll('.code .bar.modified').length).toBeGreaterThan(0);
  });

  it('marks the lines asked for and scrolls to them, on the Source tab of a kind whose preview isn\'t its text', async () => {
    const scrolled: string[] = [];
    vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(function (this: HTMLElement) { scrolled.push(this.dataset['line'] ?? ''); });
    const code = await pane('app/src/main.ts', undefined, { [QUERY.line]: '6-7' });
    expect(code.wrapper.findAll('.line.goto').map((l) => l.attributes('data-line'))).toEqual(['6', '7']);
    expect(scrolled).toEqual(['6']);
    const doc = await pane('app/README.md', undefined, { [QUERY.line]: '3' });
    expect(doc.wrapper.find('.tab[aria-selected="true"]').text()).toBe('Source');
    expect(doc.wrapper.findAll('.line.goto').map((l) => l.attributes('data-line'))).toEqual(['3']);
  });

  it('shows the folders it is in as a trail, each going back there', async () => {
    const { wrapper, host } = await pane('app/src/main.ts');
    expect(wrapper.findAll('.crumbs .crumb').map((c) => c.text())).toEqual(['Roots', 'app', 'src']);
    await button(wrapper, 'src').trigger('click');
    expect([host.query.get(QUERY.open), host.query.get(QUERY.dir)]).toEqual([undefined, 'app/src']);
    const top = await pane('app/src/cart.ts', undefined, { [QUERY.dir]: '' });
    await button(top.wrapper, 'Roots').trigger('click');
    expect([top.host.query.get(QUERY.open), top.host.query.get(QUERY.dir)]).toEqual([undefined, undefined]);
  });

  it('downloads the file under its own name, and says when it can\'t', async () => {
    const clicked: Array<{ href: string; download: string }> = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) { clicked.push({ href: this.href, download: this.download }); });
    const { wrapper, api, host } = await pane('app/data/people.csv');
    await button(wrapper, 'Download').trigger('click');
    await settle();
    expect(clicked).toEqual([{ href: 'about:blank', download: 'people.csv' }]);
    api.failDownload = 'Too big to download.';
    await button(wrapper, 'Download').trigger('click');
    await settle();
    expect(host.toasts).toEqual(['Couldn\'t download it: Too big to download.']);
  });

  it('says why the file couldn\'t be opened', async () => {
    const { wrapper } = await pane('app/src/gone.ts');
    expect(wrapper.find('.problem').text()).toBe('app/src/gone.ts doesn\'t exist.');
  });

  it('comments on the whole file, says when that fails, and cancels a comment', async () => {
    const { wrapper, api, host } = await pane('app/src/cart.ts', (m) => { m.failAdd = 'Comments are full.'; });
    expect(wrapper.find('.comments > p.dim').text()).toContain('No comments yet.');
    await button(wrapper, 'Comment on this file').trigger('click');
    expect(wrapper.find('.comments .composer .title').text()).toBe('Comment on this file');
    expect(wrapper.find('.comments > p.dim').exists()).toBe(false);
    await wrapper.find('.comments textarea').setValue('Needs tests.');
    await wrapper.find('.comments form').trigger('submit');
    await settle();
    expect(host.toasts).toEqual(['Couldn\'t add the comment: Comments are full.']);
    expect(wrapper.find('.comments .composer').exists()).toBe(true);
    api.failAdd = '';
    await wrapper.find('.comments form').trigger('submit');
    await settle();
    expect(host.toasts.at(-1)).toBe('Comment added');
    expect(api.calls.find((c) => c.fn === 'addComment')?.args).toEqual({ path: 'app/src/cart.ts', body: 'Needs tests.', line: undefined, endLine: undefined, quote: undefined, selected: undefined, strokes: undefined, area: undefined, markup: undefined });
    expect(wrapper.find('.comments-head .dim').text()).toBe('1 open');
    expect(wrapper.findAll('.comments [data-comment]')).toHaveLength(1);
    await button(wrapper, 'Comment on this file').trigger('click');
    await button(wrapper.find('.comments .composer'), 'Cancel').trigger('click');
    expect(wrapper.find('.comments .composer').exists()).toBe(false);
  });

  it('says why its comments couldn\'t be read', async () => {
    const { wrapper } = await pane('app/src/cart.ts', (m) => { m.failComments = 'Comments are off on this machine.'; });
    expect(wrapper.find('.comments .bad').text()).toBe('Comments are off on this machine.');
  });

  it('takes a deleted thread away, and starts afresh when another file opens', async () => {
    const { wrapper, host, state } = await pane('app/src/main.ts');
    await button(wrapper.find('[data-comment="c_lines"]'), 'Delete').trigger('click');
    await settle();
    expect(wrapper.find('[data-comment="c_lines"]').exists()).toBe(false);
    await wrapper.findAll('.code .num')[0]?.trigger('click');
    await wrapper.find('.ask-button').trigger('click');
    expect(wrapper.find('.composer').exists()).toBe(true);
    host.query.set({ [QUERY.open]: 'app/src/cart.ts' });
    await state.loadFile();
    await settle();
    expect(wrapper.find('.name').text()).toBe('cart.ts');
    expect(wrapper.find('.composer').exists()).toBe(false);
  });

  it('shows a picture\'s thread when its pin is clicked, and lists the marked area with its number', async () => {
    const scrolled: string[] = [];
    vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(function (this: HTMLElement) { scrolled.push(this.getAttribute('data-comment') ?? ''); });
    const { wrapper } = await pane('app/assets/logo.png');
    await wrapper.find('.image .pin').trigger('click');
    expect(scrolled).toEqual(['c_area']);
    expect(wrapper.find('.comments [data-comment="c_area"]').exists()).toBe(true);
  });
});

/** Mount a picture over the fake machine, its canvas 200×100 on screen and drawing with a pen. */
function picture(props: { comments?: Comment[]; commentable?: boolean; saved?: number; uri?: string } = {}) {
  const pen = new Pen();
  canvasesDrawWith(pen);
  vi.spyOn(HTMLCanvasElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 200, 100));
  const c = context();
  const wrapper = mount(ImageView, { props: { src: 'data:image/png;base64,QUJD', alt: 'logo.png', commentable: true, ...props }, attachTo: document.body, global: { provide: c.provide } });
  const img = wrapper.find('img').element;
  Object.defineProperty(img, 'naturalWidth', { value: 1000 });
  Object.defineProperty(img, 'naturalHeight', { value: 500 });
  return { ...c, pen, wrapper };
}

describe('the picture', () => {
  it("is the app's picture, with the file's uri so its actions work on it", () => {
    const { wrapper } = picture({ uri: 'file:///work/app/assets/logo.png' });
    expect(wrapper.find('.hint').text()).toBe('Click it to open it large');
    const img = wrapper.get('[data-ui=Image]');
    expect([img.attributes('data-where'), img.attributes('data-uri'), img.attributes('data-size')]).toEqual(['page', 'file:///work/app/assets/logo.png', 'fit']);
  });

  it('can\'t be marked up when it isn\'t commentable', () => {
    const { wrapper } = picture({ commentable: false });
    expect(wrapper.findAll('button').some((b) => b.text() === 'Mark an area')).toBe(false);
  });

  it("marks an area with the app's markup component and sends the marks as strokes, with their area and a marked copy", async () => {
    const { wrapper } = picture();
    await button(wrapper, 'Mark an area').trigger('click');
    await settle();
    expect(wrapper.find('.hint').text()).toContain('Draw around what you mean');
    const markup = wrapper.find('[data-ui=ImageMarkup]');
    // the shared markup component, in edit mode with the comment box under the picture, offering fs's marks
    expect([markup.attributes('data-mode'), markup.attributes('data-marks')]).toEqual(['edit', 'pen,arrow,box,ellipse']);
    expect(markup.find('.composer').exists()).toBe(true);
    await markup.find('[data-fake=draw]').trigger('click');
    await wrapper.find('.composer textarea').setValue('Smaller circle.');
    await wrapper.find('.composer').trigger('submit');
    const sent = z.object({ strokes: z.array(z.array(z.number())), area: z.unknown(), markup: z.unknown(), body: z.string() }).optional().parse(wrapper.emitted('markup')?.[0]?.[0]);
    expect(sent?.body).toBe('Smaller circle.');
    expect(sent?.strokes).toEqual([[0.1, 0.1, 0.5, 0.5], [0.6, 0.2, 0.8, 0.2, 0.8, 0.4, 0.6, 0.4, 0.6, 0.2]]);
    expect(sent?.area).toEqual({ x: 90, y: 45, w: 720, h: 210 });
    expect(sent?.markup).toBe('QUJD');
  });

  it('asks for a drawing before sending, and stops on Cancel or once a markup is saved', async () => {
    const { wrapper, host } = picture({ saved: 0 });
    await button(wrapper, 'Mark an area').trigger('click');
    await settle();
    await wrapper.find('[data-fake=draw]').trigger('click');
    await wrapper.find('[data-fake=clear]').trigger('click');
    await wrapper.find('.composer textarea').setValue('Here.');
    await wrapper.find('.composer').trigger('submit');
    expect(wrapper.emitted('markup')).toBeUndefined();
    expect(host.toasts).toEqual(['Draw on the picture first']);
    await button(wrapper.find('.tools'), 'Cancel').trigger('click');
    expect(wrapper.find('[data-ui=ImageMarkup]').exists()).toBe(false);
    await button(wrapper, 'Mark an area').trigger('click');
    await settle();
    expect(wrapper.find('[data-ui=ImageMarkup]').exists()).toBe(true);
    await wrapper.setProps({ saved: 1 });
    expect(wrapper.find('[data-ui=ImageMarkup]').exists()).toBe(false);
    wrapper.unmount();
  });

  it("turns arrows and circles into strokes, the arrow's head in the picture's proportions", () => {
    const strokes = markupStrokes({ width: 200, height: 100, shapes: [
      { id: 'a', kind: 'arrow', points: [[0.1, 0.5], [0.9, 0.5]] },
      { id: 'e', kind: 'ellipse', points: [[0.2, 0.2], [0.4, 0.6]] },
      { id: 'p', kind: 'pin', points: [[0.5, 0.5]] },
    ] });
    expect(strokes).toHaveLength(3);
    expect(strokes[0]).toEqual([0.1, 0.5, 0.9, 0.5]);
    expect(strokes[1]?.slice(2, 4)).toEqual([0.9, 0.5]);
    expect(strokes[2]?.slice(0, 2)).toEqual([0.4, 0.4]);
    expect(strokes[2]?.length).toBe(74);
  });

  it('draws earlier marks with numbered pins, resolved ones apart, and says which pin was clicked', async () => {
    const [, area] = startingComments();
    if (area === undefined) { throw new Error('fixtures'); }
    const comments: Comment[] = [area, { ...area, id: 'c_done', status: 'resolved', strokes: [[0.7, 0.7]] }, { ...area, id: 'c_blank', strokes: [] }];
    const { wrapper } = picture({ comments });
    const pins = wrapper.findAll('.pin');
    expect(pins.map((p) => [p.text(), p.classes().includes('resolved'), p.attributes('style')])).toEqual([
      ['1', false, 'left: 20%; top: 25%;'], ['2', true, 'left: 70%; top: 70%;'],
    ]);
    expect(wrapper.findAll('polyline').map((p) => [p.classes(), p.attributes('points')])).toEqual([[['open'], expect.stringContaining('0.2,0.25 0.3,0.18')], [['resolved'], '0.7,0.7 0.7,0.7']]);
    await pins[1]?.trigger('click');
    expect(wrapper.emitted('pin')).toEqual([['c_done']]);
  });
});

/** A folder or file of the tree. */
function entryOf(path: string, type: 'file' | 'folder', more: Partial<FolderEntry> = {}): FolderEntry {
  return { name: path.split('/').at(-1) ?? path, path, uri: `file:///work/${path}`, type, size: 0, modifiedAt: 0, comments: 0, ...more };
}

describe('the tree', () => {
  it('starts open on the way to the open folder, and closes when its current folder is chosen again', async () => {
    const { provide, host } = context(undefined, { [QUERY.dir]: 'app/src' });
    const wrapper = mount(TreeNode, { props: { entry: entryOf('app/src', 'folder', { git: 'modified', comments: 1 }), depth: 1 }, global: { provide } });
    expect(wrapper.find('.kids .note').text()).toBe('Loading…');
    await settle();
    const row = wrapper.find('.row');
    expect([row.attributes('aria-expanded'), row.attributes('aria-current'), row.attributes('style')]).toEqual(['true', 'page', 'padding-left: 22px;']);
    expect(wrapper.find('.count').attributes('title')).toBe('1 open comment');
    expect(wrapper.find('.mark').attributes('title')).toBe('Changed');
    expect(wrapper.findAll('.kids .name').map((n) => n.text())).toEqual(['main.ts', 'cart.ts']);
    await row.trigger('click');
    expect(row.attributes('aria-expanded')).toBe('false');
    expect(wrapper.find('.kids').exists()).toBe(false);
    await row.trigger('click');
    expect(row.attributes('aria-expanded')).toBe('true');
    await wrapper.findAll('.kids .row')[1]?.trigger('click');
    expect([host.query.get(QUERY.open), host.query.get(QUERY.dir)]).toEqual(['app/src/cart.ts', 'app/src']);
    expect(wrapper.findAll('.kids .row')[1]?.attributes('aria-current')).toBe('page');
    expect(row.attributes('aria-current')).toBeUndefined();
  });

  it('opens a closed folder when chosen, and says why a folder couldn\'t be read', async () => {
    const { provide, host } = context(undefined, { [QUERY.dir]: 'app' });
    const wrapper = mount(TreeNode, { props: { entry: entryOf('app/gone', 'folder', { comments: 3 }), depth: 0 }, global: { provide } });
    expect(wrapper.find('.row').attributes('aria-expanded')).toBe('false');
    expect(wrapper.find('.count').attributes('title')).toBe('3 open comments');
    await wrapper.find('.row').trigger('click');
    await settle();
    expect(host.query.get(QUERY.dir)).toBe('app/gone');
    expect(wrapper.find('.kids .note.bad').text()).toBe('app/gone isn\'t a folder.');
    const file = mount(TreeNode, { props: { entry: entryOf('app/README.md', 'file'), depth: 0 }, global: { provide } });
    expect(file.find('.row').attributes('aria-expanded')).toBeUndefined();
    expect(file.find('.twist').text()).toBe('');
  });
});

describe('the JSON tree', () => {
  it('colours each kind of value, folds lists and objects, and starts the third level closed', async () => {
    const wrapper = mount(JsonView, { props: { text: '{"name":"shop","n":3,"ok":true,"none":null,"list":[1,"two"],"deep":{"a":{"b":1}}}' } });
    const leaf = (kind: string) => wrapper.findAll(`.tok-${kind}`).map((t) => t.text());
    expect(leaf('string')).toEqual(['"shop"', '"two"']);
    expect(leaf('number')).toEqual(['3', '1']);
    expect(leaf('literal')).toEqual(['true', 'null']);
    const toggles = () => wrapper.findAll('.toggle').map((t) => [t.text(), t.attributes('aria-expanded')]);
    expect(toggles()).toEqual([['▾ {6}', 'true'], ['▾list: [2]', 'true'], ['▾deep: {1}', 'true'], ['▸a: {1}', 'false']]);
    await wrapper.findAll('.toggle')[3]?.trigger('click');
    expect(wrapper.text()).toContain('b: 1');
    await wrapper.findAll('.toggle')[0]?.trigger('click');
    expect(wrapper.findAll('.toggle')).toHaveLength(1);
    expect(wrapper.find('.toggle').text()).toBe('▸ {6}');
  });

  it('draws a lone value without a name, and a list at the top', () => {
    expect(mount(JsonView, { props: { text: '"hi"' } }).find('.leaf').text()).toBe('"hi"');
    expect(mount(JsonView, { props: { text: '[]' } }).find('.toggle').text()).toBe('▾ [0]');
  });
});

describe('the Files tab, pure parts\' other cases', () => {
  it('gives a plain file no other tabs, and one outside git no Changes', () => {
    expect(tabsFor({ kind: 'svg', repo: true, git: 'new' })).toEqual(['preview', 'source', 'compare', 'history']);
    expect(tabsFor({ kind: 'json', repo: false, git: 'modified' })).toEqual(['preview', 'source']);
  });

  it('reads CSV with CRLF endings, a quote inside a cell, a last row without a newline, and stops at the most rows', () => {
    expect(parseCsv('a,b\r\nx"y,2\r\n3,').rows).toEqual([['a', 'b'], ['x"y', '2'], ['3', '']]);
    expect(parseCsv('"two\nlines",b\n').rows).toEqual([['two\nlines', 'b']]);
    expect(parseCsv('a,b\n1,2\n3,4\n', 2)).toEqual({ rows: [['a', 'b'], ['1', '2']], truncated: true });
    expect(parseCsv('a\n1\n', 2)).toEqual({ rows: [['a'], ['1']], truncated: false });
    expect(parseCsv('a\tb,c\n').rows).toEqual([['a\tb', 'c']]);
    expect(parseCsv('')).toEqual({ rows: [], truncated: false });
  });

  it('scores quick open\'s matches: the name\'s start, then inside the name, then the path, then letters in order', () => {
    const paths = ['app/src/cart.ts', 'app/src/main.ts'];
    expect(fuzzyScore('app/src/cart.ts', '')).toBe(0);
    expect(fuzzyScore('app/src/cart.ts', 'cart')).toBe(1000 - 'cart.ts'.length);
    expect(fuzzyScore('app/src/cart.ts', 'art')).toBe(800 - 'cart.ts'.length);
    expect(fuzzyScore('app/src/cart.ts', 'src/c')).toBe(600 - 'app/src/cart.ts'.length);
    expect(fuzzyScore('app/src/cart.ts', 'zz')).toBe(-1);
    expect(fuzzyScore('app/src/cart.ts', 'a s c')).toBeGreaterThan(0);
    expect(fuzzyScore('app/src/cart.ts', 'asc')).toBeLessThan(fuzzyScore('app/src/cart.ts', 'art'));
    expect(quickMatches(paths, '  ')).toEqual(paths);
    expect(quickMatches(paths, '', 1)).toEqual(['app/src/cart.ts']);
    expect(quickMatches(['b/x.ts', 'a/x.ts'], 'x.ts')).toEqual(['a/x.ts', 'b/x.ts']);
  });

  it('dumps bytes over several rows, reads base64 with line breaks, and sizes up to terabytes', () => {
    const rows = hexRows(new Uint8Array(20).fill(0x7e));
    expect(rows.map((r) => [r.offset, r.text])).toEqual([['00000000', '~'.repeat(16)], ['00000010', '~~~~']]);
    expect([...fromBase64('QU\nJD')]).toEqual([65, 66, 67]);
    expect([formatSize(1023), formatSize(1024), formatSize(3 * 1024 ** 3), formatSize(5 * 1024 ** 4), formatSize(2048 * 1024 ** 4)]).toEqual(['1023 B', '1.0 KB', '3.0 GB', '5.0 TB', '2048 TB']);
  });

  it('splits paths, orders a clicked range, and says where a comment is', () => {
    expect([splitPath('app'), splitPath('app/src/main.ts')]).toEqual([{ parent: '', name: 'app' }, { parent: 'app/src', name: 'main.ts' }]);
    expect([rangeOf(7, 3), rangeOf(2, 2)]).toEqual([{ line: 3, endLine: 7 }, { line: 2, endLine: 2 }]);
    expect([placeOf({ line: 3 }), placeOf({ line: 3, endLine: 3 }), placeOf({ line: 2, endLine: 5, selected: true })]).toEqual(['Line 3', 'Line 3', 'Selected text on lines 2–5']);
  });

  it('writes a comment for a chat with what it was on, the file now, and its replies, the agent\'s marked', () => {
    const [lines, area] = startingComments();
    if (lines === undefined || area === undefined) { throw new Error('fixtures'); }
    const withPerson = { ...lines, replies: [...lines.replies, { id: 'r_2', author: { id: 'act_bob', name: 'Bob' }, from: 'person' as const, body: 'Agreed.', at: 0 }] };
    expect(chatText(withPerson, { start: 5, text: 'export async function start() {' }).split('\n')).toEqual([
      'Comment on app/src/main.ts (lines 6–7) by Ada:', '', withPerson.body, '', 'On:', '```', ...lines.quote?.split('\n') ?? [], '```',
      '', 'The file now, from line 5:', '```', 'export async function start() {', '```',
      '', `Ada (agent): ${lines.replies[0]?.body ?? ''}`, '', 'Bob: Agreed.',
    ]);
    expect(chatText(area)).toBe(`Comment on app/assets/logo.png (marked area) by Bob:\n\n${area.body}`);
  });
});
