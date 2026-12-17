/**
 * Folders under the roots as a context source (contract `sources.fs`): the hub syncs the folders a person picked into
 * a context group, and fs lists and reads them.
 *
 * - **Choices** (the add-source wizard's folder picker): the roots at the top, then a folder's folders, a level at a
 *   time. A value is a root's name and the path inside it (`notes/2026`), so the hub can tell which root it is under.
 * - **Listing**: every file and folder under the chosen folders, a page at a time (at most 1000 entries a page), paths
 *   from the root's name (`notes/2026/plan.md`) so several folders never clash. Folders fs ignores (`FS_IGNORE`:
 *   `node_modules`, `.git`…) are never walked and links are never followed. Files a sensitivity rule keeps from reads
 *   (env files, keys, gitignored files) are never listed. A walk that is still going is kept between pages, so a large
 *   tree is walked once per sync; a page whose walk was dropped (fs restarted) walks again and skips what was sent.
 *   Each listing is whole (the hub marks what it no longer lists as gone, and reads only files whose size or time changed).
 * - **Reads**: one file, only under the chosen folders, refused when a sensitivity rule covers its name or what its first
 *   bytes hold, or when it is larger than the hub asked for.
 * - **Watch** (`live`): fs's watcher on each chosen folder; a burst of changes is one `changed`.
 */
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { locationValues, normalSourcePath, underDir, type ListedFile, type SourceChoice, type SourceChoicesRequest, type SourceListAnswer, type SourceListRequest, type SourceReadRequest, type SourceWatchRequest } from '@fnloom/core';
import type { SourceCtx, SourceFile, SourceImpl, SourceWatchCtx } from '@fnloom/sdk';
import type { FileService } from './files.ts';
import type { FsConfig, Located, PathGuard, WatchFolder } from './index.ts';
import { inside, normalize } from './paths.ts';
import { FsProblem } from './problem.ts';
import type { Sensitivity } from './sensitive.ts';
import { walk, type WalkEntry } from './walk.ts';

/** How the source is served. */
export interface SourceLimits {
  /** Entries one listing page holds at most. */
  readonly page: number;
  /** Folder names never walked (`FS_IGNORE`). */
  readonly ignore: readonly string[];
  /** How long changes are gathered before the hub is told. */
  readonly debounce: number;
  /** How long a walk between pages is kept while nobody asks for its next page. */
  readonly keep: number;
}

/** What the source is built from. */
export interface SourceDeps {
  readonly guard: (config: FsConfig) => PathGuard;
  readonly sensitivity: (config: FsConfig) => Pick<Sensitivity, 'hidden'>;
  readonly files: Pick<FileService, 'entry' | 'raw'>;
  readonly watch: WatchFolder;
  readonly limits: SourceLimits;
  readonly now: () => number;
}

/** One chosen folder: its value (`notes/2026`) and where it is. */
interface Chosen {
  readonly value: string;
  readonly at: Located;
}

/** A walk kept between pages. */
interface Walking {
  readonly entries: AsyncGenerator<{ readonly value: string; readonly entry: WalkEntry }>;
  /** How many entries it has given. */
  given: number;
  used: number;
}

/** The field the folders are chosen in. */
const FOLDERS = 'folders';

/** Folders under the roots as a context source. */
export class FsSources {
  readonly #deps: SourceDeps;
  readonly #walks = new Map<string, Walking>();
  readonly #watches = new Map<string, () => void>();

  constructor(deps: SourceDeps) {
    this.#deps = deps;
  }

  /** The contract's `sources.fs`. */
  impl(): SourceImpl<FsConfig> {
    return {
      list: (request, ctx) => this.list(request, ctx),
      read: (request, ctx) => this.read(request, ctx),
      choices: (request, ctx) => this.choices(request, ctx),
      watch: (request, ctx) => this.watch(request, ctx),
    };
  }

