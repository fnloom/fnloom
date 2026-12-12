/**
 * Picture metadata stripping, the less common layouts: JPEG fill bytes and length-less markers, little-endian and
 * unreadable Exif, a clean WebP, and HEIF files with 64-bit and to-the-end boxes, later `iloc` versions with items
 * stored in `idat`, base offsets and index fields, old item-info entries, and layouts it can't follow.
 */
import { describe, expect, it } from 'vitest';
import { stripImageMetadata } from './image-privacy.ts';

const text = (value: string): number[] => [...new TextEncoder().encode(value)];
const u16 = (n: number): number[] => [(n >> 8) & 0xff, n & 0xff];
const u16le = (n: number): number[] => [n & 0xff, (n >> 8) & 0xff];
const u32 = (n: number): number[] => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
const u32le = (n: number): number[] => [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff];
const u64 = (n: number): number[] => [0, 0, 0, 0, ...u32(n)];
const sized = (n: number, size: number): number[] => (size === 0 ? [] : size === 4 ? u32(n) : size === 8 ? u64(n) : u16(n));
const has = (bytes: Uint8Array, needle: string): boolean => Buffer.from(bytes).includes(Buffer.from(needle));
const segment = (marker: number, payload: number[]): number[] => [0xff, marker, ...u16(payload.length + 2), ...payload];

describe('JPEG layouts', () => {
  it('copies fill bytes and length-less markers, and keeps a little-endian orientation (rebuilt big-endian)', () => {
    // little-endian TIFF: IFD0 at 8 with one orientation entry (3: upside down)
    const exif = [...text('Exif\0\0'), ...text('II'), 0x2a, 0, ...u32le(8), ...u16le(1), ...u16le(0x0112), ...u16le(3), ...u32le(1), ...u16le(3), 0, 0, ...u32le(0), ...text('GPSPLACE')];
    const original = new Uint8Array([0xff, 0xd8, 0xff, 0xff, 0x01, 0xff, 0xd0, ...segment(0xe1, exif), 0xff, 0xd9]);
    const { bytes, stripped } = stripImageMetadata(original);
    expect(stripped).toBe(true);
    expect(has(bytes, 'GPSPLACE')).toBe(false);
    // the fill byte and the two length-less markers stay where they were
    expect([...bytes.subarray(0, 7)]).toEqual([0xff, 0xd8, 0xff, 0xff, 0x01, 0xff, 0xd0]);
    const at = Buffer.from(bytes).indexOf('Exif') + 6;
    expect(Buffer.from(bytes).subarray(at, at + 2).toString()).toBe('MM');
    expect(Buffer.from(bytes).readUInt16BE(at + 18)).toBe(3);
    expect([...bytes.subarray(-2)]).toEqual([0xff, 0xd9]);
  });

  it('drops an Exif segment it can\'t read the byte order of, and one with an orientation out of range', () => {
    for (const exif of [
      [...text('Exif\0\0'), ...text('XX'), 0, 0x2a, ...u32(8)],
      [...text('Exif\0\0'), ...text('MM'), 0, 0x2a, ...u32(8), ...u16(1), ...u16(0x0112), ...u16(3), ...u32(1), ...u16(9), 0, 0, ...u32(0)],
    ]) {
      const { bytes, stripped } = stripImageMetadata(new Uint8Array([0xff, 0xd8, ...segment(0xe1, exif), 0xff, 0xd9]));
      expect(stripped).toBe(true);
      expect([...bytes]).toEqual([0xff, 0xd8, 0xff, 0xd9]);
    }
  });

  it('keeps a JPEG with no metadata as it was, and passes on one whose segments break off', () => {
    const plain = new Uint8Array([0xff, 0xd8, ...segment(0xdb, [1, 2]), 0xff, 0xd9]);
    expect(stripImageMetadata(plain)).toEqual({ bytes: plain, stripped: false });
    const odd = new Uint8Array([0xff, 0xd8, 0x00, 0x11, 0x22, 0x33]);
    expect(stripImageMetadata(odd)).toEqual({ bytes: odd, stripped: false });
  });
});

