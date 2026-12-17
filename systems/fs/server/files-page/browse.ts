/**
 * The Files tab's reads (hitl's `src/workspace.ts` file routes, as fs fns): folders with git marks, comment counts and
 * a README, one file with what it is and its text, every file for quick open, search, a folder as a zip, versions for
 * live reload, and git's status, diffs, histories, commits and earlier bytes.
 *
 * Every path is a root's name and the path under it (`app/src/main.ts`), resolved by fs's guard, so nothing outside
 * the roots is reached. What fs's sensitivity rules don't let be read freely (gitignored files, env files, keys,
 * credentials, files holding tokens) is never listed, opened, searched, zipped or diffed here: the page has no way to
 * ask the person, so it leaves such files out and says how many.
 */
import { stat } from 'node:fs/promises';
import JSZip from 'jszip';
import {
  BLOB_BYTES_MAX, FILE_TEXT_MAX, HEX_BYTES, ZIP_BYTES_MAX,
  type Blob, type CommitView, type FileDiff, type FileLog, type FilePlace, type FileView, type FolderEntry, type FolderView, type GitMark, type GitStatusView,
  type PathList, type RepoHistory, type SearchHits, type Versions, type ZipFile,
} from '../../shared/files-page.ts';
import type { FileService } from '../files.ts';
import type { Located, PathGuard, ResolvedRoot } from '../index.ts';
import { fileUri } from '../paths.ts';
import { FsProblem } from '../problem.ts';
import { grepFiles, type SearchLimits } from '../search.ts';
import type { Sensitivity } from '../sensitive.ts';
import { walk } from '../walk.ts';
import { isUnder, pagePathOf, type CommentStore } from './comments.ts';
import type { GitView, RawChange, RepoAt } from './git-view.ts';
import { detectMime } from '@fnloom/core';
import { kindOf, TEXT_KINDS } from './kinds.ts';

/** How far the Files tab's reads go. */
export interface FilesPageLimits extends SearchLimits {
  /** Entries a folder shows. */
  readonly folderMax: number;
  /** Files quick open lists. */
  readonly pathsMax: number;
  /** Largest diff sent, in characters. */
  readonly diffMax: number;
  /** Bytes read into a zip before it is refused as too big. */
  readonly zipReadMax: number;
}

/** What the reads are given for one call: the guard and rules of the config it runs with, and its signal. */
export interface PageCall {
  readonly guard: PathGuard;
  readonly rules: Sensitivity;
  readonly signal: AbortSignal;
}

/** A README a folder shows below its entries. */
const README = /^readme(?:\.(?:md|markdown|txt))?$/i;
/** Largest README shown, in bytes. */
const README_MAX = 200_000;

/** A file's version: changes whenever its content (or a folder's entries) does. */
export function versionOf(modifiedMs: number, size: number): string {
  return `${Math.round(modifiedMs)}-${size}`;
}

/** The marks of the changed files at or under each path, a folder's the strongest of its files'. */
export function marksOf(changes: readonly RawChange[], paths: readonly string[], folders: ReadonlySet<string>): Map<string, GitMark> {
  const out = new Map<string, GitMark>();
  for (const path of paths) {
    const exact = changes.find((change) => change.path === path);
    if (exact !== undefined) { out.set(path, exact.state); continue; }
    if (folders.has(path) && changes.some((change) => change.path.startsWith(`${path}/`))) { out.set(path, 'modified'); }
  }
  return out;
}

/** A search's words as a regular expression: escaped unless `regex`, wrapped in word edges for `word`. */
export function searchPattern(query: string, options: { regex: boolean; caseSensitive: boolean; word: boolean }): RegExp {
  const source = options.regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  try {
    return new RegExp(options.word ? `\\b(?:${source})\\b` : source, options.caseSensitive ? '' : 'i');
  } catch (error) {
    throw new FsProblem('bad-pattern', `${query} isn't a valid regular expression: ${error instanceof Error ? error.message : 'unknown problem'}.`);
  }
}