  /** Where a value (`notes/2026`) is: under the root it names, never outside it. */
  #place(guard: PathGuard, value: string): Located {
    const clean = normalSourcePath(value);
    const [head, ...rest] = (clean ?? '').split('/');
    const root = head === undefined ? undefined : guard.root(head);
    if (clean === undefined || root === undefined) { throw new FsProblem('outside', `"${value}" isn't under one of this machine's roots; choose a folder again.`); }
    const path = normalize(join(root.folder, ...rest));
    const relative = inside(root.folder, path);
    if (relative === undefined) { throw new FsProblem('outside', `"${value}" is outside ${root.name}.`); }
    // refuses a folder that leads out of the roots through a link
    guard.resolve(path, { write: false });
    return { path, root, relative };
  }

  /** The folders a source chose, each where it is. */
  #chosen(config: FsConfig, location: Readonly<Record<string, string>>): Chosen[] {
    const guard = this.#deps.guard(config);
    const values = locationValues(location[FOLDERS]);
    if (values.length === 0) { throw new FsProblem('outside', 'The source has no folders chosen; choose some.'); }
    return values.map((value) => ({ value: normalSourcePath(value) ?? value, at: this.#place(guard, value) }));
  }

  async choices(request: SourceChoicesRequest, ctx: SourceCtx<FsConfig>): Promise<SourceChoice[]> {
    if (request.field !== FOLDERS) { return []; }
    const guard = this.#deps.guard(ctx.config);
    if (request.parent === undefined) {
      return guard.roots.map((root) => ({ value: root.name, label: root.name, hint: `${root.folder}${root.writable ? '' : ' (read-only)'}`, more: true }));
    }
    const at = this.#place(guard, request.parent);
    const folders: WalkEntry[] = [];
    for await (const entry of walk(at.path, { ignore: this.#deps.limits.ignore, depth: 1, signal: ctx.signal })) {
      if (entry.type === 'folder') { folders.push(entry); }
      if (folders.length >= 1000) { break; }
    }
    const hidden = await this.#hidden(guard, ctx.config, folders, false);
    return folders.filter((entry) => !hidden.has(entry.path)).map((entry) => ({ value: `${normalSourcePath(request.parent ?? '') ?? ''}/${entry.name}`, label: entry.name, more: true }));
  }

  async list(request: SourceListRequest, ctx: SourceCtx<FsConfig>): Promise<SourceListAnswer> {
    this.#prune();
    const chosen = this.#chosen(ctx.config, request.source.location);
    const guard = this.#deps.guard(ctx.config);
    // `<walk>:<entries given>`: the walk kept for it, or a new one that skips what was given
    const [token, givenText] = (request.page ?? '').split(':');
    const key = token === undefined || token === '' ? randomUUID() : token;
    let walking = this.#walks.get(`${request.source.id}:${key}`);
    const given = Number.parseInt(givenText ?? '0', 10) || 0;
    if (walking?.given !== given) {
      // the walk outlives this call (its next pages come in later calls), so it isn't stopped with this call's signal
      walking = { entries: this.#walk(chosen), given: 0, used: this.#deps.now() };
      for (; walking.given < given; walking.given += 1) { if ((await walking.entries.next()).done === true) { break; } }
    }
    this.#walks.set(`${request.source.id}:${key}`, walking);
    walking.used = this.#deps.now();
    const batch: Array<{ readonly value: string; readonly entry: WalkEntry }> = [];
    let done = false;
    while (batch.length < this.#deps.limits.page) {
      const next = await walking.entries.next();
      if (next.done === true) { done = true; break; }
      walking.given += 1;
      batch.push(next.value);
    }
    const hidden = await this.#hidden(guard, ctx.config, batch.map((one) => one.entry), true);
    const files: ListedFile[] = [];
    for (const { value, entry } of batch) {
      if (hidden.has(entry.path)) { continue; }
      const path = `${value}/${entry.relative}`;
      if (entry.type === 'folder') { files.push({ path, dir: true, size: 0 }); continue; }
      const found = await this.#deps.files.entry(entry.path);
      if (found === undefined) { continue; }
      files.push({ path, size: found.size, modified: found.modifiedAt.getTime() });
    }
    if (done) {
      this.#walks.delete(`${request.source.id}:${key}`);
      // the listing is whole: the hub reads the files whose size or time changed, and marks the rest it knew as gone
      return { files, cursor: String(this.#deps.now()) };
    }
    return { files, next: `${key}:${String(walking.given)}` };
  }

  /** Every file and folder under the chosen folders, each once (a folder inside another chosen one isn't listed twice). */
  async *#walk(chosen: readonly Chosen[]): AsyncGenerator<{ readonly value: string; readonly entry: WalkEntry }> {
    const seen = new Set<string>();
    for (const one of chosen) {
      // a chosen folder under another chosen folder is walked with it
      if (chosen.some((other) => other !== one && other.at.path !== one.at.path && inside(other.at.path, one.at.path) !== undefined)) { continue; }
      for await (const entry of walk(one.at.path, { ignore: this.#deps.limits.ignore })) {
        // links are never followed, nor listed
        if (entry.type === 'link' || seen.has(entry.path)) { continue; }
        seen.add(entry.path);
        yield { value: one.value, entry };
      }
    }
  }

  async read(request: SourceReadRequest, ctx: SourceCtx<FsConfig>): Promise<SourceFile> {
    const chosen = this.#chosen(ctx.config, request.source.location);
    const path = normalSourcePath(request.file.path);
    // only a file under one of the source's own folders
    if (path === undefined || !chosen.some((one) => underDir(path, one.value))) { throw new FsProblem('outside', `${request.file.path} isn't in this source's folders.`); }
    const guard = this.#deps.guard(ctx.config);
    const at = this.#place(guard, path);
    if ((await this.#deps.sensitivity(ctx.config).hidden([guard.locate(at.path) ?? at], { content: true }, ctx.signal)).has(at.path)) {
      throw new FsProblem('denied', `${path} is sensitive (a secret, a key or a gitignored file), so fs doesn't hand it over as context.`);
    }
    const entry = await this.#deps.files.entry(at.path);
    if (entry?.type !== 'file') { throw new FsProblem('not-a-file', `${path} isn't a file any more.`); }
    if (entry.size > request.maxBytes) { throw new FsProblem('too-large', `${path} is larger than the source takes.`); }
    return { bytes: await this.#deps.files.raw(at.path) };
  }

  /** Watch the source's folders; a burst of changes (after the debounce) is one `changed`. */
  watch(request: SourceWatchRequest, ctx: SourceWatchCtx<FsConfig>): () => void {
    const id = request.source.id;
    this.#watches.get(id)?.();
    const chosen = this.#chosen(ctx.config, request.source.location);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ignore = this.#deps.limits.ignore;
    const stops = chosen.map((one) => this.#deps.watch(one.at.path, (_event, file) => {
      if (file.replaceAll('\\', '/').split('/').some((part) => ignore.includes(part))) { return; }
      timer ??= setTimeout(() => { timer = undefined; ctx.changed(); }, this.#deps.limits.debounce);
    }));
    const stop = (): void => {
      if (timer !== undefined) { clearTimeout(timer); }
      for (const one of stops) { one(); }
      if (this.#watches.get(id) === stop) { this.#watches.delete(id); }
    };
    this.#watches.set(id, stop);
    return stop;
  }

  /** Which of these entries a read must leave out (names and gitignore; `content` also scans files' first bytes). */
  async #hidden(guard: PathGuard, config: FsConfig, entries: readonly WalkEntry[], content: boolean): Promise<ReadonlySet<string>> {
    const places = entries.flatMap((entry) => { const at = guard.locate(entry.path); return at === undefined ? [] : [at]; });
    return places.length === 0 ? new Set() : this.#deps.sensitivity(config).hidden(places, { content });
  }

  /** Drop walks nobody asked for in a while. */
  #prune(): void {
    const now = this.#deps.now();
    for (const [key, walking] of this.#walks) {
      if (now - walking.used > this.#deps.limits.keep) { void walking.entries.return(undefined); this.#walks.delete(key); }
    }
  }
}