describe('PNG and WebP', () => {
  it('keeps a WebP with nothing to take out byte for byte, and passes on a broken one', () => {
    const chunk = [...text('VP8L'), ...u32le(3), 1, 2, 3, 0];
    const clean = new Uint8Array([...text('RIFF'), ...u32le(chunk.length + 4), ...text('WEBP'), ...chunk]);
    expect(stripImageMetadata(clean)).toEqual({ bytes: clean, stripped: false });
    const broken = new Uint8Array([...text('RIFF'), ...u32le(40), ...text('WEBP'), ...text('EXIF'), ...u32le(99), 1]);
    expect(stripImageMetadata(broken)).toEqual({ bytes: broken, stripped: false });
  });

  it('passes on a PNG whose chunk runs past the end', () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...u32(50), ...text('tEXt'), 1, 2, 3, 4]);
    expect(stripImageMetadata(png)).toEqual({ bytes: png, stripped: false });
  });
});

// ─── HEIF builders ────────────────────────────────────────────────────────────

const box = (type: string, body: number[]): number[] => [...u32(body.length + 8), ...text(type), ...body];
const full = (type: string, version: number, body: number[]): number[] => box(type, [version, 0, 0, 0, ...body]);
const FTYP = box('ftyp', [...text('heic'), 0, 0, 0, 0, ...text('mif1heic')]);

interface Item { readonly id: number; readonly method: number; readonly base: number; readonly extents: ReadonlyArray<{ offset: number; length: number }> }
interface Layout {
  readonly version: number;
  readonly offsetSize: number;
  readonly lengthSize: number;
  readonly baseSize: number;
  readonly indexSize: number;
  readonly items: readonly Item[];
}

function iloc(layout: Layout): number[] {
  const { version } = layout;
  const body: number[] = [(layout.offsetSize << 4) | layout.lengthSize, (layout.baseSize << 4) | (version === 0 ? 0 : layout.indexSize)];
  body.push(...(version < 2 ? u16(layout.items.length) : u32(layout.items.length)));
  for (const item of layout.items) {
    body.push(...(version < 2 ? u16(item.id) : u32(item.id)));
    if (version !== 0) body.push(...u16(item.method));
    body.push(...u16(0), ...sized(item.base, layout.baseSize), ...u16(item.extents.length));
    for (const extent of item.extents) {
      if (version !== 0) body.push(...sized(0, layout.indexSize));
      body.push(...sized(extent.offset, layout.offsetSize), ...sized(extent.length, layout.lengthSize));
    }
  }
  return full('iloc', version, body);
}

/** An item-info entry: version 2 (16-bit id) or 3 (32-bit id); a version 1 one is skipped. */
const infe = (version: number, id: number, type: string, extra: number[] = []): number[] =>
  full('infe', version, version === 3 ? [...u32(id), 0, 0, ...text(type), ...extra] : [...u16(id), 0, 0, ...text(type), ...extra]);

const IINF = (entries: number[][], version = 0): number[] => full('iinf', version, [...(version === 0 ? u16(entries.length) : u32(entries.length)), ...entries.flat()]);

