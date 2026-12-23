/**
 * A scanned page's picture made small enough to send to a model: a system's message to the hub may be 4 MB in all, and a
 * page scanned in colour is often more. It is drawn again by resvg, no wider than text needs to be read, in sixteen
 * greys, which a page of words loses nothing by and which holds its size down whatever is on it.
 */
import { crc32, deflateSync } from 'node:zlib';

/** The width a page is drawn at: a line of small print on A4 stays about 20 pixels high. */
const WIDTH = 1_600;
/** The tallest it may be for its width (a strip of a page, or a till roll). */
const TALL = 3;

/** A PNG's or JPEG's size by its header, or undefined for anything else. */
export function pictureSize(bytes: Uint8Array): { width: number; height: number } | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length > 24 && view.getUint32(0) === 0x89504e47) { return { width: view.getUint32(16), height: view.getUint32(20) }; }
  if (bytes.length < 4 || view.getUint16(0) !== 0xffd8) { return undefined; }
  for (let at = 2; at + 9 < bytes.length;) {
    if (bytes[at] !== 0xff) { return undefined; }
    const marker = bytes[at + 1] ?? 0;
    if (marker === 0xff) { at += 1; continue; }
    // a start of frame, but for the three markers among them that aren't one
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) { return { width: view.getUint16(at + 7), height: view.getUint16(at + 5) }; }
    at += 2 + view.getUint16(at + 2);
  }
  return undefined;
}

/** A page's picture as a grey PNG a model can read; undefined for a picture that can't be drawn. */
export async function smallPageHere(bytes: Uint8Array): Promise<Uint8Array | undefined> {
  const size = pictureSize(bytes);
  if (size === undefined || size.width === 0 || size.height === 0) { return undefined; }
  const mime = bytes[0] === 0xff ? 'image/jpeg' : 'image/png';
  const scale = Math.min(1, WIDTH / size.width, (WIDTH * TALL) / size.height);
  const [width, height] = [Math.max(1, Math.round(size.width * scale)), Math.max(1, Math.round(size.height * scale))];
  // loaded here, so the process that reads a file doesn't load it for nothing
  const { Resvg } = await import('@resvg/resvg-js');
  const drawn = new Resvg(`<svg xmlns="http://www.w3.org/2000/svg" width="${String(width)}" height="${String(height)}"><image width="${String(width)}" height="${String(height)}" preserveAspectRatio="none" href="data:${mime};base64,${Buffer.from(bytes).toString('base64')}"/></svg>`, { font: { loadSystemFonts: false }, background: '#ffffff' }).render();
  const { pixels } = drawn;
  const row = Math.ceil(drawn.width / 2) + 1;
  const lines = new Uint8Array(row * drawn.height);
  for (let y = 0; y < drawn.height; y += 1) {
    for (let x = 0; x < drawn.width; x += 1) {
      const at = (y * drawn.width + x) * 4;
      const grey = ((pixels[at] ?? 0) * 77 + (pixels[at + 1] ?? 0) * 150 + (pixels[at + 2] ?? 0) * 29) >> 8;
      const level = Math.min(15, (grey + 8) >> 4);
      const byte = y * row + 1 + (x >> 1);
      lines[byte] = (lines[byte] ?? 0) | (x % 2 === 0 ? level << 4 : level);
    }
  }
  return greyPng(drawn.width, drawn.height, lines);
}

/** Lines of four-bit greys, each after its filter byte, as a PNG. */
function greyPng(width: number, height: number, lines: Uint8Array): Uint8Array {
  const chunk = (type: string, data: Uint8Array): Buffer => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const [length, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
    length.writeUInt32BE(data.length);
    sum.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, sum]);
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head[8] = 4;
  return new Uint8Array(Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', head), chunk('IDAT', deflateSync(lines)), chunk('IEND', new Uint8Array())]));
}
