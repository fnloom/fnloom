/** The pictures of one import: each once however often it is shown, named, and within the limits. */
import { createHash } from 'node:crypto';
import { sniffMime } from '@fnloom/core';
import { megabytes, type ImportLimits } from './limits.ts';
import type { ReportBuilder } from './report.ts';
import type { Picture } from './tree.ts';

const EXTENSIONS: Readonly<Record<Picture['mime'], string>> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/svg+xml': 'svg' };

/** What picture bytes are, by the bytes themselves; undefined for a kind no renderer of ours shows. */
function kindOf(bytes: Uint8Array): Picture['mime'] | undefined {
  const mime = sniffMime(bytes);
  if (mime === 'image/png' || mime === 'image/jpeg' || mime === 'image/gif' || mime === 'image/webp') { return mime; }
  return mime === undefined && /^\s*(<\?xml[^>]*>\s*)?(<!--.*?-->\s*)*(<!DOCTYPE svg[^>]*>\s*)?<svg[\s>]/is.test(new TextDecoder().decode(bytes.subarray(0, 2_048))) ? 'image/svg+xml' : undefined;
}

/** Keeps an import's pictures. */
export class PictureStore {
  readonly #byHash = new Map<string, Picture>();
  readonly #limits: ImportLimits;
  readonly #report: ReportBuilder;
  #size = 0;

  constructor(limits: ImportLimits, report: ReportBuilder) {
    this.#limits = limits;
    this.#report = report;
  }

  /** Keep a picture and give its id, or report why it is left out. */
  add(bytes: Uint8Array, where: string | undefined): string | undefined {
    const hash = createHash('sha256').update(bytes).digest('hex');
    const known = this.#byHash.get(hash);
    if (known !== undefined) { return known.id; }
    const mime = kindOf(bytes);
    const why = mime === undefined ? 'not in a format that can be shown (such as EMF or WMF)'
      : bytes.length > this.#limits.pictureBytes ? `larger than ${megabytes(this.#limits.pictureBytes)}`
      : this.#byHash.size >= this.#limits.pictures ? `past the first ${this.#limits.pictures}`
      : this.#size + bytes.length > this.#limits.allPictureBytes ? `past ${megabytes(this.#limits.allPictureBytes)} of pictures`
      : undefined;
    if (mime === undefined || why !== undefined) { this.#report.add('dropped', 'picture', { how: why, where }); return undefined; }
    // a copy of its own, not a view that keeps the whole file's buffer alive
    const picture: Picture = { id: `picture-${this.#byHash.size + 1}.${EXTENSIONS[mime]}`, mime, bytes: new Uint8Array(bytes) };
    this.#byHash.set(hash, picture);
    this.#size += bytes.length;
    return picture.id;
  }

  all(): Picture[] {
    return [...this.#byHash.values()];
  }
}