/** The Files tab's reads. */
export class FilesPage {
  readonly #files: FileService;
  readonly #git: GitView;
  readonly #comments: CommentStore | undefined;
  readonly #limits: FilesPageLimits;

  constructor(deps: { files: FileService; git: GitView; comments: CommentStore | undefined; limits: FilesPageLimits }) {
    this.#files = deps.files;
    this.#git = deps.git;
    this.#comments = deps.comments;
    this.#limits = deps.limits;
  }

  /**
   * Where a page path is: its first part must be a root's name (the guard would read a path that doesn't start with
   * one as under the first root, which the page never means).
   */
  locate(call: PageCall, path: string): Located {
    const clean = path.replace(/^\/+|\/+$/g, '');
    const name = clean.split('/')[0] ?? '';
    const root = call.guard.root(name);
    if (root === undefined) { throw new FsProblem('not-found', `There is no root named "${name}" on this machine.`); }
    const at = call.guard.resolve(clean, { write: false });
    if (at.root.name !== root.name) { throw new FsProblem('outside', `${path} isn't inside the root ${root.name}.`); }
    return at;
  }

  /** The page path of an absolute path inside a root. */
  pagePath(call: PageCall, absolute: string): string | undefined {
    const at = call.guard.locate(absolute);
    return at === undefined ? undefined : pagePathOf(at.root.name, at.relative);
  }

