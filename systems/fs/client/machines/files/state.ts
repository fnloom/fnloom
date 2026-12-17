/**
 * The Files tab's state, shared by its parts through `provide`: the api to its machine, the app's components and
 * person, what is open (the folder, the file, the file's tab and the tab's view: every one a URL query key, so a
 * refresh or a shared link comes back to the same place), the folders loaded for the tree, the opened file's
 * comments, and keeping it all fresh as files change on the machine.
 */
import type { PageHost, SharedComponents } from '@fnloom/sdk';
import { computed, inject, shallowRef, type ComputedRef, type InjectionKey, type ShallowRef } from 'vue';
import type { Comment, FileView, FolderView } from '../../../shared/files-page.ts';
import type { FilesApi } from './api.ts';
import type { FileTab } from './logic.ts';

/** Something loaded: its value once there, whether it is loading, and why it failed ('' when it didn't). */
export class Load<T> {
  readonly value: ShallowRef<T | undefined> = shallowRef(undefined);
  readonly loading = shallowRef(false);
  readonly problem = shallowRef('');
  #turn = 0;

  /** Load again; an answer that comes after a later load started is dropped. */
  async load(fetch: () => Promise<T>, keep = false): Promise<T | undefined> {
    const turn = ++this.#turn;
    this.loading.value = true;
    if (!keep) { this.value.value = undefined; }
    try {
      const got = await fetch();
      if (turn === this.#turn) { this.value.value = got; this.problem.value = ''; }
      return got;
    } catch (error) {
      if (turn === this.#turn) { this.problem.value = error instanceof Error ? error.message : String(error); }
      return undefined;
    } finally {
      if (turn === this.#turn) { this.loading.value = false; }
    }
  }

  reset(): void {
    this.#turn++;
    this.value.value = undefined;
    this.loading.value = false;
    this.problem.value = '';
  }
}

/** The Files tab's views: browsing, the work tree's changes, the repository's history, search. */
export type FilesView = 'browse' | 'changes' | 'history' | 'search';
export const FILES_VIEWS: readonly FilesView[] = ['browse', 'changes', 'history', 'search'];

/** The URL query keys the tab keeps its place in (prefixed, so they never clash with the page's own). */
export const QUERY = { dir: 'dir', open: 'open', pane: 'pane', view: 'fview', commit: 'rev', search: 'fq', find: 'find', line: 'line' } as const;

/** Lines of the open file to show first and mark (`line=12` or `line=12-18`). */
export interface LineRange { readonly start: number; readonly end: number }

/** The lines a `line` query value names, or undefined when it names none. */
export function linesOf(value: string | undefined): LineRange | undefined {
  const match = /^(\d+)(?:-(\d+))?$/.exec(value ?? '');
  if (match === null) { return undefined; }
  const start = Number(match[1]);
  const end = match[2] === undefined ? start : Number(match[2]);
  return start < 1 ? undefined : { start: Math.min(start, end), end: Math.max(start, end) };
}

/** What the tab's parts share. */
export interface FilesContext {
  readonly api: FilesApi;
  readonly host: PageHost;
  readonly ui: SharedComponents;
  readonly state: FilesState;
}

export const FILES_CONTEXT: InjectionKey<FilesContext> = Symbol('fs.machine-files');

/** The shared state, for the tab's parts. */
export function useFiles(): FilesContext {
  const found = inject(FILES_CONTEXT);
  if (found === undefined) { throw new Error('A Files tab part was drawn outside the Files tab.'); }
  return found;
}

/** The tab's state over its api and the URL query. */
export class FilesState {
  readonly #api: FilesApi;
  readonly #host: PageHost;
  readonly folder = new Load<FolderView>();
  readonly file = new Load<FileView>();
  /** The opened file's comments (open and resolved). */
  readonly comments = new Load<readonly Comment[]>();
  /** Folders the tree has loaded, by path. */
  readonly #tree = new Map<string, Load<FolderView>>();
  /** The versions last seen of the open folder and file, to tell when they change. */
  #seen = new Map<string, string | null>();
  readonly dir: ComputedRef<string>;
  readonly open: ComputedRef<string>;
  readonly pane: ComputedRef<FileTab | ''>;
  readonly view: ComputedRef<FilesView>;
  /** The lines asked for with the open file (`line`), shown first and marked. */
  readonly lines: ComputedRef<LineRange | undefined>;
  /** Looking up a path asked for with `find` ("Open in files" from a chat card), and why that failed. */
  readonly finding = shallowRef(false);
  readonly findProblem = shallowRef('');

  constructor(api: FilesApi, host: PageHost) {
    this.#api = api;
    this.#host = host;
    this.dir = computed(() => host.query.get(QUERY.dir) ?? '');
    this.open = computed(() => host.query.get(QUERY.open) ?? '');
    this.pane = computed(() => {
      const pane = host.query.get(QUERY.pane);
      return pane === 'preview' || pane === 'source' || pane === 'changes' || pane === 'compare' || pane === 'history' ? pane : '';
    });
    this.view = computed(() => {
      const view = host.query.get(QUERY.view);
      return view === 'changes' || view === 'history' || view === 'search' ? view : 'browse';
    });
    this.lines = computed(() => (this.open.value === '' ? undefined : linesOf(host.query.get(QUERY.line))));
  }

  /**
   * Go to the path asked for with `find` (named as fs's fns name it: `src/a.ts`, or absolute inside a root), in place
   * of the `find` in the URL, keeping `line`. The machine says where it is on the page, under the same rules as every
   * read: a path outside the roots, missing or sensitive is refused, and the refusal is shown.
   */
  async find(): Promise<void> {
    const asked = this.#host.query.get(QUERY.find) ?? '';
    if (asked === '') { return; }
    this.finding.value = true;
    this.findProblem.value = '';
    try {
      const place = await this.#api.locate(asked);
      const parent = place.path.includes('/') ? place.path.slice(0, place.path.lastIndexOf('/')) : place.path;
      this.#host.query.set(place.type === 'folder'
        ? { [QUERY.find]: undefined, [QUERY.dir]: place.path, [QUERY.open]: undefined, [QUERY.line]: undefined, [QUERY.pane]: undefined, [QUERY.view]: undefined }
        : { [QUERY.find]: undefined, [QUERY.dir]: parent, [QUERY.open]: place.path, [QUERY.pane]: undefined, [QUERY.view]: undefined });
    } catch (error) {
      this.findProblem.value = `Couldn't open ${asked}: ${error instanceof Error ? error.message : String(error)}`;
      this.#host.query.set({ [QUERY.find]: undefined, [QUERY.line]: undefined });
    } finally {
      this.finding.value = false;
    }
  }

  /** Go to a folder (closing any file), as a new history entry. */
  goFolder(path: string): void {
    this.#host.query.set({ [QUERY.dir]: path, [QUERY.open]: undefined, [QUERY.pane]: undefined, [QUERY.view]: undefined, [QUERY.line]: undefined }, { push: true });
  }

  /** Open a file (its folder shown beside it), on a tab when given. */
  openFile(path: string, pane?: FileTab): void {
    const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : path;
    this.#host.query.set({ [QUERY.dir]: parent, [QUERY.open]: path, [QUERY.pane]: pane, [QUERY.view]: undefined, [QUERY.line]: undefined }, { push: true });
  }

  closeFile(): void {
    this.#host.query.set({ [QUERY.open]: undefined, [QUERY.pane]: undefined, [QUERY.line]: undefined }, { push: true });
  }

  setPane(pane: FileTab): void {
    this.#host.query.set({ [QUERY.pane]: pane === 'preview' ? undefined : pane });
  }

  setView(view: FilesView): void {
    this.#host.query.set({ [QUERY.view]: view === 'browse' ? undefined : view, [QUERY.commit]: undefined }, { push: true });
  }

  /** Load the open folder. */
  loadFolder(keep = false): Promise<FolderView | undefined> {
    const path = this.dir.value;
    return this.folder.load(() => this.#api.folder(path), keep);
  }

  /** Load the open file and its comments. */
  async loadFile(keep = false): Promise<void> {
    const path = this.open.value;
    if (path === '') { this.file.reset(); this.comments.reset(); return; }
    await Promise.all([
      this.file.load(() => this.#api.file(path), keep),
      this.loadComments(keep),
    ]);
  }

  /** Load the open file's comments again (after one is written, answered or resolved). */
  async loadComments(keep = true): Promise<void> {
    const path = this.open.value;
    if (path === '') { this.comments.reset(); return; }
    await this.comments.load(async () => (await this.#api.comments(path, 'all')).comments.filter((c) => c.path === path), keep);
  }

  /** Put a comment the api gave back in place of the one shown (or add it). */
  updateComment(comment: Comment): void {
    const list = this.comments.value.value ?? [];
    const at = list.findIndex((c) => c.id === comment.id);
    this.comments.value.value = at < 0 ? [comment, ...list] : list.map((c) => (c.id === comment.id ? comment : c));
  }

  removeComment(id: string): void {
    this.comments.value.value = (this.comments.value.value ?? []).filter((c) => c.id !== id);
  }

  /** A folder of the tree, loaded the first time it is asked for. */
  treeFolder(path: string): Load<FolderView> {
    const known = this.#tree.get(path);
    if (known !== undefined) { return known; }
    const made = new Load<FolderView>();
    this.#tree.set(path, made);
    void made.load(() => this.#api.folder(path));
    return made;
  }

  /**
   * Look for changes on the machine: the open folder's and file's versions, and when one moved on, load it again
   * (keeping what is shown until the new one is in). The first look only notes them.
   */
  async refreshIfChanged(): Promise<void> {
    const paths = [this.dir.value, ...(this.open.value === '' ? [] : [this.open.value])];
    const now = await this.#api.versions(paths).catch(() => undefined);
    if (now === undefined) { return; }
    const changed = now.versions.filter((v) => this.#seen.has(v.path) && this.#seen.get(v.path) !== v.version).map((v) => v.path);
    this.#seen = new Map(now.versions.map((v) => [v.path, v.version]));
    if (changed.includes(this.dir.value)) { void this.loadFolder(true); void this.#tree.get(this.dir.value)?.load(() => this.#api.folder(this.dir.value), true); }
    if (this.open.value !== '' && changed.includes(this.open.value)) { void this.file.load(() => this.#api.file(this.open.value), true); }
  }

  /** Load everything shown again (the Refresh button). */
  async refresh(): Promise<void> {
    for (const [path, load] of this.#tree) { void load.load(() => this.#api.folder(path), true); }
    await Promise.all([this.loadFolder(true), this.loadFile(true)]);
  }
}
