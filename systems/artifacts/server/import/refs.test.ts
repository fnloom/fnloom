/**
 * References, citations and equations read from a Word file: our own file comes back as it was written, Word's own
 * fields and sources as ours, and what we would say in other words stays as the file has it.
 */
import { isTag } from 'domutils';
import { strFromU8, strToU8, unzipSync } from 'fflate';
import { parseDocument } from 'htmlparser2';
import { describe, expect, it } from 'vitest';
import { checkSource } from '../check.ts';
import { toDocx } from '../markdown/docx.ts';
import { ommlOf } from '../markdown/omml.ts';
import { parseDoc } from '../markdown/parse.ts';
import { toPlainMarkdown } from '../markdown/plain.ts';
import { documentWriter } from './document.ts';
import { documentTree } from './files.ts';
import { texOf } from './omml.ts';
import { readImportHere } from './read.ts';
import { editPart, repack, structureDocx } from './test-fixtures/golden.ts';

const NOTHING = { fences: new Map<number, never>(), images: new Map<string, never>(), maths: new Map<string, never>() };
async function wordFile(source: string): Promise<Uint8Array> {
  const doc = parseDoc(source);
  return toDocx(doc.tree, doc.front, 'T', NOTHING);
}
async function read(bytes: Uint8Array) {
  const { source } = documentWriter.write(documentTree(await readImportHere('a.docx', bytes)), { pictureUri: (id) => `hub://${id}`, comments: 'report' });
  return { source, body: source.replace(/^---\n[\s\S]*?\n---\n+/, '') };
}
const run = (text: string) => `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>`;
const field = (instruction: string, shown: string) => `<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> ${instruction} </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>${run(shown)}<w:r><w:fldChar w:fldCharType="end"/></w:r>`;
const mark = (name: string, inner: string, id: number) => `<w:bookmarkStart w:id="${String(id)}" w:name="${name}"/>${inner}<w:bookmarkEnd w:id="${String(id)}"/>`;
const para = (inner: string, style?: string) => `<w:p>${style === undefined ? '' : `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>`}${inner}</w:p>`;
/** A Word file with this for its body, and these sources as Word keeps them. */
async function withBody(body: string, sources?: string): Promise<Uint8Array> {
  return repack(await structureDocx(), (parts) => {
    editPart(parts, 'word/document.xml', (xml) => xml.replace(/<w:body>[\s\S]*<w:sectPr/, () => `<w:body>${body}<w:sectPr`));
    if (sources !== undefined) { parts['customXml/item1.xml'] = strToU8(`<?xml version="1.0"?><b:Sources xmlns:b="http://schemas.openxmlformats.org/officeDocument/2006/bibliography">${sources}</b:Sources>`); }
  });
}
const LEE = '<b:Source><b:Tag>Lee10</b:Tag><b:SourceType>Book</b:SourceType><b:Author><b:Author><b:NameList><b:Person><b:Last>Lee</b:Last><b:First>Bo</b:First></b:Person></b:NameList></b:Author></b:Author><b:Title>On walls</b:Title><b:Year>2010</b:Year><b:Publisher>North Press</b:Publisher></b:Source>';
const WHO = '<b:Source><b:Tag>Who19</b:Tag><b:SourceType>InternetSite</b:SourceType><b:Author><b:Author><b:Corporate>World Health Organization</b:Corporate></b:Author></b:Author><b:Title>Housing</b:Title><b:Year>2019</b:Year><b:URL>https://doi.org/10.1000/h.19</b:URL></b:Source>';

const ours = (style: string) => String.raw`---
numbered: true
citations: ${style}
references:
  lee10: {author: "Lee, Bo; Smith, Jane", title: "On walls", year: 2010, in: "Journal of Walls", volume: 4, doi: 10.1000/w.4}
  who19: {author: World Health Organization, title: "Housing", year: 2019, url: "https://example.org/housing"}
---

# Results {#results}

As :ref[eq-flow] says, and :ref[tbl-costs] shows; see :ref[method]. Others agree :cite[lee10, p. 4-6; who19], and :cite[who19]{.text} measured it.

$$ {#eq-flow}
q=\frac{a}{b}
$$

:::table{caption="Costs" #tbl-costs}
| Fix | Cost |
| - | -: |
| Doors | 40 |
:::

## How {#method}

Then :ref[results] and [the way there](#results).

# Sources {.unnumbered}

::bibliography
`;

