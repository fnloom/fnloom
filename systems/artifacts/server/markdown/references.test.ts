/**
 * References, citations and equations: the same words and numbers in every export, linked where the format allows, real
 * fields and equations in Word, what the check says about missing ones, and `#id` addresses in the section functions.
 */
import { strFromU8, unzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { checkSource } from '../check.ts';
import { makeFile, type Outside } from '../pipeline.ts';
import { compileTypstHere } from '../render/typst.ts';
import { readCitation } from './citations.ts';
import { toDocx } from './docx.ts';
import { toHtml } from './html.ts';
import { ommlOf } from './omml.ts';
import { insertAfter, moveSection, outlineDetails, readSection, replaceSection, type OpResult } from './ops.ts';
import { parseDoc } from './parse.ts';
import { toPlainMarkdown } from './plain.ts';
import { readSources } from './sources.ts';
import { typstMaths } from './typst-maths.ts';
import { toTypst } from './typst.ts';

const NOTHING = { fences: new Map<number, never>(), images: new Map<string, never>() };
const deps = { mermaid: () => Promise.resolve({ ok: true as const, type: 'flowchart-v2' }) };
const typstOf = (source: string) => { const doc = parseDoc(source); return toTypst(doc.tree, doc.front, NOTHING).source; };
const htmlOf = (source: string) => { const doc = parseDoc(source); return toHtml(doc.tree, doc.front, 'T', NOTHING); };
const plainOf = (source: string) => toPlainMarkdown(parseDoc(source));
async function wordOf(source: string): Promise<string> {
  const doc = parseDoc(source);
  return strFromU8(unzipSync(await toDocx(doc.tree, doc.front, 'T', { ...NOTHING, maths: new Map() }))['word/document.xml'] ?? new Uint8Array());
}
const messages = async (source: string) => (await checkSource('document', source, deps, 50)).problems.map((problem) => `${problem.severity} ${String(problem.line ?? 0)}: ${problem.message}`);
/** The text of HTML or of Word's body, without field codes. */
const wordsIn = (markup: string) => markup.replace(/<style>.*?<\/style>/gs, '').replace(/<annotation.*?<\/annotation>/gs, '').replace(/<w:instrText.*?<\/w:instrText>/gs, '').replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&#39;|&apos;/g, '\'');

const SOURCES = `references:
  smith04: {author: "Smith, Jane; Lee, Bo", title: Thin walls, year: 2004, in: Journal of Walls, volume: 12, issue: 3, pages: 45-67}
  smith04b: {author: "Smith, Jane; Lee, Bo", title: Windows, year: 2004, publisher: North Press}
  who19: {author: World Health Organization, title: Housing, year: 2019, url: "https://example.org/housing"}
  many: {author: ["García, Ana", "Okafor, Chidi", "Lind, Per"], title: Draughts, in: Handbook, publisher: Field Books}`;

describe('references', () => {
  const BODY = `# Results {#results}

See :ref[tbl], :ref[eq], :ref[tip], :ref[part]; and :ref[results].

:::table{caption="Costs" #tbl}
| A | B |
|---|---|
| 1 | 2 |
:::

$$ {#eq}
E = mc^2
$$

:::tip[Start small]{#tip}
Words.
:::

## A part {#part}

Words with a [link](#eq).
`;
  const NUMBERED = `---\nnumbered: true\n---\n\n${BODY}`;
  const WORDS = 'See Table 1, Equation 1, Start small, Section 1.1; and Section 1.';

  it('say the same words in every export', async () => {
    expect(wordsIn(htmlOf(NUMBERED))).toContain(WORDS);
    expect(wordsIn(await wordOf(NUMBERED))).toContain(WORDS);
    expect(plainOf(NUMBERED).replace(/\]\(#[^)]*\)/g, '').replace(/\[/g, '')).toContain(WORDS);
    const typst = typstOf(NUMBERED);
    expect([...typst.matchAll(/#link\(label\("([^"]+)"\)\)\[([^\]]+)\]/g)].map((match) => match[2])).toEqual(['Table 1', 'Equation 1', 'Start small', 'Section 1.1', 'Section 1', 'link']);
    expect(compileTypstHere(typst).pages).toBe(1);
  });

  it('name a heading by its words when headings have no numbers', async () => {
    expect(wordsIn(htmlOf(BODY))).toContain('Start small, A part; and Results.');
    expect(wordsIn(await wordOf(BODY))).toContain('Start small, A part; and Results.');
  });

  it('are fields and bookmarks in Word', async () => {
    const body = await wordOf(NUMBERED);
    const codes = [...body.matchAll(/<w:instrText[^>]*>([^<]*)</g)].map((match) => match[1]).filter((code) => code?.includes('REF'));
    // the space at the end matters: Word refuses a switch at the very end of a field
    expect(codes).toEqual([' REF tbl \\h \\* CHARFORMAT ', ' REF eq \\h \\* CHARFORMAT ', ' REF tip \\h \\* CHARFORMAT ', ' REF part \\r \\h \\* CHARFORMAT ', ' REF results \\r \\h \\* CHARFORMAT ']);
    const marks = [...body.matchAll(/<w:bookmarkStart w:name="([^"]+)"/g)].map((match) => match[1]);
    expect(marks).toEqual(['results', 'tbl', 'eq', 'tip', 'part']);
    expect(body.match(/w:fldCharType="begin"/g)?.length).toBe(body.match(/w:fldCharType="end"/g)?.length);
    expect(body).toContain('<w:hyperlink w:history="1" w:anchor="eq">');
  });

  it('lead to a place in HTML', () => {
    const html = htmlOf(NUMBERED);
    for (const [, id = ''] of html.matchAll(/href="#([^"]+)"/g)) { expect(html).toContain(`id="${id}"`); }
    expect(html.match(/<a class="ref"/g)?.length).toBe(5);
  });

  it('are named by the check when there is nothing with that id, or two', async () => {
    const found = await messages('# A {#a}\n\n# B {#a}\n\nSee :ref[nowhere], [this](#gone) and :ref[a].\n');
    expect(found).toEqual(expect.arrayContaining([expect.stringMatching(/5: .*nowhere/), expect.stringMatching(/5: .*gone/), expect.stringMatching(/#a is used more than once/)]));
  });
});

describe('sources', () => {
  it('are read from a map or a list, with names in either form', () => {
    const map = readSources({ a: { author: 'Smith, Jane; Lee, Bo', title: 'T', year: 2004, journal: 'J' } });
    const list = readSources([{ id: 'a', author: ['Smith, Jane', { family: 'Lee', given: 'Bo' }], title: 'T', date: '2004-05-01', 'container-title': 'J' }]);
    expect(map.problems).toEqual([]);
    expect(map.sources[0]).toMatchObject({ key: 'a', title: 'T', year: '2004', in: 'J', authors: [{ family: 'Smith', given: 'Jane' }, { family: 'Lee', given: 'Bo' }] });
    expect(list.sources[0]).toMatchObject({ key: 'a', title: 'T', in: 'J', authors: map.sources[0]?.authors });
  });

  it('are cited with a place, several at once', () => {
    expect(readCitation('smith04, p. 47-49; who19', (key) => ['smith04', 'who19'].includes(key))).toMatchObject([{ key: 'smith04', at: 'p. 47-49' }, { key: 'who19' }]);
  });

  const TEXT = 'As :cite[smith04b, p. 3; who19] says, :cite[many]{.text} too, and :cite[smith04].\n\n::bibliography[Sources]\n';

  it('stand as author and year', async () => {
    const source = `---\n${SOURCES}\n---\n\n${TEXT}`;
    const words = 'As (Smith & Lee, 2004b, p. 3; World Health Organization, 2019) says, García et al. (n.d.) too, and (Smith & Lee, 2004a).';
    for (const made of [htmlOf(source), await wordOf(source)]) { expect(wordsIn(made)).toContain(words); }
    expect(plainOf(source)).toContain(words);
    const plain = plainOf(source);
    // by author, then year
    expect([...plain.slice(plain.indexOf('Sources')).matchAll(/^(García|Smith|World).*?\(([^)]+)\)/gm)].map((match) => `${match[1] ?? ''} ${match[2] ?? ''}`)).toEqual(['García n.d.', 'Smith 2004a', 'Smith 2004b', 'World 2019']);
    // a `;` after a link would belong to the link in Typst
    const typst = typstOf(source);
    expect(typst).toContain(']\\; #link');
    expect(compileTypstHere(typst).pages).toBe(1);
  });

  it('stand as numbers, in the order they are cited', async () => {
    const source = `---\ncitations: numeric\n${SOURCES}\n---\n\n${TEXT}`;
    const words = 'As [1, p. 3; 2] says, García et al. [3] too, and [4].';
    for (const made of [htmlOf(source), await wordOf(source)]) { expect(wordsIn(made)).toContain(words); }
    expect(plainOf(source).replace(/\\/g, '')).toContain(words);
    expect(wordsIn(htmlOf(source))).toMatch(/\[1\]\s*J\. Smith and B\. Lee, Windows, North Press, 2004\.[^]*\[4\]\s*J\. Smith and B\. Lee, “Thin walls,” Journal of Walls, vol\. 12, no\. 3, 2004, pp\. 45–67\./);
  });

  it('are named by the check when they are missing, unused, incomplete or not listed', async () => {
    const found = (await messages(`---\n${SOURCES}\n  bare: {year: 2001}\n---\n\nAs :cite[smith04; gone] says.\n`)).join('\n');
    expect(found).toMatch(/gone\] has no source|\bgone\b.*no source/);
    expect(found).toMatch(/who19/);
    expect(found).toMatch(/bare.*title/);
    expect(found).toMatch(/::bibliography/);
    expect(await messages(`---\nreferences:\n  a: {author: "Smith, Jane", title: T, year: 2004}\n---\n\nAs :cite[a] says.\n\n::bibliography\n`)).toEqual([]);
  });

  it('are read in the spellings other tools use', async () => {
    const source = '---\nreferences:\n  a: {author: "Smith, Jane", title: T, year: 2004}\n---\n\nAs shown [@a, p. 3].\n\n$$\nx\n$$ {#eq-x}\n\nSee :ref[eq-x].\n\n::bibliography\n';
    expect(plainOf(source)).toContain('As shown (Smith, 2004, p. 3).');
    expect(plainOf(source)).toContain('See Equation 1.');
    const found = await messages(source);
    expect(found).toHaveLength(2);
    expect(found.every((message) => message.startsWith('warning'))).toBe(true);
  });
});

describe('equations', () => {
  it('are numbered when they have an id, the same everywhere', async () => {
    const source = '$$ {#a}\nx\n$$\n\n$$\ny\n$$\n\n$$ z $$ {#b}\n\nBy :ref[b] and :ref[a].\n';
    expect(plainOf(source)).toMatch(/\\tag\{1\}[^]*\\tag\{2\}[^]*By Equation 2 and Equation 1\./);
    expect([...htmlOf(source).matchAll(/<span class="number">\((\d)\)/g)].map((match) => match[1])).toEqual(['1', '2']);
    const body = await wordOf(source);
    expect(body.match(/SEQ Equation/g)).toHaveLength(2);
    expect(body.match(/<m:oMath>/g)).toHaveLength(3);
    expect(wordsIn(body)).toContain('By Equation 2 and Equation 1.');
  });

  it.each([
    ['\\frac{a}{b}', /<m:f>.*<m:num>.*<m:den>/],
    ['\\sqrt[3]{x}', /<m:rad>.*<m:deg><m:r>/],
    ['x_i^2', /<m:sSubSup>/],
    ['\\sum_{i=1}^{n} x_i', /<m:nary>.*m:val="∑".*<m:sub>.*<m:sup>.*<m:e>/],
    ['\\left(\\frac{a}{b}\\right)', /<m:d>.*<m:f>/],
    ['\\begin{pmatrix}1&2\\\\3&4\\end{pmatrix}', /<m:d>.*<m:m>(?:.*<m:mr>){2}/],
    ['\\begin{cases}1&x\\\\2&y\\end{cases}', /<m:d>.*m:val="\{"/],
    ['\\begin{aligned}a&=b\\\\c&=d\\end{aligned}', /<m:eqArr>/],
    ['\\hat{x}', /<m:acc>/],
    ['\\sin x', /<m:func>|sin/],
    ['\\boxed{x}', /<m:borderBox>/],
    ['a \\not= b', /≠/],
    ['f\\,dx', /<m:t xml:space="preserve">\u2009</],
  ])('are written for Word: %s', (tex, expected) => {
    const made = ommlOf(tex, true);
    expect('omml' in made ? made.omml : made.problem).toMatch(expected);
  });

  it('keep their thin spaces in the Word file', async () => {
    expect(await wordOf('$$\nf\\,dx\n$$\n')).toContain('>\u2009</m:t>');
  });

  it('say why when Word can\'t hold them', () => {
    expect(ommlOf('\\ce{H2O}', true)).toHaveProperty('problem');
    expect(ommlOf('\\htmlClass{a}{x}', true)).toHaveProperty('problem');
  });

  it.each(['\\boxed{E=mc^2}', '{}^{14}C', 'A \\xrightarrow{f} B', '\\left| x \\middle| y \\right|', '\\bigg|_{x=0}', '\\prod\\limits_k a', '\\cfrac{1}{x}', '\\stackrel{a}{=}', '\\phantom{x}y', '\\tag{1} x', 'f\'\'(x)', '\\begin{split} a &= b \\\\ c &= d \\end{split}', '\\begin{equation} a \\end{equation}', '\\color{red}{x}', '\\max_x \\det A'])('are set in PDF: %s', (tex) => {
    const made = typstMaths(tex);
    expect(made).toHaveProperty('typst');
    if ('typst' in made) { expect(compileTypstHere(`$ ${made.typst} $`).pages).toBe(1); }
  });

  it('that can\'t be read are shown as written, with a warning, and the document is still made', async () => {
    const source = 'Water is $\\ce{H2O}$ and $x$.\n\n$$\n\\nosuch{x}\n$$\n';
    const found = await messages(source);
    expect(found.filter((message) => /can't be read for PDF/.test(message))).toHaveLength(2);
    expect(found.join('\n')).toMatch(/goes into Word as it is written/);
    const outside: Outside = { browserMermaid: () => Promise.resolve(undefined), widget: () => Promise.resolve({ problem: 'none' }), resource: () => Promise.resolve({ problem: 'none' }) };
    for (const format of ['pdf', 'docx'] as const) { expect(await makeFile({ kind: 'document', title: 'T', source, format }, outside)).toHaveProperty('bytes'); }
  });
});

describe('sections by #id', () => {
  const DOC = '# One {#one}\n\nFirst.\n\n## Part {#part}\n\nInner.\n\n# Two\n\nSecond.\n';

  it('are found wherever a section is named', () => {
    const read = readSection(DOC, '#part', true);
    expect(read.ok ? read.markdown : '').toContain('Inner.');
    const sourceOf = (made: OpResult) => (made.ok ? made.source : made.problem);
    expect(sourceOf(replaceSection(DOC, '#part', 'Changed.', true))).toMatch(/## Part \{#part\}\n\nChanged\.\n\n# Two/);
    expect(sourceOf(insertAfter(DOC, '#one', '# New\n\nN.'))).toMatch(/Inner\.\n\n# New\n\nN\.\n\n# Two/);
    expect(sourceOf(moveSection(DOC, '#one', 'end'))).toMatch(/^# Two[^]*# One \{#one\}/);
    const gone = readSection(DOC, '#gone', true);
    expect(gone.ok ? '' : gone.problem).toContain('#gone');
  });

  it('are the ids the outline gives', () => {
    const { labels } = outlineDetails(`${DOC}\n$$ {#eq}\nx\n$$\n`);
    expect(labels.map(({ id, kind }) => `${kind} ${id}`)).toEqual(['section one', 'section part', 'equation eq']);
  });
});
