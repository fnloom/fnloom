/**
 * Keeping made files as hub resources. A run's services only share files from disk, so `RunUploads` (as the web
 * system's) is the files factory that also hands each run its content transfer, keyed by the run's signal. A file is
 * imported as an ordinary hub resource under `artifacts/<record id>/` (decision `artifacts-private-exports`), named
 * after the artifact with a key made from everything the file is made from, so asking for the same file again finds
 * the one already kept (`ctx.resources.stat`) instead of making it again.
 */
import { createHash } from 'node:crypto';
import { HUB_RESOURCE_ROOT, type ContentRef } from '@fnloom/core';
import type { Files } from '@fnloom/sdk';
import { NodeFiles, type FilesFactory, type FilesScope } from '@fnloom/sdk/server';

/** Raise when the way a file is made changes, so cached files are made again. */
export const RENDER_VERSION = 4;

/** The `FilesFactory` for `serve` that also lets fns upload bytes for their run. */
export class RunUploads {
  readonly #transfers = new WeakMap<AbortSignal, FilesScope['content']>();
  readonly #files: FilesFactory;

  /** `base` is where `ctx.files` works (the system's state folder). */
  constructor(base: string) {
    this.#files = NodeFiles.at(base);
  }

  /** The factory to pass as `serve`'s `files`. */
  readonly factory: FilesFactory = (scope: FilesScope): Files => {
    this.#transfers.set(scope.signal, scope.content);
    return this.#files(scope);
  };

  upload(signal: AbortSignal, bytes: Uint8Array, mime: string): Promise<ContentRef> {
    const transfer = this.#transfers.get(signal);
    if (transfer === undefined) { return Promise.reject(new Error('No content transfer for this run: the system was not served with RunUploads.factory.')); }
    return transfer.upload(bytes, mime, signal);
  }
}

/** A file name's safe part: the title in lowercase words joined by dashes, at most 60 characters. */
export function slug(title: string): string {
  const words = title.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return (words.slice(0, 60).replace(/-+$/, '') || 'artifact');
}

/** The key of a file: everything it is made from. */
export function renderKey(parts: Readonly<Record<string, unknown>>): string {
  return createHash('sha256').update(JSON.stringify({ v: RENDER_VERSION, ...parts })).digest('hex').slice(0, 16);
}

/** Where an artifact's files go among the hub's resources. */
export function outputPath(id: string): string {
  return `artifacts/${id}`;
}

/** A file's name: `<title>-<key>.<ext>`. */
export function outputName(title: string, key: string, ext: string): string {
  return `${slug(title)}-${key.slice(0, 12)}.${ext}`;
}

/** The URI the hub keeps an import at (the hub's own naming: folder, then the encoded name). */
export function outputUri(id: string, name: string): string {
  return `${HUB_RESOURCE_ROOT}${outputPath(id)}/${encodeURIComponent(name)}`;
}
