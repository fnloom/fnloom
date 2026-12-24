/**
 * An artifact made from another (from a template, as a copy, or given its look) keeps its own copies of the pictures it
 * took over: files are private to their people, so pointing at the other's would lose them when it is no longer shared
 * or is deleted. A copy is named after the picture it is of, so the same one is not kept twice.
 */
import { createHash } from 'node:crypto';
import { HUB_RESOURCE_ROOT, ResourceUri } from '@fnloom/core';
import { SAMPLE_PICTURE } from '../shared/slots.ts';
import type { Picture } from './import/tree.ts';

const URIS = new RegExp(`${HUB_RESOURCE_ROOT}[^\\s"'\`<>(){}\\[\\]\\\\|]+`, 'g');
const TYPES: Readonly<Record<Picture['mime'], string>> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/svg+xml': 'svg' };
const MIMES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/svg+xml'] as const;

/** The hub's files a source names, each once. */
export function filesNamed(source: string): string[] {
  return [...new Set(source.match(URIS) ?? [])].filter((uri) => uri !== SAMPLE_PICTURE);
}

/** A copy's name without its extension. */
function copyName(uri: string): string {
  return `copy-${createHash('sha256').update(uri).digest('hex').slice(0, 12)}`;
}

/** A source with some of the files it names in place of others, each whole. */
export function filesSwapped(source: string, by: ReadonlyMap<string, string>): string {
  return by.size === 0 ? source : source.replace(URIS, (uri) => by.get(uri) ?? uri);
}

/** The pictures of `from` that `source` already has its own copies of, by the uri in `from`. */
export function copiesIn(source: string, from: string): Map<string, string> {
  const have = new Map(filesNamed(source).map((uri) => [(uri.split('/').at(-1) ?? '').replace(/\.\w+$/, ''), uri]));
  return new Map(filesNamed(from).flatMap((uri) => { const own = have.get(copyName(uri)); return own === undefined ? [] : [[uri, own] as const]; }));
}

/** What reading a picture needs of a run. */
interface Reads {
  readonly signal: AbortSignal;
  readonly resources: { stat(uri: ResourceUri): Promise<{ mime?: string | undefined } | undefined>; bytes(uri: ResourceUri): Promise<Uint8Array> };
  readonly log: { warn(event: string, fields: Record<string, string>): void };
}

/** The pictures among some files, by uri; one that can't be read is left out, and so stays as it is named. */
export async function picturesAt(ctx: Reads, uris: readonly string[]): Promise<Map<string, Picture>> {
  const found = new Map<string, Picture>();
  for (const uri of uris) {
    const parsed = ResourceUri.safeParse(uri);
    if (!parsed.success) { continue; }
    try {
      const stat = await ctx.resources.stat(parsed.data);
      const mime = MIMES.find((type) => type === stat?.mime);
      if (mime !== undefined) { found.set(uri, { id: `${copyName(uri)}.${TYPES[mime]}`, mime, bytes: await ctx.resources.bytes(parsed.data) }); }
    } catch (error) {
      ctx.signal.throwIfAborted();
      ctx.log.warn('artifacts.picture.not-copied', { uri, problem: error instanceof Error ? error.message : String(error) });
    }
  }
  return found;
}
