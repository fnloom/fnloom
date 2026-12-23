/**
 * Page pictures read out of a pdf (`pdf-pages.ts`): a scan's pages are pictures with no text, and the only way to
 * know what they say is to look at them.
 */
import { deflateSync, inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { encodePng, pdfPictures } from './pdf-pages.ts';
import { bytes, madePdf } from './testing.ts';

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);

/** A PNG's width, height, bit depth, colour type and its rows' samples (each led by its filter byte). */
function readPng(png: Uint8Array): { width: number; height: number; bits: number; colorType: number; rows: Uint8Array } {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  let at = 8;
  let header = { width: 0, height: 0, bits: 0, colorType: 0 };
  const data: Uint8Array[] = [];
  while (at < png.length) {
    const length = view.getUint32(at);
    const type = Buffer.from(png.subarray(at + 4, at + 8)).toString('latin1');
    const body = png.subarray(at + 8, at + 8 + length);
    if (type === 'IHDR') { header = { width: view.getUint32(at + 8), height: view.getUint32(at + 12), bits: body[8] ?? 0, colorType: body[9] ?? 0 }; }
    if (type === 'IDAT') { data.push(body); }
    at += 12 + length;
  }
  return { ...header, rows: new Uint8Array(inflateSync(Buffer.concat(data))) };
}

