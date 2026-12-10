/**
 * What the hub takes out of a picture before a provider sees it (decision `privacy`): where it was taken and the rest
 * of its camera metadata. The content store keeps the original as it came; only the copy sent to a model is cleaned.
 *
 * - **JPEG:** the Exif segment (APP1) is rebuilt with only its orientation, so a phone photo still shows the right way
 *   up; XMP (APP1) and Photoshop/IPTC (APP13) segments go. Everything from the image data on is copied as it is.
 * - **PNG:** the `eXIf` chunk, every text chunk (`tEXt`, `zTXt`, `iTXt`: where XMP and raw Exif profiles live) and
 *   `tIME` go.
 * - **WebP:** the `EXIF` and `XMP ` chunks go, and the extended header's flags for them are cleared.
 * - **HEIC, HEIF and AVIF:** the bytes of the `Exif` item and of XMP (`mime` items of `application/rdf+xml`) are
 *   zeroed where they lie, so every offset in the file stays right (their orientation is the `irot` and `imir`
 *   properties, not Exif, and stays).
 *
 * Other formats pass through unchanged. Pure byte work, no image library: the pixels are never decoded.
 */

/** A cleaned picture: its bytes, and whether anything was taken out. */
export interface StrippedImage {
  readonly bytes: Uint8Array;
  readonly stripped: boolean;
}

/** The formats this cleans, by their first bytes. */
type Format = 'jpeg' | 'png' | 'webp' | 'heif';

/** A picture's format from its first bytes (what it is, whatever its type says). */
function formatOf(bytes: Uint8Array): Format | undefined {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg';
  if (bytes.length >= 8 && [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((b, i) => bytes[i] === b)) return 'png';
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP') return 'webp';
  if (bytes.length >= 12 && ascii(bytes, 4, 4) === 'ftyp') return 'heif';
  return undefined;
}

/** Take location and camera metadata out of a picture (JPEG, PNG, WebP); anything else, or anything unreadable, comes back as it was. */
export function stripImageMetadata(bytes: Uint8Array): StrippedImage {
  try {
    switch (formatOf(bytes)) {
      case 'jpeg': return stripJpeg(bytes);
      case 'png': return stripPng(bytes);
      case 'webp': return stripWebp(bytes);
      case 'heif': return stripHeif(bytes);
      case undefined: return { bytes, stripped: false };
    }
  } catch {
    // a picture this can't follow is sent as it is rather than refused
    return { bytes, stripped: false };
  }
}

function ascii(bytes: Uint8Array, at: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(at, at + length));
}

function startsWith(bytes: Uint8Array, at: number, text: string): boolean {
  return ascii(bytes, at, text.length) === text;
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return out;
}

// ─── JPEG ─────────────────────────────────────────────────────────────────────

const EXIF_ID = 'Exif\0\0';
const ORIENTATION_TAG = 0x0112;

function stripJpeg(bytes: Uint8Array): StrippedImage {
  const parts: Uint8Array[] = [bytes.subarray(0, 2)];
  let stripped = false;
  let at = 2;
  while (at + 4 <= bytes.length) {
    if (bytes[at] !== 0xff) throw new Error('not a marker');
    const marker = bytes[at + 1] ?? 0;
    // fill bytes before a marker
    if (marker === 0xff) { parts.push(bytes.subarray(at, at + 1)); at += 1; continue; }
    // markers with no length
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { parts.push(bytes.subarray(at, at + 2)); at += 2; continue; }
    // the image data (or the end): the rest is copied as it is
    if (marker === 0xda || marker === 0xd9) break;
    const length = ((bytes[at + 2] ?? 0) << 8) | (bytes[at + 3] ?? 0);
    const end = at + 2 + length;
    if (length < 2 || end > bytes.length) throw new Error('a segment runs past the end');
    const payload = bytes.subarray(at + 4, end);
    if (marker === 0xe1 && startsWith(payload, 0, EXIF_ID)) {
      stripped = true;
      const kept = orientationOnlyExif(payload);
      if (kept !== undefined) parts.push(kept);
    } else if ((marker === 0xe1 && startsWith(payload, 0, 'http://ns.adobe.com/')) || (marker === 0xed && startsWith(payload, 0, 'Photoshop 3.0'))) {
      // XMP (and extended XMP) and Photoshop's IPTC block: both can say where and by whom
      stripped = true;
    } else {
      parts.push(bytes.subarray(at, end));
    }
    at = end;
  }
  parts.push(bytes.subarray(at));
  return stripped ? { bytes: concat(parts), stripped } : { bytes, stripped: false };
}