describe('our own Word files', { timeout: 60_000 }, () => {
  it.each(['author-date', 'numeric'])('come back with their references, citations (%s) and equations', async (style) => {
    const { source, body } = await read(await wordFile(ours(style)));
    expect(body).toContain('As :ref[eq-flow] says, and :ref[tbl-costs] shows; see :ref[how]. Others agree :cite[lee10, p. 4-6; who19], and :cite[who19]{.text} measured it.');
    expect(body).toContain('$${#eq-flow}\nq=\\frac{a}{b}\n$$');
    expect(body).toContain(':::table{#tbl-costs caption="Costs"');
    expect(body).toContain('Then :ref[results] and [the way there](#results).');
    expect(body.trimEnd().endsWith('# Sources {.unnumbered}\n\n::bibliography')).toBe(true);
    expect(source).toContain('doi: 10.1000/w.4');
    expect(source.includes('citations: numeric')).toBe(style === 'numeric');
    // and what it became says the same words, with nothing to complain of
    expect((await checkSource('document', source, { mermaid: () => Promise.resolve({ ok: true as const, type: 'x' }) }, 20)).problems).toEqual([]);
    const said = (text: string) => toPlainMarkdown(parseDoc(text)).split('\n').find((line) => line.startsWith('As '));
    expect(said(source)?.replaceAll('#how', '#method')).toBe(said(ours(style)));
  });

  it('hold their sources for Word only when the document cites', async () => {
    const sourcesIn = (bytes: Uint8Array) => Object.entries(unzipSync(bytes)).filter(([path]) => path.startsWith('customXml/item')).map(([, part]) => strFromU8(part)).join('');
    const cited = sourcesIn(await wordFile(ours('numeric')));
    for (const words of ['lee10', 'On walls', 'https://doi.org/10.1000/w.4', 'World Health Organization']) { expect(cited).toContain(words); }
    expect(sourcesIn(await wordFile(ours('numeric').replace(/# Results[\s\S]*/, '# Nothing cited\n')))).toBe('');
  });
});

describe('Word\'s own references', { timeout: 60_000 }, () => {
  it('take the ids they lead to, and stay links in their words where ours would say something else', async () => {
    const { body } = await read(await withBody([
      para(mark('_Ref100', run('Overview'), 90), 'Heading1'),
      para(`${run('See ')}${field('REF _Ref100 \\h', 'Overview')}${run(' or ')}${field('REF _Ref100 \\h', 'the start')}${run(', and ')}${field('REF _Ref200 \\h', 'Table 1')}${run('. Gone: ')}${field('REF _Ref999 \\h', 'Figure 7')}${run('.')}`),
      para(`${mark('_Ref200', `${run('Table ')}${field('SEQ Table \\* ARABIC', '1')}`, 91)}${run(': Costs of it')}`, 'Caption'),
      '<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="2000"/></w:tblGrid><w:tr><w:trPr><w:tblHeader/></w:trPr><w:tc><w:p><w:r><w:t>A</w:t></w:r></w:p></w:tc></w:tr><w:tr><w:tc><w:p><w:r><w:t>b</w:t></w:r></w:p></w:tc></w:tr></w:tbl>',
      para(run('After.')),
    ].join('')));
    expect(body).toContain('See :ref[overview] or [the start](#overview), and :ref[tbl-costs-of-it]. Gone: Figure 7.');
    expect(body).toContain(':::table{#tbl-costs-of-it');
  });

  it('cite the sources the file keeps; a citation of one it lacks stays words', async () => {
    const { source, body } = await read(await withBody(
      para(`${run('Walls matter ')}${field('CITATION Lee10 \\p 12 \\l 1033 \\m Who19', '(Lee, 2010, p. 12; World Health Organization, 2019)')}${run('. Nobody knows ')}${field('CITATION Gone1 \\l 1033', '(Gone, 2001)')}${run('.')}`), LEE + WHO));
    expect(body).toContain('Walls matter :cite[Lee10, p. 12; Who19]. Nobody knows (Gone, 2001).');
    expect(source).toMatch(/Lee10:\n\s+author: Lee, Bo\n\s+title: On walls\n\s+year: 2010\n\s+publisher: North Press/);
    expect(source).toContain('doi: 10.1000/h.19');
  });
});

describe('a Word equation as LaTeX', () => {
  const made = (tex: string) => { const word = ommlOf(tex, true); return 'omml' in word ? word.omml : word.problem; };
  it.each([
    String.raw`\left( \frac{a}{b} \right)^2`, String.raw`\sum_{i=1}^n x_i`, String.raw`\int_0^1 f(x)\,dx`, String.raw`\sin x+\lim_{x\to 0} g(x)`, String.raw`\begin{aligned} a &= b \\ c &= d+e \end{aligned}`,
    String.raw`f=\begin{cases} 1 & x>0 \\ 0 & \text{else} \end{cases}`, String.raw`\begin{pmatrix} 1 & 2 \\ 3 & 4 \end{pmatrix}`, String.raw`\hat{x}+\overline{ab}+\vec{v}`, String.raw`\mathbb{R}\mathbf{v}\operatorname{rank}(A)`,
    String.raw`\underbrace{a+b}_n`, String.raw`\binom{n}{k}\sqrt[3]{x}+\sqrt{y}`, String.raw`\boxed{E=mc^2}`, String.raw`\alpha\le\beta\Rightarrow x\in\mathbb{N}`,
  ])('makes the same equation again: %s', (tex) => {
    const node = parseDocument(`<m:oMath>${made(tex)}</m:oMath>`, { xmlMode: true }).children.find(isTag);
    expect(node === undefined ? undefined : made(texOf(node))).toBe(made(tex));
  });
});
