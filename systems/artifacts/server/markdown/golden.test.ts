/**
 * Documents that use only plain Markdown and the five first front matter keys export exactly as they did before the
 * richer format: the goldens in `golden/` were written by the code before it (Typst source, which PDF and PNG are
 * compiled from, HTML, and every part of the Word file), and a deck's slides, which share the parser and the writers.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { strFromU8, unzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { deckHtml } from '../deck/html.ts';
import { makeSlides } from '../deck/make.ts';
import { deckOutline, deckText, parseDeck } from '../deck/parse.ts';
import { slideMarkup } from '../deck/typst.ts';
import { searchText } from '../impl.ts';
import { mathKey, toDocx, type DocxPicture } from './docx.ts';
import { toHtml } from './html.ts';
import { outline } from './ops.ts';
import { parseDoc } from './parse.ts';
import { toTypst } from './typst.ts';

const FOLDER = join(import.meta.dirname, 'golden');
const read = (name: string) => readFileSync(join(FOLDER, name), 'utf8').replace(/\r\n/g, '\n');
const golden = (name: string) => join(FOLDER, name);
/** One pixel. */
const PIXEL = new Uint8Array(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
const IMAGE = 'hub://resources/a.png';

/** A Word file as text: every part by name, without its times and the random ids links and pictures get. */
export function docxText(bytes: Uint8Array): string {
  const parts = unzipSync(bytes);
  const ids = new Map<string, string>();
  return Object.keys(parts).filter((name) => !name.startsWith('word/media/')).sort().map((name) => {
    const text = strFromU8(parts[name] ?? new Uint8Array())
      .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, 'TIME')
      .replace(/(rId)([\w-]{10,})/g, (_all, lead: string, id: string) => { if (!ids.has(id)) { ids.set(id, `${lead}~${String(ids.size + 1)}`); } return ids.get(id) ?? ''; })
      .replace(/media\/[\w-]+\./g, 'media/PICTURE.')
      .replace(/(<w:p>|<w:p |<w:tbl>|<w:style |<w:sectPr)/g, '\n$1');
    return `=== ${name}\n${text}\n`;
  }).join('\n');
}

describe('documents without new syntax', () => {
  for (const name of ['plain', 'classic', 'modern']) {
    const source = read(`${name}.md`);
    const doc = parseDoc(source);
    const offsets = doc.tree.children.filter((node) => node.type === 'code' && (node.lang === 'mermaid' || node.lang === 'widget')).map((node) => node.position?.start.offset ?? 0);
    const [diagram = -1, widget = -2] = offsets;

    it(`${name}: the same Typst (PDF and PNG)`, async () => {
      const typst = toTypst(doc.tree, doc.front, {
        fences: new Map([[diagram, { name: 'f/d.svg', width: 300, height: 100, caption: 'Drawn' }], [widget, { problem: 'no widgets' }]]),
        images: new Map([[IMAGE, { name: 'f/a.png', width: 100, height: 50 }]]),
      });
      await expect(typst.source).toMatchFileSnapshot(golden(`${name}.typ`));
    });

    it(`${name}: the same HTML`, async () => {
      const html = toHtml(doc.tree, doc.front, doc.front.title ?? 'T', {
        fences: new Map([[diagram, { svg: '<svg></svg>', caption: 'Drawn' }], [widget, { problem: 'no widgets' }]]),
        images: new Map([[IMAGE, { dataUrl: 'data:image/png;base64,AA' }]]),
      });
      await expect(html).toMatchFileSnapshot(golden(`${name}.html`));
    });

    it(`${name}: the same Word file`, async () => {
      const picture: DocxPicture = { bytes: PIXEL, type: 'png', width: 1400, height: 800, caption: 'Drawn' };
      const docx = await toDocx(doc.tree, doc.front, doc.front.title ?? 'T', {
        fences: new Map<number, DocxPicture>([[diagram, picture], [widget, { problem: 'no widgets' }]]),
        images: new Map([[IMAGE, picture]]), maths: new Map([[mathKey('x^2:y', false), picture]]),
      });
      await expect(docxText(docx)).toMatchFileSnapshot(golden(`${name}.docx.txt`));
    });

    it(`${name}: the same outline and search text`, async () => {
      await expect(`${JSON.stringify(outline(source), null, 1)}\n${searchText('document', source)}\n`).toMatchFileSnapshot(golden(`${name}.outline.txt`));
    });
  }

  it('a deck\'s slides read no directives', async () => {
    const deck = parseDeck(read('deck.md'));
    const nothing = () => Promise.resolve({ problem: 'nothing here' });
    const made = await makeSlides(deck.front, deck.slides, { browserMermaid: () => Promise.resolve(undefined), widget: nothing, resource: nothing });
    const typst = made.map((one) => slideMarkup(one.slide, one.design, deck.front, { fences: new Map(), images: new Map() }, []));
    await expect(`${JSON.stringify(deckOutline(read('deck.md')), null, 1)}\n${deckText(read('deck.md'))}\n${typst.join('\n')}\n${deckHtml(deck.front, 'T', made)}`).toMatchFileSnapshot(golden('deck.txt'));
  });
});
