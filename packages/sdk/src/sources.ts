/**
 * A system's source kinds (contract `sources`): how it lists and reads a kind of context source the hub syncs (a Drive
 * folder, a repository). Each kind the contract declares gets a `SourceImpl` in the implementation's `sources`.
 *
 * ```ts
 * export const drive = system('google-drive', { description: '…', capability: 'context.sources' }).with({
 *   sources: { 'google-drive': { label: 'Google Drive', about: '…', schedules: ['manual', 'periodic', 'live'],
 *     // full Drive through the hub's own Google app; through fnloom.com only the files the person picks
 *     connect: { provider: 'google', scopes: ['https://www.googleapis.com/auth/drive.readonly'], fnloomScopes: ['https://www.googleapis.com/auth/drive.file'] },
 *     location: [{ name: 'folder', label: 'Folder', pick: true }] } },
 * });
 * drive.implement({ sources: { 'google-drive': { list, read, choices, watch } } });
 * ```
 *
 * Every call carries the source's connection as a fresh `ProviderToken` (`request.connection`) when the kind signs in;
 * the hub refreshes it. When the service refuses it, throw `ConnectionNeeded`: the source pauses and its owner is
 * asked to sign in again.
 */
import type { SourceChoice, ProviderToken, SourceChoicesRequest, SourceListAnswer, SourceListRequest, SourceReadRequest, SourceWatchRequest } from '@fnloom/core';
import type { AnyOwn, Own, SystemCtx } from './ctx.ts';

export { ConnectionNeeded } from '@fnloom/core';

/** What a source call's code is given: the system's context. */
export type SourceCtx<Cfg = unknown, O extends AnyOwn = Own> = SystemCtx<Cfg, O>;

/** What a watch is given besides the system's context. */
export interface SourceWatchCtx<Cfg = unknown, O extends AnyOwn = Own> extends SystemCtx<Cfg, O> {
  /** Tell the hub the source changed at the service: it syncs it soon (a burst of changes is one sync). */
  changed(): void;
  /** A fresh token for the source's connection (the one the watch started with runs out). Throws `ConnectionNeeded`. */
  token(): Promise<ProviderToken>;
}

/** A file's bytes as a read gives them. `mime` absent: the hub works it out from the bytes and the name. */
export interface SourceFile {
  readonly bytes: Uint8Array;
  readonly mime?: string;
}

/** One kind of source: listing, reads, the wizard's choices and (for `live`) the change feed. */
export interface SourceImpl<Cfg = unknown, O extends AnyOwn = Own> {
  /**
   * One page of the source's files and folders (paths from the source's top, `/` between folders), at most 1000. Give
   * `next` while there are more; the hub asks again with it as `request.page`. With `request.source.cursor` (the last
   * listing's), list only what changed and say `incremental`; on the last page give the new `cursor`.
   */
  list(request: SourceListRequest, ctx: SourceCtx<Cfg, O>): Promise<SourceListAnswer>;
  /**
   * One file's bytes; refuse (throw) one larger than `request.maxBytes` rather than cut it. `request.maxTotalBytes` is
   * what the sync may still read in all (the hub counts and stops the sync past it). Read at `request.listedAt` (the
   * cursor this sync's listing ended on, a commit) when given, not at `request.source.cursor` (the last sync's).
   */
  read(request: SourceReadRequest, ctx: SourceCtx<Cfg, O>): Promise<SourceFile>;
  /**
   * The values to pick from for a location field marked `pick` (folders, repositories, branches), given the fields
   * before it. A tree (folders): answer one level, `request.parent` (a value you gave) or the top, and mark a value that
   * has more inside with `more: true`; the wizard opens it with that value as `parent`.
   */
  choices?(request: SourceChoicesRequest, ctx: SourceCtx<Cfg, O>): Promise<SourceChoice[]>;
  /**
   * Watch the service's change feed for one source (a kind with `live`); call `ctx.changed()` on a change. Returns
   * the stop. The hub stops it when the source is paused, removed or set to another schedule.
   */
  watch?(request: SourceWatchRequest, ctx: SourceWatchCtx<Cfg, O>): (() => void) | Promise<() => void>;
}