describe('the pictures a pdf\'s pages are', () => {
  it('reads each page\'s picture in page order: a JPEG as it is, a bitmap as a PNG', () => {
    const grey = new Uint8Array([0, 64, 128, 255]);
    const pdf = madePdf([
      { kind: 'jpeg', width: 300, height: 400, bytes: JPEG },
      { kind: 'bitmap', width: 2, height: 2, channels: 1, samples: grey },
      { kind: 'text', text: 'A page of real text' },
    ]);
    const pictures = pdfPictures(pdf);
    expect(pictures.pages).toBe(3);
    expect(pictures.images[0]).toMatchObject({ page: 1, mime: 'image/jpeg', width: 300, height: 400 });
    expect([...(pictures.images[0]?.bytes ?? [])]).toEqual([...JPEG]);
    const second = pictures.images[1];
    expect(second).toMatchObject({ page: 2, mime: 'image/png', width: 2, height: 2 });
    const png = readPng(second?.bytes ?? new Uint8Array());
    expect(png).toMatchObject({ width: 2, height: 2, bits: 8, colorType: 0 });
    expect([...png.rows]).toEqual([0, 0, 64, 0, 128, 255]);
    // a page of text has no picture
    expect(pictures.images[2]).toBeUndefined();
  });

  it('lays a picture\'s soft mask over white, as a scan printed to pdf has one', () => {
    const red = new Uint8Array([255, 0, 0, 255, 0, 0]);
    const pdf = madePdf([{ kind: 'bitmap', width: 2, height: 1, channels: 3, samples: red, alpha: new Uint8Array([255, 0]) }]);
    const png = readPng(pdfPictures(pdf).images[0]?.bytes ?? new Uint8Array());
    expect(png).toMatchObject({ width: 2, height: 1, colorType: 2 });
    // the first pixel is opaque red, the second fully see-through: white
    expect([...png.rows]).toEqual([0, 255, 0, 0, 255, 255, 255]);
  });

  it('has no pictures for what isn\'t a pdf it can read, and never throws', () => {
    expect(pdfPictures(bytes('not a pdf at all'))).toEqual({ pages: 0, images: [] });
    expect(pdfPictures(new Uint8Array())).toEqual({ pages: 0, images: [] });
    const cut = madePdf([{ kind: 'jpeg', width: 3, height: 3, bytes: JPEG }]).subarray(0, 120);
    expect(() => pdfPictures(cut)).not.toThrow();
  });

  /** A pdf from numbered objects as written: a dict's text, or a dict with its stream. */
  function rawPdf(objects: Record<number, string | { dict: string; stream: Uint8Array }>): Uint8Array {
    const parts: Buffer[] = [Buffer.from('%PDF-1.5\n% a comment line\n', 'latin1')];
    for (const [number, body] of Object.entries(objects)) {
      if (typeof body === 'string') { parts.push(Buffer.from(`${number} 0 obj\n${body}\nendobj\n`, 'latin1')); continue; }
      parts.push(Buffer.from(`${number} 0 obj\n${body.dict}\nstream\r\n`, 'latin1'), Buffer.from(body.stream), Buffer.from('\r\nendstream\nendobj\n', 'latin1'));
    }
    return new Uint8Array(Buffer.concat([...parts, Buffer.from('%%EOF\n', 'latin1')]));
  }
  /** Rows of samples, each led by its PNG filter type, deflated: what a pdf's `/Predictor 15` stream holds. */
  const predicted = (rows: ReadonlyArray<readonly number[]>) => new Uint8Array(deflateSync(Buffer.from(rows.flat())));
  const page = (resources: string) => `<< /Type /Page /Parent 2 0 R /Resources ${resources} /Contents 9 0 R >>`;
  const DRAW = { dict: '<< /Length 3 >>', stream: bytes('q Q') };

  it('undoes the PNG predictors a bitmap was written with: none, sub, up, average and paeth', () => {
    // a 2x5 grey picture whose plain rows are 10 20 / 30 40 / 50 60 / 70 80 / 90 100, each row filtered another way
    const rows = [[0, 10, 20], [1, 30, 10], [2, 20, 20], [3, 45, 15], [4, 20, 10]];
    const pdf = rawPdf({
      1: '<< /Type /Catalog /Pages 2 0 R >>', 2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: page('<< /XObject << /Im1 4 0 R >> >>'),
      4: { dict: `<< /Type /XObject /Subtype /Image /Width 2 /Height 5 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode /DecodeParms << /Predictor 15 /Columns 2 >> /Length 5 0 R >>`, stream: predicted(rows) },
      5: String(predicted(rows).length), 9: DRAW,
    });
    const png = readPng(pdfPictures(pdf).images[0]?.bytes ?? new Uint8Array());
    expect(png).toMatchObject({ width: 2, height: 5, colorType: 0 });
    expect([...png.rows]).toEqual([0, 10, 20, 0, 30, 40, 0, 50, 60, 0, 70, 80, 0, 90, 100]);
  });

  it('finds pages and pictures packed in an object stream, inside a form, under an ICC or calibrated colour space', () => {
    const image = (n: number, space: string) => ({ dict: `<< /Subtype /Image /Width 1 /Height 1 /ColorSpace ${space} /BitsPerComponent 8 /Length 1 >>`, stream: new Uint8Array([n]) });
    // the catalog, page tree and both pages live in a compressed object stream (`/Type /ObjStm`)
    const packed = ['<< /Type /Catalog /Pages 11 0 R >>', '<< /Type /Pages /Kids [12 0 R 13 0 R] /Resources << /XObject << /F 20 0 R >> >> >>', '<< /Type /Page /Contents 9 0 R >>', page('<< /XObject << /Im 22 0 R >> >>')];
    let offset = 0;
    const places: string[] = [];
    for (const [i, body] of packed.entries()) { places.push(`${String(10 + i)} ${String(offset)}`); offset += body.length + 1; }
    const head = `${places.join(' ')} `;
    const stream = new Uint8Array(deflateSync(Buffer.from(`${head}${packed.join('\n')}\n`, 'latin1')));
    const pdf = rawPdf({
      1: { dict: `<< /Type /ObjStm /N 4 /First ${String(head.length)} /Filter /FlateDecode /Length ${String(stream.length)} >>`, stream },
      9: DRAW,
      // a form drawn on the first page (through the inherited resources), holding the picture
      20: { dict: '<< /Subtype /Form /Resources << /XObject << /Im 21 0 R >> >> /Length 3 >>', stream: bytes('q Q') },
      21: image(200, '[/ICCBased 23 0 R]'),
      22: image(7, '[/CalGray << /WhitePoint [0.95 1 1.09] >>]'),
      23: { dict: '<< /N 1 /Length 0 >>', stream: new Uint8Array() },
    });
    const pictures = pdfPictures(pdf);
    expect(pictures.pages).toBe(2);
    expect(pictures.images.map((one) => one?.page)).toEqual([1, 2]);
    expect([...readPng(pictures.images[0]?.bytes ?? new Uint8Array()).rows]).toEqual([0, 200]);
    expect([...readPng(pictures.images[1]?.bytes ?? new Uint8Array()).rows]).toEqual([0, 7]);
  });

  it('reads 1-bit pictures, takes the page objects in file order without a page tree, and skips what it can\'t draw', () => {
    const pdf = rawPdf({
      // no catalog: the pages are found by their type
      3: page('<< /XObject << /Im 4 0 R /Mask 5 0 R /Lzw 6 0 R /Cmyk 7 0 R /Gone 99 0 R >> >>'),
      4: { dict: '<< /Subtype /Image /Width 8 /Height 1 /ColorSpace /G /BitsPerComponent 1 /Length 1 >>', stream: new Uint8Array([0b10100101]) },
      // a stencil mask, a filter it doesn't read, a colour space a PNG can't hold: never drawn, though larger
      5: { dict: '<< /Subtype /Image /Width 90 /Height 90 /ImageMask true /BitsPerComponent 1 /Length 1 >>', stream: new Uint8Array([0]) },
      6: { dict: '<< /Subtype /Image /Width 80 /Height 80 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /LZWDecode /Length 1 >>', stream: new Uint8Array([0]) },
      7: { dict: '<< /Subtype /Image /Width 70 /Height 70 /ColorSpace /DeviceCMYK /BitsPerComponent 8 /Filter [/DCTDecode] /Length 2 >>', stream: new Uint8Array([0xff, 0xd8]) },
      9: '<< /Note (a string with \\) and (nested) parens) /Id <48656c6c6f> /On true /Off false /None null /Num -1.5 >>',
    });
    const pictures = pdfPictures(pdf);
    expect(pictures.pages).toBe(1);
    expect(pictures.images).toHaveLength(1);
    const png = readPng(pictures.images[0]?.bytes ?? new Uint8Array());
    expect(png).toMatchObject({ width: 8, height: 1, bits: 1, colorType: 0 });
    expect([...png.rows]).toEqual([0, 0b10100101]);
  });

  it('reads object streams written plainly or with a predictor, keeps the first of two copies of an object, and passes over those it can\'t read', () => {
    const plainObjects = ['<< /Type /Catalog /Pages 11 0 R >>', '<< /Type /Pages /Kids [12 0 R] /Count 1 >>', page('<< /XObject << /Im 4 0 R >> >>'), '<< /Subtype /Form >>'];
    // where each packed object starts, after the head
    const offsets: number[] = [];
    let at = 0;
    for (const body of plainObjects) { offsets.push(at); at += body.length + 1; }
    const head = `10 ${String(offsets[0])} 11 ${String(offsets[1])} 12 ${String(offsets[2])} 4 ${String(offsets[3])} `;
    const plain = bytes(`${head}${plainObjects.join('\n')}\n`);
    // the picture's colour space lives in a stream whose rows were written with a PNG predictor
    const spaced = '40 0 /DeviceGray';
    const withPredictor = predicted([[0, ...Buffer.from(spaced, 'latin1')]]);
    const packed = (n: number, first: number, more: string, stream: Uint8Array) => ({ dict: `<< /Type /ObjStm /N ${String(n)} /First ${String(first)} ${more} /Length ${String(stream.length)} >>`, stream });
    const pdf = rawPdf({
      1: packed(4, head.length, '', plain),
      2: packed(1, 5, `/Filter /FlateDecode /DecodeParms << /Predictor 12 /Columns ${String(spaced.length)} >>`, withPredictor),
      // a filter it doesn't read, a stream that isn't deflated, no count, and a head that isn't numbers
      3: packed(1, 5, '/Filter /LZWDecode', bytes('50 0 /DeviceRGB')),
      5: packed(1, 5, '/Filter /FlateDecode', bytes('not deflated')),
      6: { dict: '<< /Type /ObjStm /First 5 /Length 15 >>', stream: bytes('52 0 /DeviceRGB') },
      7: packed(1, 5, '', bytes('x y /DeviceRGB')),
      4: { dict: '<< /Subtype /Image /Width 1 /Height 1 /ColorSpace 40 0 R /BitsPerComponent 8 /Length 1 >>', stream: new Uint8Array([99]) },
      9: DRAW,
    });
    const pictures = pdfPictures(pdf);
    expect(pictures.pages).toBe(1);
    expect([...readPng(pictures.images[0]?.bytes ?? new Uint8Array()).rows]).toEqual([0, 99]);
  });

  it('passes over pictures it can\'t decode for a smaller one it can, reading past comments, and never throws on a cut file', () => {
    const grey = (size: number, more: string, stream: Uint8Array) => ({ dict: `<< /Subtype /Image /Width ${String(size)} /Height ${String(size)} /ColorSpace /DeviceGray ${more} /Length ${String(stream.length)} >>`, stream });
    const pdf = rawPdf({
      1: '<< /Type /Catalog % the catalog\n /Pages 2 0 R >>', 2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: page('<< /XObject << /Broken 4 0 R /Deep 5 0 R /Odd 6 0 R /Short 7 0 R /Plain 8 0 R >> >>'),
      // deflate that isn't, 16 bits a sample, a predictor row type that doesn't exist, too few samples
      4: grey(50, '/BitsPerComponent 8 /Filter /FlateDecode', bytes('not deflated at all')),
      5: grey(40, '/BitsPerComponent 16', new Uint8Array(40 * 40 * 2)),
      6: grey(30, '/BitsPerComponent 8 /Filter /FlateDecode /DecodeParms << /Predictor 15 /Columns 30 >>', predicted(Array.from({ length: 30 }, () => [7, ...new Array<number>(30).fill(1)]))),
      7: grey(20, '/BitsPerComponent 8', new Uint8Array(10)),
      8: grey(1, '/BitsPerComponent 8', new Uint8Array([42])),
      9: DRAW,
      // an object with nothing in it, one whose dict has a number for a key, and one whose array and dict are cut
      20: 'endobj',
      21: '<< 5 6 >>',
      22: '<< /A [1 2 endobj',
      23: '<< /B endobj',
    });
    const pictures = pdfPictures(pdf);
    expect(pictures.images.map((one) => one === undefined ? undefined : { width: one.width, height: one.height })).toEqual([{ width: 1, height: 1 }]);
    expect([...readPng(pictures.images[0]?.bytes ?? new Uint8Array()).rows]).toEqual([0, 42]);
    // the file ends in the middle of an array, a dict and a string
    for (const tail of ['5 0 obj\n[1 2', '5 0 obj\n<< /A 1', '5 0 obj\n(open']) {
      const cut = new Uint8Array(Buffer.concat([Buffer.from(pdf), Buffer.from(tail, 'latin1')]));
      expect(pdfPictures(cut).images).toHaveLength(1);
    }
  });

  it('unpacks a picture to its own size and no further, and takes the padding a writer leaves behind its rows', () => {
    const grey = (more: number) => ({ stream: new Uint8Array(deflateSync(Buffer.alloc(100 + more, 7))) });
    const pictureOf = (stream: Uint8Array) => pdfPictures(rawPdf({
      1: '<< /Type /Catalog /Pages 2 0 R >>', 2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 3: page('<< /XObject << /Im 4 0 R >> >>'),
      4: { dict: `<< /Subtype /Image /Width 10 /Height 10 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode /Length ${String(stream.length)} >>`, stream },
      9: DRAW,
    })).images[0];
    expect(pictureOf(grey(0).stream)).toMatchObject({ width: 10, height: 10 });
    expect(pictureOf(grey(1_000).stream)).toMatchObject({ width: 10, height: 10 });
    expect(pictureOf(grey(1_000_000).stream)).toBeUndefined();
  });

  it('passes over a table of objects that unpacks past its limit', () => {
    const objects = '40 0 /DeviceGray ';
    const tableOf = (padding: number) => {
      const stream = new Uint8Array(deflateSync(Buffer.concat([Buffer.from(objects, 'latin1'), Buffer.alloc(padding, 0x20)])));
      return pdfPictures(rawPdf({
        8: { dict: `<< /Type /ObjStm /N 1 /First 5 /Filter /FlateDecode /Length ${String(stream.length)} >>`, stream },
        1: '<< /Type /Catalog /Pages 2 0 R >>', 2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 3: page('<< /XObject << /Im 4 0 R >> >>'), 9: DRAW,
        // its colour space is only in the table
        4: { dict: '<< /Subtype /Image /Width 1 /Height 1 /ColorSpace 40 0 R /BitsPerComponent 8 /Length 1 >>', stream: new Uint8Array([9]) },
      }));
    };
    expect(tableOf(0).images[0]).toMatchObject({ width: 1, height: 1 });
    expect(tableOf(65 * 1024 * 1024).images[0]).toBeUndefined();
  });

  it('writes a PNG of grey or RGB rows', () => {
    const png = readPng(encodePng(new Uint8Array([1, 2, 3, 4, 5, 6]), 1, 2, 3, 8, 2));
    expect(png).toMatchObject({ width: 1, height: 2, bits: 8, colorType: 2 });
    expect([...png.rows]).toEqual([0, 1, 2, 3, 0, 4, 5, 6]);
  });
});