  /** Refuse a path the rules hide (`content`: also by what the file's first bytes hold). */
  async #visible(call: PageCall, at: Located, content: boolean): Promise<void> {
    if (at.relative === '') { return; }
    const hidden = await call.rules.hidden([at], { content }, call.signal);
    if (hidden.has(at.path)) { throw new FsProblem('denied', `${pagePathOf(at.root.name, at.relative)} is sensitive (a secret, a key, an env file or something git ignores), so the Files tab doesn't show it.`); }
  }

  /** Check that the page can show a path (it exists and isn't sensitive), for a comment on it. */
  async check(call: PageCall, path: string): Promise<Located> {
    const at = this.locate(call, path);
    const self = await this.#files.target(at.path);
    if (self === undefined) { throw new FsProblem('not-found', `${path} doesn't exist.`); }
    await this.#visible(call, at, self.type === 'file');
    return at;
  }

  /**
   * Where a path named the way fs's other fns name it (relative to the first root, starting with a root's name, or
   * absolute inside one) is on the page, for "Open in files": resolved by the same guard as fs/read, and refused when
   * it is missing or the rules hide it, so it tells no more than opening it would.
   */
  async place(call: PageCall, path: string): Promise<FilePlace> {
    const at = call.guard.resolve(path, { write: false });
    const self = await this.#files.target(at.path);
    if (self === undefined) { throw new FsProblem('not-found', `${path} doesn't exist.`); }
    const type = self.type === 'folder' ? 'folder' : 'file';
    await this.#visible(call, at, type === 'file');
    return { path: pagePathOf(at.root.name, at.relative), type };
  }

  /** The short hash of the commit a root's repository is at, if it is in one with commits. */
  async headOf(call: PageCall, root: string): Promise<string | undefined> {
    const repo = await this.#repo(this.locate(call, root).root, call.signal);
    return repo === undefined ? undefined : this.#git.head(repo, call.signal);
  }

  /** Which of these located paths the rules hide. */
  async #hiddenOf(call: PageCall, places: readonly Located[], content: boolean): Promise<ReadonlySet<string>> {
    return places.length === 0 ? new Set() : call.rules.hidden(places, { content }, call.signal);
  }

  async #repo(root: ResolvedRoot, signal: AbortSignal): Promise<RepoAt | undefined> {
    return this.#git.repo(root, signal);
  }

  async #mustRepo(root: ResolvedRoot, signal: AbortSignal): Promise<RepoAt> {
    const repo = await this.#repo(root, signal);
    if (repo === undefined) { throw new FsProblem('not-found', `The root ${root.name} isn't in a git repository.`); }
    return repo;
  }

  /** The machine's roots as folders, each with its open comments. */
  async #roots(call: PageCall): Promise<FolderView> {
    const entries: FolderEntry[] = [];
    for (const root of call.guard.roots) {
      const info = await stat(root.folder).catch(() => undefined);
      const open = this.#comments === undefined ? new Map<string, number>() : await this.#comments.openUnder(root.name, '');
      entries.push({
        name: root.name, path: root.name, uri: fileUri(root.folder), type: 'folder', size: 0, modifiedAt: info?.mtimeMs ?? 0,
        comments: [...open.values()].reduce((a, b) => a + b, 0),
      });
    }
    return { path: '', root: '', entries, hidden: 0, truncated: false, repo: false };
  }

  /** A folder: its entries (folders first), their git marks and open comments, and its README. */
  async folder(call: PageCall, path: string): Promise<FolderView> {
    if (path.replace(/^\/+|\/+$/g, '') === '') { return this.#roots(call); }
    const at = this.locate(call, path);
    await this.#visible(call, at, false);
    const self = await this.#files.target(at.path);
    if (self?.type !== 'folder') { throw new FsProblem('not-a-folder', `${path} isn't a folder.`); }
    const listed = await this.#files.list(at, 1);
    const truncated = listed.length > this.#limits.folderMax;
    const located = listed.slice(0, this.#limits.folderMax).flatMap((entry) => { const where = call.guard.locate(entry.path); return where === undefined ? [] : [{ entry, where }]; });
    const hidden = await this.#hiddenOf(call, located.map((l) => l.where), false);
    const kept = located.filter((l) => !hidden.has(l.where.path));
    const repo = await this.#repo(at.root, call.signal);
    const changes = repo === undefined ? [] : (await this.#git.status(repo, call.signal, at.relative).catch(() => undefined))?.changes ?? [];
    const folders = new Set(kept.filter((l) => l.entry.type === 'folder').map((l) => l.where.relative));
    const marks = marksOf(changes, kept.map((l) => l.where.relative), folders);
    const open = this.#comments === undefined ? new Map<string, number>() : await this.#comments.openUnder(at.root.name, at.relative);
    const commentsOn = (rel: string) => [...open].filter(([p]) => isUnder(p, rel)).reduce((sum, [, n]) => sum + n, 0);
    const entries = kept.map(({ entry, where }): FolderEntry => {
      const mark = marks.get(where.relative);
      return {
        name: where.relative.split('/').at(-1) ?? where.relative, path: pagePathOf(at.root.name, where.relative), uri: fileUri(entry.path),
        type: entry.type, size: entry.size, modifiedAt: entry.modifiedAt.getTime(), comments: commentsOn(where.relative),
        ...(mark === undefined ? {} : { git: mark }),
      };
    });
    const readmeAt = kept.find((l) => l.entry.type === 'file' && README.test(l.where.relative.split('/').at(-1) ?? '') && l.entry.size <= README_MAX);
    let readme: FolderView['readme'];
    if (readmeAt !== undefined) {
      const secret = await this.#hiddenOf(call, [readmeAt.where], true);
      if (!secret.has(readmeAt.where.path)) {
        const text = await this.#files.text(readmeAt.where).catch(() => undefined);
        if (text !== undefined) { readme = { path: pagePathOf(at.root.name, readmeAt.where.relative), text }; }
      }
    }
    return {
      path: pagePathOf(at.root.name, at.relative), root: at.root.name, entries, hidden: located.length - kept.length, truncated,
      repo: repo !== undefined, ...(readme === undefined ? {} : { readme }),
    };
  }

  /** One file: what it is, its text (cut at `FILE_TEXT_MAX`) or its first bytes, and its git mark. */
  async file(call: PageCall, path: string): Promise<FileView> {
    const at = this.locate(call, path);
    const self = await this.#files.target(at.path);
    if (self === undefined) { throw new FsProblem('not-found', `${path} doesn't exist.`); }
    if (self.type !== 'file') { throw new FsProblem('not-a-file', `${path} is a folder.`); }
    await this.#visible(call, at, true);
    const name = at.relative.split('/').at(-1) ?? at.relative;
    const head = await this.#files.head(at.path, Math.min(self.size, Math.max(FILE_TEXT_MAX, HEX_BYTES)));
    const what = kindOf(name, head.subarray(0, 8_192));
    const isText = TEXT_KINDS.has(what.kind);
    const text = isText ? new TextDecoder().decode(head.subarray(0, FILE_TEXT_MAX)) : undefined;
    const repo = await this.#repo(at.root, call.signal);
    const mark = repo === undefined ? undefined : (await this.#git.status(repo, call.signal, at.relative).catch(() => undefined))?.changes.find((c) => c.path === at.relative)?.state;
    return {
      path: pagePathOf(at.root.name, at.relative), uri: fileUri(at.path), name, kind: what.kind, mime: what.mime,
      size: self.size, modifiedAt: self.modifiedAt.getTime(), version: versionOf(self.modifiedAt.getTime(), self.size),
      truncated: isText && self.size > FILE_TEXT_MAX, repo: repo !== undefined,
      ...(what.language === undefined ? {} : { language: what.language }),
      ...(text === undefined ? {} : { text }),
      ...(what.kind === 'binary' ? { head: Buffer.from(head.subarray(0, HEX_BYTES)).toString('base64') } : {}),
      ...(mark === undefined ? {} : { git: mark }),
    };
  }

  /** Every file under a root (or every root), names the rules hide left out, for quick open. */
  async paths(call: PageCall, root: string | undefined): Promise<PathList> {
    const roots = root === undefined ? call.guard.roots : [this.locate(call, root).root];
    const found: Located[] = [];
    let truncated = false;
    for (const r of roots) {
      for await (const entry of walk(r.folder, { ignore: this.#limits.ignore, signal: call.signal })) {
        if (entry.type !== 'file') { continue; }
        if (found.length >= this.#limits.pathsMax) { truncated = true; break; }
        found.push({ path: entry.path, root: r, relative: entry.relative });
      }
      if (truncated) { break; }
    }
    const hidden = await this.#hiddenOf(call, found, false);
    return { paths: found.filter((at) => !hidden.has(at.path)).map((at) => pagePathOf(at.root.name, at.relative)), truncated };
  }

  /** Lines matching a search under a folder (or every root), sensitive files left out. */
  async search(call: PageCall, query: { query: string; path?: string | undefined; regex: boolean; caseSensitive: boolean; word: boolean; include?: string | undefined; limit: number }): Promise<SearchHits> {
    const pattern = searchPattern(query.query, query);
    const base = query.path === undefined || query.path.replace(/^\/+|\/+$/g, '') === '' ? undefined : this.locate(call, query.path);
    if (base !== undefined) { await this.#visible(call, base, false); }
    const bases = base === undefined ? call.guard.roots.map((r) => ({ path: r.folder, root: r, relative: '' })) : [base];
    const include = query.include?.trim() === '' ? undefined : query.include?.trim();
    const matches = await grepFiles(this.#files, bases, { pattern, glob: include, limit: query.limit + 1 }, this.#limits, call.signal, () => undefined);
    const located = new Map<string, Located>();
    for (const match of matches) { const at = call.guard.locate(match.path); if (at !== undefined) { located.set(match.path, at); } }
    const hidden = await this.#hiddenOf(call, [...located.values()], true);
    const kept = matches.filter((m) => { const at = located.get(m.path); return at !== undefined && !hidden.has(at.path); });
    return {
      matches: kept.slice(0, query.limit).flatMap((m) => { const at = located.get(m.path); return at === undefined ? [] : [{ path: pagePathOf(at.root.name, at.relative), line: m.line, text: m.text }]; }),
      hidden: matches.length - kept.length, truncated: kept.length > query.limit,
    };
  }

  /** A folder as a zip, sensitive files left out; refused past `ZIP_BYTES_MAX`. */
  async zip(call: PageCall, path: string): Promise<ZipFile> {
    const at = this.locate(call, path);
    await this.#visible(call, at, false);
    if ((await this.#files.target(at.path))?.type !== 'folder') { throw new FsProblem('not-a-folder', `${path} isn't a folder.`); }
    const found: Located[] = [];
    for await (const entry of walk(at.path, { ignore: this.#limits.ignore, signal: call.signal })) {
      if (entry.type !== 'file') { continue; }
      if (found.length >= this.#limits.scanMax) { break; }
      found.push({ path: entry.path, root: at.root, relative: at.relative === '' ? entry.relative : `${at.relative}/${entry.relative}` });
    }
    const hidden = await this.#hiddenOf(call, found, true);
    const zip = new JSZip();
    let read = 0;
    const prefix = at.relative === '' ? '' : `${at.relative}/`;
    for (const file of found) {
      if (hidden.has(file.path)) { continue; }
      const info = await stat(file.path).catch(() => undefined);
      if (info === undefined) { continue; }
      read += info.size;
      if (read > this.#limits.zipReadMax) { throw new FsProblem('too-large', `${path} holds more than ${Math.round(this.#limits.zipReadMax / 1e6)} MB; download a smaller folder.`); }
      zip.file(file.relative.slice(prefix.length), await this.#files.raw(file.path));
    }
    const bytes = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
    if (bytes.byteLength > ZIP_BYTES_MAX) {
      throw new FsProblem('too-large', `The zip of ${path} is ${(bytes.byteLength / 1e6).toFixed(1)} MB; the Files tab downloads up to ${(ZIP_BYTES_MAX / 1e6).toFixed(1)} MB. Download a smaller folder.`);
    }
    const name = `${at.relative === '' ? at.root.name : at.relative.split('/').at(-1) ?? at.root.name}.zip`;
    return { name, data: Buffer.from(bytes).toString('base64'), size: bytes.byteLength };
  }

  /** The versions of paths now; `null` for one that is gone, hidden or outside the roots. */
  async versions(call: PageCall, paths: readonly string[]): Promise<Versions> {
    const out: Versions['versions'] = [];
    for (const path of paths) {
      try {
        if (path === '') { out.push({ path, version: String(call.guard.roots.length) }); continue; }
        const at = this.locate(call, path);
        await this.#visible(call, at, false);
        const info = await stat(at.path);
        out.push({ path, version: versionOf(info.mtimeMs, info.isDirectory() ? 0 : info.size) });
      } catch (error) {
        if (!(error instanceof FsProblem) && !(error instanceof Error && 'code' in error)) { throw error; }
        out.push({ path, version: null });
      }
    }
    return { versions: out };
  }

  // ─── git ───────────────────────────────────────────────────────────────────

  /** Each root's repository (or one root's): branch, upstream and changes, sensitive files left out. */
  async status(call: PageCall, root: string | undefined): Promise<GitStatusView> {
    const roots = root === undefined ? call.guard.roots : [this.locate(call, root).root];
    const repos: GitStatusView['repos'] = [];
    for (const r of roots) {
      const repo = await this.#repo(r, call.signal);
      if (repo === undefined) { continue; }
      const status = await this.#git.status(repo, call.signal);
      const places = status.changes.map((change): Located => ({ path: `${r.folder}/${change.path}`, root: r, relative: change.path }));
      // a deleted file can't be read: its name is judged, the rest by name and content
      const hidden = await this.#hiddenOf(call, places, true);
      const kept = status.changes.filter((change, i) => { const at = places[i]; return at !== undefined && !hidden.has(at.path) && !call.rules.hides(change.path); });
      repos.push({
        root: r.name, branch: status.branch, ahead: status.ahead, behind: status.behind, hidden: status.changes.length - kept.length,
        changes: kept.map((change) => ({ ...change, path: pagePathOf(r.name, change.path), ...(change.from === undefined ? {} : { from: pagePathOf(r.name, change.from) }) })),
        ...(status.upstream === undefined ? {} : { upstream: status.upstream }),
        ...(status.head === undefined ? {} : { head: status.head }),
      });
    }
    return { repos };
  }

  /** A file's diff: the working tree against the last commit, or what a commit did to it. */
  async diff(call: PageCall, path: string, rev: string | undefined, from: string | undefined): Promise<FileDiff> {
    const at = this.locate(call, path);
    // a file still there is judged by its name and content, a deleted one by its name
    await this.#visible(call, at, await this.#files.target(at.path) !== undefined);
    const repo = await this.#mustRepo(at.root, call.signal);
    const fromAt = from === undefined ? undefined : this.locate(call, from).relative;
    const raw = rev === undefined ? await this.#git.diff(repo, at.relative, call.signal) : await this.#git.commitDiff(repo, rev, at.relative, fromAt, call.signal);
    const binary = /^Binary files .* differ$/m.test(raw) || /^GIT binary patch$/m.test(raw);
    const truncated = raw.length > this.#limits.diffMax;
    return { path: pagePathOf(at.root.name, at.relative), diff: truncated ? raw.slice(0, this.#limits.diffMax) : raw, binary, truncated };
  }

  /** A page of a file's (following renames) or folder's commits. */
  async log(call: PageCall, path: string, skip: number, limit: number): Promise<FileLog> {
    const at = this.locate(call, path);
    if (call.rules.hides(at.relative)) { await this.#visible(call, at, false); }
    const repo = await this.#mustRepo(at.root, call.signal);
    const self = await this.#files.target(at.path);
    return this.#git.log(repo, at.relative, { skip, limit, follow: self?.type !== 'folder' && at.relative !== '' }, call.signal);
  }

  /** A page of a root's repository history. */
  async history(call: PageCall, root: string, options: { skip: number; limit: number; query?: string | undefined }): Promise<RepoHistory> {
    const at = this.locate(call, root);
    return this.#git.history(await this.#mustRepo(at.root, call.signal), options, call.signal);
  }

  /** One commit and the files in the root it changed, names the rules hide left out. */
  async commit(call: PageCall, root: string, rev: string): Promise<CommitView> {
    const at = this.locate(call, root);
    const raw = await this.#git.commit(await this.#mustRepo(at.root, call.signal), rev, call.signal);
    const kept = raw.files.filter((file) => !call.rules.hides(file.path));
    return {
      commit: raw.commit, hidden: raw.files.length - kept.length,
      files: kept.map((file) => ({
        path: pagePathOf(at.root.name, file.path), state: file.state,
        ...(file.from === undefined ? {} : { from: pagePathOf(at.root.name, file.from) }),
        ...(file.added === undefined ? {} : { added: file.added }),
        ...(file.removed === undefined ? {} : { removed: file.removed }),
      })),
    };
  }

  /** A file's bytes as of a commit (a picture's before), up to `BLOB_BYTES_MAX`. */
  async blob(call: PageCall, path: string, rev: string): Promise<Blob> {
    const at = this.locate(call, path);
    if (call.rules.hides(at.relative)) { await this.#visible(call, at, false); }
    const bytes = await this.#git.bytes(await this.#mustRepo(at.root, call.signal), at.relative, rev, BLOB_BYTES_MAX, call.signal);
    if (bytes === undefined) { throw new FsProblem('not-found', `${path} isn't in ${rev}, or is larger than ${(BLOB_BYTES_MAX / 1e6).toFixed(1)} MB.`); }
    return { mime: detectMime(bytes.subarray(0, 8_192), at.relative.split('/').at(-1)), data: Buffer.from(bytes).toString('base64'), size: bytes.byteLength };
  }
}
