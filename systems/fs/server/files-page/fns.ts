/**
 * The Files tab's fns, wired to its reads (`browse.ts`) and the comment store (`comments.ts`), for `createFsImpl` to
 * spread into the implementation. Each run takes the guard and sensitivity rules of the config it started with; a
 * problem the caller can fix (a wrong path, a sensitive file, a ninth photo) is a `caller` failure with fs's problem
 * code, as in fs's other fns.
 */
import { detectMime } from '@fnloom/core';
import type { FnCtx, FnTypes, Outcome, SystemImpl } from '@fnloom/sdk';
import { z } from 'zod';
import { PHOTO_BYTES_MAX, type Comment, type FILES_PAGE_FNS } from '../../shared/files-page.ts';
import { fs, type FsContract } from '../../shared/index.ts';
import type { FsConfig, PathGuard } from '../index.ts';
import { FsProblem } from '../problem.ts';
import type { Sensitivity } from '../sensitive.ts';
import type { FilesPage, PageCall } from './browse.ts';
import type { CommentStore, Writer } from './comments.ts';

/** The implementations of the Files tab's fns. */
export type FilesPageImpl = Pick<SystemImpl<FsContract['defs']>['fns'], keyof typeof FILES_PAGE_FNS>;

/** What the fns are built from. */
export interface FilesPageDeps {
  readonly page: FilesPage;
  readonly comments: CommentStore | undefined;
  readonly guard: (config: FsConfig) => PathGuard;
  readonly sensitivity: (config: FsConfig) => Sensitivity;
}

/** Search results when the page gives no limit. */
const SEARCH_LIMIT = 200;
/** Commits per page of a history when the page gives no limit. */
const LOG_LIMIT = 30;
/** Lines shown around a comment's own lines. */
const AROUND = 3;

/** Base64 text, as the page sends photos. */
const Base64 = z.string().regex(/^[A-Za-z0-9+/=\s]+$/, 'base64 text');

/** Run fn code, turning a problem the caller can fix into a `caller` failure with its code. */
async function attempt<T extends FnTypes>(ctx: Pick<FnCtx<T, FsConfig>, 'fail'>, work: () => Promise<Outcome<T>>): Promise<Outcome<T>> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof FsProblem) { return ctx.fail('caller', error.message, { code: error.code }); }
    throw error;
  }
}

/** Who a run writes as: its person, or the chat agent when the agent made the call. */
export function writerOf(ctx: Pick<FnCtx<FnTypes, FsConfig>, 'run'>): Writer {
  const { user, caller } = ctx.run;
  return { id: user.id, name: user.name, from: caller === user.id ? 'person' : 'agent', admin: user.role === 'admin' };
}

/** A picture sent as base64: decoded, size-checked, and its type read from its bytes. */
export function pictureOf(data: string): { bytes: Uint8Array; mime: string } {
  const text = Base64.safeParse(data);
  if (!text.success) { throw new FsProblem('bad-pattern', 'The picture isn\'t base64.'); }
  const bytes = new Uint8Array(Buffer.from(text.data, 'base64'));
  if (bytes.byteLength > PHOTO_BYTES_MAX) { throw new FsProblem('too-large', `The picture is ${(bytes.byteLength / 1e6).toFixed(1)} MB; at most ${(PHOTO_BYTES_MAX / 1e6).toFixed(1)} MB is kept. Shrink it first.`); }
  const mime = detectMime(bytes.subarray(0, 64));
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(mime)) { throw new FsProblem('binary', 'Only JPEG, PNG and WebP pictures are kept with comments.'); }
  return { bytes, mime };
}

