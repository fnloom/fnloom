/**
 * Keeping made files as hub resources: a run uploads a made file's bytes (`ctx.files.upload`) and the file is
 * imported as an ordinary hub resource under `artifacts/<record id>/` (decision `artifacts-private-exports`), named
 * after the artifact with a key made from everything the file is made from, so asking for the same file again finds
 * the one already kept (`ctx.resources.stat`) instead of making it again.
 */
import { createHash } from 'node:crypto';
import { HUB_RESOURCE_ROOT } from '@fnloom/core';

/** Raise when the way a file is made changes, so cached files are made again. */
export const RENDER_VERSION = 6;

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