describe('HEIF layouts', () => {
  const exif = [0, 0, 0, 0, ...text('Exif\u0000\u0000GPSPLACE')];
  const xmp = text('<x:xmpmeta>GPSLatitude</x:xmpmeta>');

  it('zeroes items kept in idat (iloc version 1, 8-byte offsets, base offsets and index fields) and up to idat\'s end for a zero length', () => {
    const idatBody = [7, 7, ...exif, ...xmp];
    const layout: Layout = {
      version: 1, offsetSize: 8, lengthSize: 4, baseSize: 4, indexSize: 4,
      items: [
        { id: 1, method: 1, base: 2, extents: [{ offset: 0, length: exif.length }] },
        // the XMP item runs to idat's end
        { id: 2, method: 1, base: 0, extents: [{ offset: 2 + exif.length, length: 0 }] },
        // stored somewhere this can't reach (method 2): left alone
        { id: 3, method: 2, base: 0, extents: [{ offset: 0, length: 4 }] },
        // not metadata
        { id: 4, method: 1, base: 0, extents: [{ offset: 0, length: 2 }] },
      ],
    };
    const iinf = IINF([infe(2, 1, 'Exif'), infe(3, 2, 'mime', text('application/rdf+xml\u0000')), infe(2, 3, 'Exif'), infe(1, 5, 'Exif'), infe(2, 4, 'hvc1')], 1);
    const original = new Uint8Array([...FTYP, ...full('meta', 0, [...iinf, ...iloc(layout), ...box('idat', idatBody)])]);
    const { bytes, stripped } = stripImageMetadata(original);
    expect(stripped).toBe(true);
    expect(bytes.length).toBe(original.length);
    expect([has(bytes, 'GPSPLACE'), has(bytes, 'GPSLatitude')]).toEqual([false, false]);
    // the two bytes before the Exif item (item 4) stay
    const idatAt = Buffer.from(original).indexOf('idat') + 4;
    expect([...bytes.subarray(idatAt, idatAt + 2)]).toEqual([7, 7]);
    expect(bytes[bytes.length - 1]).toBe(0);
  });

  it('zeroes an item to the file\'s end (iloc version 2, file offsets, a 64-bit box and a to-the-end box)', () => {
    const layout = (at: number): Layout => ({ version: 2, offsetSize: 4, lengthSize: 0, baseSize: 0, indexSize: 0, items: [{ id: 70_000, method: 0, base: 0, extents: [{ offset: at, length: 0 }] }] });
    const meta = (at: number): number[] => full('meta', 0, [...IINF([infe(3, 70_000, 'Exif')]), ...iloc(layout(at))]);
    // a 64-bit sized free box, then the meta box, then a box whose size 0 means "to the end"
    const free = [...u32(1), ...text('free'), ...u64(20), 1, 2, 3, 4];
    const build = (at: number): number[] => [...FTYP, ...free, ...meta(at), ...u32(0), ...text('mdat'), ...exif];
    const at = build(0).length - exif.length;
    const original = new Uint8Array(build(at));
    const { bytes, stripped } = stripImageMetadata(original);
    expect(stripped).toBe(true);
    expect(has(bytes, 'GPSPLACE')).toBe(false);
    expect(Buffer.from(bytes.subarray(0, at))).toEqual(Buffer.from(original.subarray(0, at)));
  });

  it('keeps files with no meta, no item location, no metadata items, or metadata items it can\'t reach', () => {
    const noMeta = new Uint8Array([...FTYP, ...box('mdat', [1, 2])]);
    expect(stripImageMetadata(noMeta)).toEqual({ bytes: noMeta, stripped: false });
    const noIloc = new Uint8Array([...FTYP, ...full('meta', 0, IINF([infe(2, 1, 'Exif')]))]);
    expect(stripImageMetadata(noIloc)).toEqual({ bytes: noIloc, stripped: false });
    const plain: Layout = { version: 1, offsetSize: 4, lengthSize: 4, baseSize: 0, indexSize: 0, items: [{ id: 1, method: 1, base: 0, extents: [{ offset: 0, length: 1 }] }] };
    const noItems = new Uint8Array([...FTYP, ...full('meta', 0, [...IINF([infe(2, 1, 'hvc1'), infe(2, 2, 'mime', text('image/jpeg\u0000'))]), ...iloc(plain), ...box('idat', [1])])]);
    expect(stripImageMetadata(noItems)).toEqual({ bytes: noItems, stripped: false });
    // an Exif item in idat, but the file has no idat
    const unreachable = new Uint8Array([...FTYP, ...full('meta', 0, [...IINF([infe(2, 1, 'Exif')]), ...iloc(plain)])]);
    expect(stripImageMetadata(unreachable)).toEqual({ bytes: unreachable, stripped: false });
  });

  it('passes on files it can\'t follow: an odd field size, an item past the end, a box past its parent', () => {
    const odd: Layout = { version: 1, offsetSize: 2, lengthSize: 4, baseSize: 0, indexSize: 0, items: [{ id: 1, method: 1, base: 0, extents: [{ offset: 0, length: 1 }] }] };
    const oddSize = new Uint8Array([...FTYP, ...full('meta', 0, [...IINF([infe(2, 1, 'Exif')]), ...iloc(odd), ...box('idat', [1])])]);
    expect(stripImageMetadata(oddSize)).toEqual({ bytes: oddSize, stripped: false });
    const far: Layout = { version: 1, offsetSize: 4, lengthSize: 4, baseSize: 0, indexSize: 0, items: [{ id: 1, method: 1, base: 0, extents: [{ offset: 0, length: 500 }] }] };
    const past = new Uint8Array([...FTYP, ...full('meta', 0, [...IINF([infe(2, 1, 'Exif')]), ...iloc(far), ...box('idat', [1])])]);
    expect(stripImageMetadata(past)).toEqual({ bytes: past, stripped: false });
    const overrun = new Uint8Array([...FTYP, ...u32(400), ...text('meta'), 0, 0, 0, 0]);
    expect(stripImageMetadata(overrun)).toEqual({ bytes: overrun, stripped: false });
  });
});
