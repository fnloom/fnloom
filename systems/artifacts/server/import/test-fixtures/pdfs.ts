/**
 * PDFs written by hand for tests: the ones no program of ours makes, such as a font a file names but doesn't hold and
 * pictures in a scanner's own compressions. `scan.jp2` and `scan.g4` are one drawn picture (640 by 200, two lines of
 * words) as JPEG 2000 and as fax lines.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** A PDF of these objects (the first is the catalog), each its dictionary or its dictionary and stream. */
export function pdfOf(objects: ReadonlyArray<string | readonly [string, Uint8Array]>): Uint8Array {
  const parts: Uint8Array[] = [];
  const offsets: number[] = [];
  let size = 0;
  const put = (piece: string | Uint8Array) => { const bytes = typeof piece === 'string' ? Buffer.from(piece, 'latin1') : piece; parts.push(bytes); size += bytes.length; };
  put('%PDF-1.7\n');
  for (const [index, object] of objects.entries()) {
    offsets.push(size);
    put(`${String(index + 1)} 0 obj\n`);
    if (typeof object === 'string') { put(object); } else { put(object[0].replace(/>>$/, `/Length ${String(object[1].length)}>>`)); put('\nstream\n'); put(object[1]); put('\nendstream'); }
    put('\nendobj\n');
  }
  const xref = size;
  put(`xref\n0 ${String(objects.length + 1)}\n0000000000 65535 f \n${offsets.map((at) => `${String(at).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<</Size ${String(objects.length + 1)}/Root 1 0 R>>\nstartxref\n${String(xref)}\n%%EOF\n`);
  return new Uint8Array(Buffer.concat(parts));
}
const latin = (text: string) => Buffer.from(text, 'latin1');

/** One page of Japanese in a font the file only names, so its letters are known only by a character map it names. */
export function pdfWithNamedFont(text: string): Uint8Array {
  const codes = Array.from(text, (letter) => (letter.codePointAt(0) ?? 0).toString(16).padStart(4, '0')).join('');
  return pdfOf([
    '<</Type/Catalog/Pages 2 0 R>>', '<</Type/Pages/Kids[3 0 R]/Count 1>>',
    '<</Type/Page/Parent 2 0 R/MediaBox[0 0 595 842]/Resources<</Font<</F 5 0 R>>>>/Contents 4 0 R>>',
    ['<<>>', latin(`BT /F 14 Tf 72 700 Td <${codes}> Tj ET`)],
    '<</Type/Font/Subtype/Type0/BaseFont/Ryumin-Light/Encoding/UniJIS-UTF16-H/DescendantFonts[6 0 R]>>',
    '<</Type/Font/Subtype/CIDFontType0/BaseFont/Ryumin-Light/CIDSystemInfo<</Registry(Adobe)/Ordering(Japan1)/Supplement 4>>/FontDescriptor 7 0 R/DW 1000>>',
    '<</Type/FontDescriptor/FontName/Ryumin-Light/Flags 4/FontBBox[0 -200 1000 900]/ItalicAngle 0/Ascent 800/Descent -200/CapHeight 700/StemV 80>>',
  ]);
}

const file = (name: string) => new Uint8Array(readFileSync(join(import.meta.dirname, name)));

/** Fax lines as a JBIG2 picture: a page and one region coded the fax way. */
function jbig2(lines: Uint8Array): Uint8Array {
  const four = (value: number) => [value >>> 24 & 255, value >>> 16 & 255, value >>> 8 & 255, value & 255];
  const segment = (index: number, type: number, data: Uint8Array) => Buffer.concat([Buffer.from([...four(index), type, 0, 1, ...four(data.length)]), data]);
  const page = Buffer.from([...four(640), ...four(200), ...four(0), ...four(0), 0, 0, 0]);
  const region = Buffer.concat([Buffer.from([...four(640), ...four(200), ...four(0), ...four(0), 0, 1]), lines]);
  return new Uint8Array(Buffer.concat([segment(0, 48, page), segment(1, 38, region)]));
}

/** One page that is only a picture, kept the way a scanner keeps it. */
export function scannedPdf(kind: 'jpx' | 'fax' | 'jbig2'): Uint8Array {
  const [filter, bytes] = kind === 'jpx' ? ['/Filter/JPXDecode', file('scan.jp2')] as const
    : kind === 'fax' ? ['/Filter/CCITTFaxDecode/DecodeParms<</K -1/Columns 640/Rows 200>>', file('scan.g4')] as const
    : ['/Filter/JBIG2Decode', jbig2(file('scan.g4'))] as const;
  return pdfOf([
    '<</Type/Catalog/Pages 2 0 R>>', '<</Type/Pages/Kids[3 0 R]/Count 1>>',
    '<</Type/Page/Parent 2 0 R/MediaBox[0 0 640 200]/Resources<</XObject<</I 5 0 R>>>>/Contents 4 0 R>>',
    ['<<>>', latin('q 640 0 0 200 0 0 cm /I Do Q')],
    [`<</Type/XObject/Subtype/Image/Width 640/Height 200/ColorSpace/DeviceGray/BitsPerComponent ${kind === 'jpx' ? '8' : '1'}${filter}>>`, bytes],
  ]);
}