/**
 * An Exif segment (APP1, marker and length included) holding only the picture's orientation, from the original's
 * payload; none when it has no orientation, or one that says it is upright.
 */
function orientationOnlyExif(payload: Uint8Array): Uint8Array | undefined {
  const tiff = payload.subarray(EXIF_ID.length);
  const little = startsWith(tiff, 0, 'II');
  if (!little && !startsWith(tiff, 0, 'MM')) return undefined;
  const view = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
  const ifd = view.getUint32(4, little);
  const count = view.getUint16(ifd, little);
  let orientation: number | undefined;
  for (let i = 0; i < count; i++) {
    const entry = ifd + 2 + i * 12;
    if (view.getUint16(entry, little) === ORIENTATION_TAG) orientation = view.getUint16(entry + 8, little);
  }
  if (orientation === undefined || orientation === 1 || orientation > 8) return undefined;
  // header (8), one entry (2 + 12), no next IFD (4); big-endian
  const out = new Uint8Array(4 + EXIF_ID.length + 26);
  const segment = new DataView(out.buffer);
  segment.setUint16(0, 0xffe1);
  segment.setUint16(2, out.length - 2);
  out.set(new TextEncoder().encode(EXIF_ID), 4);
  const base = 4 + EXIF_ID.length;
  out.set([0x4d, 0x4d, 0x00, 0x2a], base);
  segment.setUint32(base + 4, 8);
  segment.setUint16(base + 8, 1);
  segment.setUint16(base + 10, ORIENTATION_TAG);
  segment.setUint16(base + 12, 3); // SHORT
  segment.setUint32(base + 14, 1);
  segment.setUint16(base + 18, orientation);
  segment.setUint32(base + 22, 0);
  return out;
}

// ─── PNG ──────────────────────────────────────────────────────────────────────

/** The PNG chunks that carry metadata: Exif, text (XMP and raw profiles live there) and the time it was made. */
const PNG_DROPPED = new Set(['eXIf', 'tEXt', 'zTXt', 'iTXt', 'tIME']);

function stripPng(bytes: Uint8Array): StrippedImage {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const parts: Uint8Array[] = [bytes.subarray(0, 8)];
  let stripped = false;
  let at = 8;
  while (at + 12 <= bytes.length) {
    const length = view.getUint32(at);
    const type = ascii(bytes, at + 4, 4);
    const end = at + 12 + length;
    if (end > bytes.length) throw new Error('a chunk runs past the end');
    if (PNG_DROPPED.has(type)) stripped = true;
    else parts.push(bytes.subarray(at, end));
    at = end;
    if (type === 'IEND') break;
  }
  parts.push(bytes.subarray(at));
  return stripped ? { bytes: concat(parts), stripped } : { bytes, stripped: false };
}

// ─── WebP ─────────────────────────────────────────────────────────────────────

/** VP8X flags for the chunks taken out. */
const WEBP_EXIF_FLAG = 0x08;
const WEBP_XMP_FLAG = 0x04;

function stripWebp(bytes: Uint8Array): StrippedImage {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const parts: Uint8Array[] = [];
  let stripped = false;
  const end = Math.min(bytes.length, 8 + view.getUint32(4, true));
  let at = 12;
  while (at + 8 <= end) {
    const type = ascii(bytes, at, 4);
    const size = view.getUint32(at + 4, true);
    const next = at + 8 + size + (size % 2);
    if (at + 8 + size > end) throw new Error('a chunk runs past the end');
    if (type === 'EXIF' || type === 'XMP ') {
      stripped = true;
    } else if (type === 'VP8X') {
      const chunk = bytes.slice(at, Math.min(next, end));
      chunk[8] = (chunk[8] ?? 0) & ~(WEBP_EXIF_FLAG | WEBP_XMP_FLAG);
      parts.push(chunk);
    } else {
      parts.push(bytes.subarray(at, Math.min(next, end)));
    }
    at = next;
  }
  if (!stripped) return { bytes, stripped: false };
  const body = concat(parts);
  const header = new Uint8Array(12);
  header.set(bytes.subarray(0, 12));
  new DataView(header.buffer).setUint32(4, body.length + 4, true);
  return { bytes: concat([header, body]), stripped };
}

// ─── HEIC, HEIF, AVIF ─────────────────────────────────────────────────────────

/** One box of an ISO media file: its type, and where its content starts and ends. */
interface Box {
  readonly type: string;
  readonly start: number;
  readonly end: number;
}

