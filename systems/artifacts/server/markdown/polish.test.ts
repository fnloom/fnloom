/**
 * What an export must get right around its blocks: a title on the page of what it is over, callouts apart in Word,
 * numbers in Word's contents list, one colour for a formula in every format, alt text, and code in the PDF's colours.
 */
import { createDocumentRegistry } from '@fnloom/sdk/server/documents';
import { strFromU8, unzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { coloredCode } from '../pipeline.ts';
import { colorCodeHere, compileTypstHere } from '../render/typst.ts';
import { toDocx } from './docx.ts';
import { toHtml, toLiveHtml } from './html.ts';
import { ommlOf } from './omml.ts';
import { parseDoc } from './parse.ts';
import { typstMaths } from './typst-maths.ts';
import { toTypst } from './typst.ts';

const PIXEL = new Uint8Array(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
const NONE = { fences: new Map<number, never>(), images: new Map<string, never>() };
async function wordOf(source: string): Promise<string> {
  const doc = parseDoc(source);
  const images = new Map([['hub://p.png', { bytes: PIXEL, type: 'png' as const, width: 100, height: 50 }]]);
  return strFromU8(unzipSync(await toDocx(doc.tree, doc.front, 'T', { ...NONE, images, maths: new Map() }))['word/document.xml'] ?? new Uint8Array());
}

describe('in a PDF', { timeout: 60_000 }, () => {
  const registry = createDocumentRegistry();
  const LONG = `BODY ${'words that go on and on in the body of it '.repeat(8)}`;
  it.each([['a callout', `> [!note] TITLE\n> ${LONG}`], ['a box', `:::box[TITLE]\n${LONG}\n:::`], ['a table', ':::table{caption="TITLE"}\n| BODY |\n|--|\n| a |\n:::'], ['a section', `## TITLE\n\n${LONG}`]])('the title of %s is never on the page before it', async (_name, block) => {
    const starts = new Set<number>();
    for (let space = 55; space <= 64; space += 1) {
      const doc = parseDoc(`---\npaper: a4\n---\n\nTop.\n\n::space{size=${String(space)}em}\n\n${block}\n`);
      const { pdf } = compileTypstHere(toTypst(doc.tree, doc.front, NONE).source);
      const made = await registry.convertSource({ location: 'a.pdf', name: 'a.pdf', type: 'pdf', input: pdf });
      const pages = made?.kind === 'pages' ? made.pages : [];
      const pageOf = (words: string) => pages.findIndex((page) => page.includes(words));
      expect([space, pageOf('TITLE')]).toEqual([space, pageOf('BODY')]);
      starts.add(pageOf('TITLE'));
    }
    // the sweep went over a page's end
    expect([...starts].sort()).toEqual([0, 1]);
  });
});

describe('in Word', () => {
  it('two callouts in a row are parted, and nothing else is', async () => {
    const gaps = async (source: string) => [...(await wordOf(source)).matchAll(/<w:p><w:pPr><w:spacing w:after="0" w:before="0" w:line="20" w:lineRule="exact"\/><\/w:pPr><\/w:p>/g)].length;
    expect(await gaps('> [!note] A\n> a\n\n> [!note] B\n> b\n\n> [!tip] C\n> c\n')).toBe(2);
    expect(await gaps('> [!note] A\n> a\n\nBetween.\n\n> [!note] B\n> b\n')).toBe(0);
    expect(await gaps(':::center\n> [!note] A\n> a\n\n> [!note] B\n> b\n:::\n')).toBe(1);
  });

  it('the contents list has the headings\' numbers, each leading to its heading', async () => {
    const body = await wordOf('---\nnumbered: true\ntoc: {depth: 2}\n---\n\n# One\n\n## Part\n\n### Deep\n\n# Left out {.unnumbered}\n');
    const list = /<w:sdt>[\s\S]*<\/w:sdt>/.exec(body)?.[0] ?? '';
    expect(list).toContain('w:dirty="true"');
    expect(list).toContain('TOC \\h \\o &quot;1-2&quot;');
    expect([...list.matchAll(/w:anchor="(_Toc\d+)"><w:r><w:t xml:space="preserve">([^<]*)</g)].map((match) => [match[1], match[2]])).toEqual([['_Toc1', '1 One'], ['_Toc2', '1.1 Part'], ['_Toc4', 'Left out']]);
    for (const name of ['_Toc1', '_Toc2', '_Toc4']) { expect(body.match(new RegExp(`w:name="${name}"`, 'g'))).toHaveLength(1); }
  });

  it('a picture has its alt text, with or without attributes', async () => {
    const body = await wordOf('![A plan](hub://p.png)\n\nIn ![a "line"](hub://p.png) of text.\n');
    expect([...body.matchAll(/<wp:docPr [^>]*descr="([^"]*)"/g)].map((match) => match[1])).toEqual(['A plan', 'a &quot;line&quot;']);
  });
});

describe('a colour in a formula', () => {
  it('before a group is that group\'s alone, in every format', () => {
    const word = ommlOf('\\color{red}{x} + y', true);
    expect('omml' in word ? word.omml.match(/w:val="FF0000"/g) : word.problem).toHaveLength(1);
    const doc = parseDoc('$\\color{red}{x} + y$\n');
    expect(toHtml(doc.tree, doc.front, 'T', NONE)).toMatch(/<mstyle mathcolor="red"><mi>x<\/mi><\/mstyle><mo>\+<\/mo>/);
    expect(typstMaths('\\color{red}{x} + y')).toEqual({ typst: '#text(fill: red)[$x$] + y' });
  });

  it('else goes on to the end of its group, cell or bracket', () => {
    expect(typstMaths('a + {\\color{blue} x \\rightarrow y} + z')).toEqual({ typst: 'a + #text(fill: blue)[$x -> y$] + z' });
    expect(typstMaths('\\left( \\color{red} x \\right) + 1')).toEqual({ typst: '(#text(fill: red)[$x$]) + 1' });
    expect(typstMaths('\\begin{aligned} \\color{red} a &= b \\\\ c &= d \\end{aligned}')).toEqual({ typst: '#text(fill: red)[$a$] &= b \\ c &= d' });
  });
});

describe('code', { timeout: 60_000 }, () => {
  const CODE = '// a "note" \\ and\r\nconst a = "<b>";\n\n\tif (a) { f(é, 1.5); }';
  it('is coloured without a letter changed', () => {
    const text = CODE.replace(/\r/g, '');
    const [known = [], unknown = [], empty = []] = colorCodeHere([{ lang: 'ts', text }, { lang: 'no"such', text }, { lang: 'ts', text: '' }]);
    expect(known.map((piece) => piece.text).join('')).toBe(text);
    expect(new Set(known.map((piece) => piece.color)).size).toBeGreaterThan(3);
    expect(unknown).toEqual([{ text }]);
    expect(empty).toEqual([]);
  });

  it('has its colours in the HTML file, and as tints the View can lighten in the dark; escaped all the same', async () => {
    const doc = parseDoc('```ts\nconst a = "<script>";\n```\n\n```\nplain\n```\n');
    const code = await coloredCode(doc);
    const file = toHtml(doc.tree, doc.front, 'T', { ...NONE, code });
    expect(file).toMatch(/<code class="language-ts"><span style="color: #[0-9a-f]{6}">const <\/span>a /);
    expect(file).toContain('&lt;script&gt;');
    expect(file).toContain('<code>plain</code>');
    expect(toLiveHtml(doc.tree, doc.front, 'T', code).html).toMatch(/<span class="tint" style="--x: #[0-9a-f]{6}">const <\/span>/);
  });

  it('is plain past the most that is coloured', async () => {
    expect((await coloredCode(parseDoc(`\`\`\`ts\n${'const a = 1;\n'.repeat(6_000)}\`\`\`\n`))).size).toBe(0);
  });
});