/** Build the Files tab's fns. */
export function filesPageFns(deps: FilesPageDeps): FilesPageImpl {
  const call = (ctx: Pick<FnCtx<FnTypes, FsConfig>, 'config' | 'signal'>): PageCall => ({ guard: deps.guard(ctx.config), rules: deps.sensitivity(ctx.config), signal: ctx.signal });
  const store = (): CommentStore => {
    if (deps.comments === undefined) { throw new FsProblem('not-found', 'This fs keeps no comments (it runs without a store).'); }
    return deps.comments;
  };
  const { page } = deps;
  /** Tell the hub a comment changed (`comment.*`): `text` is the comment's words, or the reply's. */
  const told = async (
    ctx: Pick<FnCtx<FnTypes, FsConfig>, 'emit' | 'run'>, name: 'comment.added' | 'comment.replied' | 'comment.resolved' | 'comment.deleted', comment: Comment, text: string,
  ): Promise<void> => {
    const words = text.length <= 500 ? text : `${text.slice(0, 499)}…`;
    await ctx.emit(fs.events[name], {
      comment: comment.id, root: comment.path.split('/')[0] ?? comment.path, path: comment.path, by: ctx.run.user.id, text: words, status: comment.status,
      ...(comment.line === undefined ? {} : { line: comment.line }),
    });
  };
  /** A comment path as its root and the path under it; the root must be one of this machine's. */
  const place = (ctx: Pick<FnCtx<FnTypes, FsConfig>, 'config' | 'signal'>, path: string): { root: string; path: string } => {
    const at = page.locate(call(ctx), path);
    return { root: at.root.name, path: at.relative };
  };
  return {
    files_folder: { run: (args, ctx) => attempt(ctx, async () => ctx.done(await page.folder(call(ctx), args.path))) },
    files_file: { run: (args, ctx) => attempt(ctx, async () => ctx.done(await page.file(call(ctx), args.path))) },
    files_paths: { run: (args, ctx) => attempt(ctx, async () => ctx.done(await page.paths(call(ctx), args.root))) },
    files_locate: { run: (args, ctx) => attempt(ctx, async () => ctx.done(await page.place(call(ctx), args.path))) },
    files_search: {
      run: (args, ctx) => attempt(ctx, async () => ctx.done(await page.search(call(ctx), {
        query: args.query, path: args.path, include: args.include, limit: args.limit ?? SEARCH_LIMIT,
        regex: args.regex ?? false, caseSensitive: args.caseSensitive ?? false, word: args.word ?? false,
      }))),
    },
    files_zip: { run: (args, ctx) => attempt(ctx, async () => ctx.done(await page.zip(call(ctx), args.path))) },
    files_versions: { run: (args, ctx) => attempt(ctx, async () => ctx.done(await page.versions(call(ctx), args.paths))) },
    git_status: { run: (args, ctx) => attempt(ctx, async () => ctx.done(await page.status(call(ctx), args.root))) },
    git_diff: { run: (args, ctx) => attempt(ctx, async () => ctx.done(await page.diff(call(ctx), args.path, args.rev, args.from))) },
    git_log: { run: (args, ctx) => attempt(ctx, async () => ctx.done(await page.log(call(ctx), args.path, args.skip ?? 0, args.limit ?? LOG_LIMIT))) },
    git_history: { run: (args, ctx) => attempt(ctx, async () => ctx.done(await page.history(call(ctx), args.root, { skip: args.skip ?? 0, limit: args.limit ?? LOG_LIMIT, query: args.query }))) },
    git_commit: { run: (args, ctx) => attempt(ctx, async () => ctx.done(await page.commit(call(ctx), args.root, args.rev))) },
    git_blob: { run: (args, ctx) => attempt(ctx, async () => ctx.done(await page.blob(call(ctx), args.path, args.rev))) },

    comments: {
      run: (args, ctx) => attempt(ctx, async () => {
        const where = args.path === undefined || args.path.trim() === '' ? undefined : place(ctx, args.path);
        return ctx.done(await store().list({
          root: where?.root, path: where?.path, status: args.status ?? 'open',
          since: args.since === undefined ? undefined : new Date(args.since).getTime(), limit: args.limit ?? 50,
        }));
      }),
    },
    comment: {
      run: (args, ctx) => attempt(ctx, async () => {
        const comment = await store().get(args.id);
        if (comment === undefined) { throw new FsProblem('not-found', `There is no comment ${args.id} on this machine.`); }
        if (comment.line === undefined) { return ctx.done({ comment }); }
        // the lines as they are now; a file gone or now sensitive gives the comment alone
        const file = await page.file(call(ctx), comment.path).catch((error: unknown) => { if (error instanceof FsProblem) { return undefined; } throw error; });
        if (file?.text === undefined) { return ctx.done({ comment }); }
        const lines = file.text.split('\n');
        const start = Math.max(1, comment.line - AROUND);
        const end = Math.min(lines.length, (comment.endLine ?? comment.line) + AROUND);
        return ctx.done({ comment, lines: { start, text: lines.slice(start - 1, end).join('\n') } });
      }),
    },
    commented_files: { run: (args, ctx) => attempt(ctx, async () => ctx.done({ files: await store().files(args.status ?? 'all') })) },
    comment_add: {
      run: (args, ctx) => attempt(ctx, async () => {
        const c = call(ctx);
        // a comment goes only on what the page can show
        const at = await page.check(c, args.path);
        const markup = args.markup === undefined ? undefined : pictureOf(args.markup);
        if (args.endLine !== undefined && args.line !== undefined && args.endLine < args.line) { return ctx.invalid([{ path: 'endLine', message: 'The last line comes before the first.' }]); }
        const head = await page.headOf(c, at.root.name);
        const comments = store();
        const made = await comments.add({
          root: at.root.name, path: at.relative, line: args.line, endLine: args.endLine, quote: args.quote, selected: args.selected,
          body: args.body, area: args.area, strokes: args.strokes, commit: head,
        }, writerOf(ctx));
        await told(ctx, 'comment.added', made, made.body);
        if (markup === undefined) { return ctx.done(made); }
        await comments.addPhoto(made.id, markup.bytes, markup.mime, 'markup');
        const withMarkup = await comments.get(made.id);
        return ctx.done(withMarkup ?? made);
      }),
    },
    comment_photo_add: {
      run: (args, ctx) => attempt(ctx, async () => {
        const photo = pictureOf(args.data);
        return ctx.done(await store().addPhoto(args.id, photo.bytes, photo.mime, 'photo'));
      }),
    },
    comment_photo: {
      run: (args, ctx) => attempt(ctx, async () => {
        const photo = await store().photo(args.photo);
        if (photo === undefined) { throw new FsProblem('not-found', `There is no photo ${args.photo}.`); }
        return ctx.done({ mime: photo.mime, data: Buffer.from(photo.bytes).toString('base64'), size: photo.bytes.byteLength });
      }),
    },
    comment_reply: {
      run: (args, ctx) => attempt(ctx, async () => {
        const comment = await store().reply(args.id, args.body, writerOf(ctx));
        await told(ctx, 'comment.replied', comment, args.body);
        return ctx.done(comment);
      }),
    },
    comment_resolve: {
      run: (args, ctx) => attempt(ctx, async () => {
        const before = await store().get(args.id);
        const comment = await store().resolve(args.id, args.resolved ?? true);
        if (before?.status !== comment.status) { await told(ctx, 'comment.resolved', comment, comment.body); }
        return ctx.done(comment);
      }),
    },
    comment_delete: {
      run: (args, ctx) => attempt(ctx, async () => {
        const comment = await store().get(args.id);
        const deleted = await store().remove(args.id, writerOf(ctx));
        if (deleted && comment !== undefined) { await told(ctx, 'comment.deleted', comment, comment.body); }
        return ctx.done({ deleted });
      }),
    },
  };
}