/** The boxes between `from` and `to`. */
function boxesIn(view: DataView, bytes: Uint8Array, from: number, to: number): Box[] {
  const boxes: Box[] = [];
  let at = from;
  while (at + 8 <= to) {
    let size = view.getUint32(at);
    let header = 8;
    if (size === 1) { size = Number(view.getBigUint64(at + 8)); header = 16; }
    if (size === 0) size = to - at;
    if (size < header || at + size > to) throw new Error('a box runs past its parent');
    boxes.push({ type: ascii(bytes, at + 4, 4), start: at + header, end: at + size });
    at += size;
  }
  return boxes;
}

/** An unsigned number of `size` bytes (0, 4 or 8). */
function readSized(view: DataView, at: number, size: number): number {
  if (size === 0) return 0;
  if (size === 4) return view.getUint32(at);
  if (size === 8) return Number(view.getBigUint64(at));
  throw new Error('an unsupported field size');
}

/** The ids of the items that hold Exif or XMP, from `iinf`. */
function metadataItems(view: DataView, bytes: Uint8Array, iinf: Box): Set<number> {
  const version = bytes[iinf.start] ?? 0;
  const first = iinf.start + 4 + (version === 0 ? 2 : 4);
  const ids = new Set<number>();
  for (const infe of boxesIn(view, bytes, first, iinf.end).filter((box) => box.type === 'infe')) {
    const infeVersion = bytes[infe.start] ?? 0;
    if (infeVersion < 2) continue;
    const id = infeVersion === 2 ? view.getUint16(infe.start + 4) : view.getUint32(infe.start + 4);
    const typeAt = infe.start + 4 + (infeVersion === 2 ? 2 : 4) + 2;
    const type = ascii(bytes, typeAt, 4);
    const contentType = type === 'mime' ? ascii(bytes, typeAt + 4, Math.max(0, infe.end - typeAt - 4)).split('\u0000')[0] : '';
    if (type === 'Exif' || contentType === 'application/rdf+xml') ids.add(id);
  }
  return ids;
}

function stripHeif(bytes: Uint8Array): StrippedImage {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const meta = boxesIn(view, bytes, 0, bytes.length).find((box) => box.type === 'meta');
  if (meta === undefined) return { bytes, stripped: false };
  const children = boxesIn(view, bytes, meta.start + 4, meta.end);
  const iinf = children.find((box) => box.type === 'iinf');
  const iloc = children.find((box) => box.type === 'iloc');
  const idat = children.find((box) => box.type === 'idat');
  if (iinf === undefined || iloc === undefined) return { bytes, stripped: false };
  const wanted = metadataItems(view, bytes, iinf);
  if (wanted.size === 0) return { bytes, stripped: false };
  const out = bytes.slice();
  let stripped = false;
  const version = bytes[iloc.start] ?? 0;
  let at = iloc.start + 4;
  const sizes = bytes[at] ?? 0;
  const more = bytes[at + 1] ?? 0;
  const offsetSize = sizes >> 4;
  const lengthSize = sizes & 0x0f;
  const baseSize = more >> 4;
  const indexSize = version === 0 ? 0 : more & 0x0f;
  at += 2;
  const count = version < 2 ? view.getUint16(at) : view.getUint32(at);
  at += version < 2 ? 2 : 4;
  for (let item = 0; item < count; item++) {
    const id = version < 2 ? view.getUint16(at) : view.getUint32(at);
    at += version < 2 ? 2 : 4;
    const method = version === 0 ? 0 : view.getUint16(at) & 0x0f;
    if (version !== 0) at += 2;
    at += 2; // data reference index
    const base = readSized(view, at, baseSize);
    at += baseSize;
    const extents = view.getUint16(at);
    at += 2;
    for (let e = 0; e < extents; e++) {
      at += indexSize;
      const offset = readSized(view, at, offsetSize);
      at += offsetSize;
      const length = readSized(view, at, lengthSize);
      at += lengthSize;
      if (!wanted.has(id)) continue;
      const origin = method === 0 ? 0 : method === 1 && idat !== undefined ? idat.start : undefined;
      if (origin === undefined) continue;
      const from = origin + base + offset;
      const to = length === 0 ? (method === 1 && idat !== undefined ? idat.end : bytes.length) : from + length;
      if (from < 0 || to > bytes.length || from > to) throw new Error('an item runs past the end');
      out.fill(0, from, to);
      stripped = true;
    }
  }
  return stripped ? { bytes: out, stripped } : { bytes, stripped: false };
}
