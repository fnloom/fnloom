/**
 * How the Files tab reaches the machine whose files it shows. Reads go through the hub's quiet read (`readFn`), run as
 * the signed-in person on the fs instance picked (`on`), so the hub's access rules apply and nothing lands in a chat.
 * Comment writes are the person's own runs (`host.runs`, outside any chat; each run records them). A
 * picture, a recording or a pdf is downloaded the way the app's own viewer does (`downloadResource`, a presigned URL).
 * Every answer is parsed with the schemas the fns are declared with.
 */
import { InstanceName, QualifiedName, ResourceUri, jsonOf, type Json } from '@fnloom/core';
import type { PageHost, PageRuns } from '@fnloom/sdk';
import type { z } from 'zod';
import {
  Blob, Comment, CommentList, CommentedFiles, CommitView, Deleted, FileDiff, FileLog, FilePlace, FileView, FolderView, GitStatusView,
  PathList, PhotoAdded, RepoHistory, SearchHits, Versions, ZipFile, type Area, type CommentStatus, type Strokes,
} from '../../../shared/files-page.ts';

/** A search as the page asks it. */
export interface SearchQuery {
  readonly query: string;
  readonly path?: string | undefined;
  readonly regex: boolean;
  readonly caseSensitive: boolean;
  readonly word: boolean;
  readonly include?: string | undefined;
}

/** A new comment as the page writes it. */
export interface NewComment {
  readonly path: string;
  readonly line?: number | undefined;
  readonly endLine?: number | undefined;
  readonly quote?: string | undefined;
  readonly selected?: boolean | undefined;
  readonly body: string;
  readonly area?: Area | undefined;
  readonly strokes?: Strokes | undefined;
  /** The marked-up picture, base64. */
  readonly markup?: string | undefined;
}

/** A photo shrunk on the device, ready to send. */
export interface PhotoData { readonly mime: 'image/jpeg' | 'image/png' | 'image/webp'; readonly data: string }

/** Everything the Files tab asks of its machine. */
export interface FilesApi {
  folder(path: string): Promise<FolderView>;
  file(path: string): Promise<FileView>;
  paths(root?: string): Promise<PathList>;
  /** Where a path named as fs's other fns name it (`src/a.ts`, or absolute inside a root) is on the page. */
  locate(path: string): Promise<FilePlace>;
  search(query: SearchQuery): Promise<SearchHits>;
  zip(path: string): Promise<ZipFile>;
  versions(paths: readonly string[]): Promise<Versions>;
  status(root?: string): Promise<GitStatusView>;
  diff(path: string, rev?: string, from?: string): Promise<FileDiff>;
  log(path: string, skip: number, limit: number): Promise<FileLog>;
  history(root: string, skip: number, limit: number, query?: string): Promise<RepoHistory>;
  commit(root: string, rev: string): Promise<CommitView>;
  blob(path: string, rev: string): Promise<Blob>;
  /** A URL the browser can load a file's bytes from (a picture, a recording, a pdf). */
  download(uri: string): Promise<{ url: string; mime: string; size: number }>;
  comments(path: string | undefined, status: CommentStatus | 'all'): Promise<CommentList>;
  commentedFiles(): Promise<CommentedFiles>;
  photo(id: string): Promise<Blob>;
  addComment(comment: NewComment): Promise<Comment>;
  addPhoto(id: string, photo: PhotoData): Promise<void>;
  reply(id: string, body: string): Promise<Comment>;
  resolve(id: string, resolved: boolean): Promise<Comment>;
  remove(id: string): Promise<boolean>;
  /** Start a chat that opens with the comment and its lines (`fs/comment`, run there as the person's own run). */
  sendToChat(comment: Comment, uri: string | undefined): Promise<void>;
}

/** A qualified fs fn name. */
const fsFn = (name: string): QualifiedName => QualifiedName.parse(`fs/${name}`);

/** The api over the page's host, on one fs instance. */
export function hubFilesApi(host: PageHost, instance: string): FilesApi {
  const on = InstanceName.parse(instance);
  const readFn = host.hub.caller('readFn');
  let runs: PageRuns | undefined;
  const read = async <S extends z.ZodType>(name: string, args: Record<string, unknown>, schema: S): Promise<z.infer<S>> => {
    const raw = await readFn.call({ fn: fsFn(name), args: jsonArgs(args), on });
    return schema.parse(raw);
  };
  const write = async <S extends z.ZodType>(name: string, args: Record<string, unknown>, schema: S): Promise<z.infer<S>> => {
    runs ??= host.runs({ title: () => `Comments on ${instance}` });
    const outcome = await runs.run(fsFn(name), jsonOf(withoutUndefined(args)), { on });
    if (!outcome.ok) { throw new Error(outcome.problem); }
    return schema.parse(outcome.output);
  };
  return {
    folder: (path) => read('files_folder', { path }, FolderView),
    file: (path) => read('files_file', { path }, FileView),
    paths: (root) => read('files_paths', { root }, PathList),
    locate: (path) => read('files_locate', { path }, FilePlace),
    search: (query) => read('files_search', { ...query }, SearchHits),
    zip: (path) => read('files_zip', { path }, ZipFile),
    versions: (paths) => read('files_versions', { paths: [...paths] }, Versions),
    status: (root) => read('git_status', { root }, GitStatusView),
    diff: (path, rev, from) => read('git_diff', { path, rev, from }, FileDiff),
    log: (path, skip, limit) => read('git_log', { path, skip, limit }, FileLog),
    history: (root, skip, limit, query) => read('git_history', { root, skip, limit, query: query === '' ? undefined : query }, RepoHistory),
    commit: (root, rev) => read('git_commit', { root, rev }, CommitView),
    blob: (path, rev) => read('git_blob', { path, rev }, Blob),
    download: (uri) => host.hub.caller('downloadResource').call({ uri: ResourceUri.parse(uri) }),
    comments: (path, status) => read('comments', { path, status, limit: 200 }, CommentList),
    commentedFiles: () => read('commented_files', { status: 'all' }, CommentedFiles),
    photo: (id) => read('comment_photo', { photo: id }, Blob),
    addComment: (comment) => write('comment_add', { ...comment }, Comment),
    addPhoto: async (id, photo) => { await write('comment_photo_add', { id, mime: photo.mime, data: photo.data }, PhotoAdded); },
    reply: (id, body) => write('comment_reply', { id, body }, Comment),
    resolve: (id, resolved) => write('comment_resolve', { id, resolved }, Comment),
    remove: async (id) => (await write('comment_delete', { id }, Deleted)).deleted,
    sendToChat: (comment, uri) => host.openChat({
      title: `Comment on ${comment.path}`,
      run: { fn: fsFn('comment'), args: jsonOf(withoutUndefined({ id: comment.id, uri })) },
    }),
  };
}

/** Args without their undefined fields, as JSON. */
function jsonArgs(args: Record<string, unknown>): Record<string, Json> {
  const out: Record<string, Json> = {};
  for (const [key, value] of Object.entries(args)) { if (value !== undefined) { out[key] = jsonOf(value); } }
  return out;
}

function withoutUndefined(args: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(args).filter(([, value]) => value !== undefined));
}
