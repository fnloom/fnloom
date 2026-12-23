/**
 * Blocks in documents: pictures with a size, side, caption and id, tables with looks and merged cells, boxes, columns,
 * alignment and spacing, in each export (Typst compiled for real, the Word file opened as the zip it is, HTML), the
 * plain Markdown export, the outline's details and what the check says.
 */
import { strFromU8, unzipSync } from 'fflate';
import type { Table } from 'mdast';
import type { ContainerDirective } from 'mdast-util-directive';
import { describe, expect, it } from 'vitest';
import { resolveDocLook } from '../../shared/doc-look.ts';
import { checkSource } from '../check.ts';
import { makeFile } from '../pipeline.ts';
import { compileTypstHere } from '../render/typst.ts';
import { toDocx, type DocxPicture } from './docx.ts';
import { captionLine, figuresOf, readWidth } from './figures.ts';
import { toHtml } from './html.ts';
import { columnsOf } from './layout.ts';
import { outlineDetails } from './ops.ts';
import { parseDoc, plainText, walkTree } from './parse.ts';
import { toPlainMarkdown } from './plain.ts';
import { gridOf, tableOf } from './tables.ts';
import { toTypst } from './typst.ts';

const PIXEL = new Uint8Array(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
const PIC = 'hub://p.png';
const deps = { mermaid: () => Promise.resolve({ ok: true as const, type: 'flowchart-v2' }) };
const LONG = 'Words that go on for long enough to fill a line and then another one, so there is something to run beside a picture. '.repeat(6);

/** Where a source's fences start. */
const fencesOf = (source: string) => [...walkTree(parseDoc(source).tree)].flatMap((node) => (node.type === 'code' ? [node.position?.start.offset ?? 0] : []));
function typstOf(source: string): string {
  const doc = parseDoc(source);
  const picture = { name: 'f/p.png', width: 400, height: 200 };
  return toTypst(doc.tree, doc.front, { fences: new Map(fencesOf(source).map((at) => [at, { ...picture, caption: 'Drawn · then', stamp: 'then' }])), images: new Map([[PIC, picture]]) }).source;
}
const compiled = (source: string) => compileTypstHere(typstOf(source), new Map([['f/p.png', PIXEL]]));
function htmlOf(source: string): string {
  const doc = parseDoc(source);
  return toHtml(doc.tree, doc.front, 'T', { fences: new Map(fencesOf(source).map((at) => [at, { svg: '<svg width="40" height="20"></svg>', caption: 'Drawn · then', stamp: 'then' }])), images: new Map([[PIC, { dataUrl: 'data:image/png;base64,AA' }]]) });
}
async function wordOf(source: string): Promise<{ body: string; styles: string }> {
  const doc = parseDoc(source);
  // 800 by 400 pixels, drawn at 2x
  const picture: DocxPicture = { bytes: PIXEL, type: 'png', width: 800, height: 400, caption: 'Drawn · then', stamp: 'then' };
  const parts = unzipSync(await toDocx(doc.tree, doc.front, 'T', { fences: new Map(fencesOf(source).map((at) => [at, picture])), images: new Map([[PIC, { bytes: PIXEL, type: 'png', width: 800, height: 400 }]]), maths: new Map() }));
  return { body: strFromU8(parts['word/document.xml'] ?? new Uint8Array()), styles: strFromU8(parts['word/styles.xml'] ?? new Uint8Array()) };
}
/** The widths Word draws pictures at, in pixels. */
const widthsIn = (body: string) => [...body.matchAll(/<wp:extent cx="(\d+)"/g)].map((match) => Math.round(Number(match[1]) / 9525));
const plainOf = (source: string) => toPlainMarkdown(parseDoc(source));
const messages = async (source: string) => (await checkSource('document', source, deps, 50)).problems.map((problem) => `${problem.severity} ${String(problem.line ?? 0)}: ${problem.message}`).join('\n');
const firstContainer = (source: string) => {
  const found = [...walkTree(parseDoc(source).tree)].find((node): node is ContainerDirective => node.type === 'containerDirective');
  if (found === undefined) { throw new Error('no container'); }
  return found;
};

describe('pictures', () => {
  it('reads widths, and numbers what has a caption or an id', () => {
    expect([readWidth('60%'), readWidth('150%'), readWidth('8cm'), readWidth('300'), readWidth('0%'), readWidth('wide')]).toEqual([{ share: 0.6 }, { share: 1 }, { length: '8cm' }, { length: '225pt' }, undefined, undefined]);
    const doc = parseDoc(`![a](${PIC} "One"){width=50%}\n\n![b](${PIC}){width=50%}\n\n![c](${PIC}){caption="Two" #two}\n\n![d](${PIC} "Free"){.unnumbered}\n\n\`\`\`mermaid{caption="Flow"}\nx\n\`\`\`\n`);
    expect([...figuresOf(doc.tree, resolveDocLook(doc.front)).values()].map((figure) => captionLine(figure))).toEqual(['Figure 1: One', '', 'Figure 2: Two', 'Free', 'Figure 3: Flow']);
  });

  it('shows a title as the caption in a document with any layout, not in a plain one', () => {
    expect(htmlOf(`![a](${PIC} "One")\n`)).not.toContain('One');
    expect(htmlOf(`---\ntheme: report\n---\n\n![a](${PIC} "One")\n`)).toContain('<figcaption><strong>Figure 1</strong>: One</figcaption>');
  });

  it('draws them at their size, on their side', async () => {
    const source = `![a](${PIC} "Cap"){width=50% align=right #fig-a}\n\n![a](${PIC}){height=100px}\n\nIn a ![a](${PIC}){height=20px} line.\n\n![a](${PIC}){width=100%}\n`;
    const typst = typstOf(source);
    for (const text of ['size.width * 0.5', '#align(right, layout', '(75pt).to-absolute() * 2', '#label("fig-a")', '#strong[Figure 1]: Cap']) { expect(typst).toContain(text); }
    // the test's picture is a square, so two of them fill a page
    expect(compiled(source).pages).toBe(2);
    const html = htmlOf(source);
    for (const text of ['<figure id="fig-a" class="align-right">', 'width: 50%; max-width: 100%', 'height: 75pt; width: auto', 'In a <img']) { expect(html).toContain(text); }
    const { body, styles } = await wordOf(source);
    // half of a 600 pixel text width, 100 high, 20 high, all of it
    expect(widthsIn(body)).toEqual([300, 200, 40, 600]);
    expect(body).toContain('w:instr="SEQ Figure \\* ARABIC"');
    expect(body).toContain('w:name="fig_a"');
    expect(body).toContain('descr="a"');
    expect(styles).toContain('w:styleId="Caption"');
    expect(widthsIn((await wordOf(`---\nmargins: {x: 72pt, y: 72pt}\npaper: letter\n---\n\n![a](${PIC}){width=50%}\n`)).body)).toEqual([312]);
  });

  it('keeps a widget\'s date beside a caption the document gives it', () => {
    const html = htmlOf('```widget {caption="Mine" width=60%}\n{}\n```\n');
    expect(html).toContain('<strong>Figure 1</strong>: Mine · then');
    expect(html).toContain('<svg viewBox="0 0 40 20" style="width: 60%');
    expect(htmlOf('```widget {width=60%}\n{}\n```\n')).toContain('<figcaption>Drawn · then</figcaption>');
  });

  it('runs text beside a picture that floats', async () => {
    for (const source of [`![a](${PIC} "Cap"){width=40% float=right} ${LONG}\n\n- one\n- two\n\n## Next\n`, `![a](${PIC}){width=40% float=left}\n\n${LONG}\n\n1. one\n2. two\n\n## Next\n`]) {
      const typst = typstOf(source);
      expect(typst).toMatch(/#flow-beside\((?:right|left), full => calc\.min\(full \* 0\.4, full\)/);
      // what comes after the text is not in it
      expect(typst.indexOf('#heading')).toBeGreaterThan(typst.indexOf('#list(') + typst.indexOf('#enum('));
      expect(compiled(source).pages).toBe(1);
      expect(htmlOf(source)).toMatch(/<figure class="float-(?:right|left)" style="width: 40%">/);
    }
    const captioned = (await wordOf(`![a](${PIC} "Cap"){width=40% float=right} Text.\n`)).body;
    expect(captioned).toMatch(/<w:tblpPr [^>]*w:tblpXSpec="right"/);
    const bare = (await wordOf(`![a](${PIC}){width=40% float=left} Text.\n`)).body;
    expect(bare).toContain('<wp:wrapSquare');
    expect(widthsIn(bare)).toEqual([240]);
  });

  it('floats at the end of the text, over text too short to pass it, and over a whole page of text', () => {
    expect(compiled(`Text.\n\n![a](${PIC}){float=right}\n`).pages).toBe(1);
    expect(compiled(`![a](${PIC}){float=right}\n\nShort.\n`).pages).toBe(1);
    expect(compiled(`![a](${PIC}){float=right}\n\n${`${LONG} **${LONG}** [${LONG}](https://x.test) $x^2$ \`code\`\n\n`.repeat(12)}`).pages).toBeGreaterThan(2);
  });
});

describe('tables', () => {
  const tableIn = (markdown: string) => {
    const table = [...walkTree(parseDoc(markdown).tree)].find((node): node is Table => node.type === 'table');
    if (table === undefined) { throw new Error('no table'); }
    return table;
  };
  const shape = (markdown: string, header = 1) => gridOf(tableIn(markdown), header).rows.map((row) => row.map((cell) => `${cell.node === undefined ? '' : plainText(cell.node)}@${String(cell.column)}:${String(cell.columns)}x${String(cell.rows)}`));

  it('merges cells to the left and up, in rectangles', () => {
    expect(shape('| a | < | b |\n|---|---|---|\n| c | d | < |\n| ^ | ^ | ^ |\n| \\< | \\^ | e |\n')).toEqual([['a@0:2x1', 'b@2:1x1'], ['c@0:1x2', 'd@1:2x2'], [], ['<@0:1x1', '^@1:1x1', 'e@2:1x1']]);
    expect(shape('| | |\n|---|---|\n| a | b |\n', 0)).toEqual([['a@0:1x1', 'b@1:1x1']]);
  });

  it('leaves out merges that can\'t be made, and says why', async () => {
    const grid = gridOf(tableIn('| < | b |\n|---|---|\n| ^ | c |\n| d | e |\n| f | < |\n| ^ | g |\n'));
    expect(grid.rows.map((row) => row.length)).toEqual([2, 2, 2, 2, 2]);
    const found = await messages(':::table{widths="1,1,1"}\n| < | b |\n|---|---|\n| ^ | c |\n| d | < |\n| ^ | e |\n:::\n');
    expect(found).toMatch(/warning 2: A < in the first column/);
    expect(found).toMatch(/warning 4: A \^ in the first row under the header/);
    expect(found).toMatch(/warning 5: The cells merged into row 3, column 1 don't make a rectangle/);
    expect(found).toMatch(/3 widths for 2 columns/);
  });

  it('draws looks, widths, captions, header rows and merges in every export', async () => {
    const grid = '| a | b | < |\n|:--|:-:|--:|\n| ^ | c | d |\n| 1 | 2 | 3 |\n| ^ | 4 | 5 |\n';
    for (const look of ['striped', 'minimal', 'grid', 'accent-header', undefined]) {
      const source = `:::table{${look === undefined ? '' : `look=${look} `}header=2 widths="3,1,1" caption="Costs" #costs}\n${grid}:::\n`;
      const typst = typstOf(source);
      for (const text of ['columns: (60fr, 20fr, 20fr)', 'table.cell(colspan: 2)', 'table.cell(rowspan: 2, align: horizon)', '#strong[Table 1]: Costs', '#label("costs")']) { expect(typst).toContain(text); }
      expect(compiled(source).pages).toBe(1);
      const html = htmlOf(source);
      for (const text of ['<table id="costs"', '<caption><strong>Table 1</strong>: Costs</caption>', '<col style="width: 60%">', '<th colspan="2" style="text-align:center">b</th>', '<th rowspan="2" style="text-align:left">a</th>', '<tbody><tr><td rowspan="2"']) { expect(html).toContain(text); }
      if (look !== undefined) { expect(html).toContain(`class="table-${look}"`); }
      const { body } = await wordOf(source);
      expect(body.match(/<w:tblHeader\/>/g)).toHaveLength(2);
      expect(body).toContain('<w:gridSpan w:val="2"/>');
      expect(body).toContain('<w:vMerge w:val="restart"/>');
      expect(body).toContain('w:instr="SEQ Table \\* ARABIC"');
      expect(body).toContain('w:fldSimple');
    }
  });

  it('reads the label as the caption, and keeps what stands beside the table', () => {
    const node = firstContainer(':::table[Costs]\n| a |\n|---|\n| 1 |\n\nA note.\n:::\n');
    expect(tableOf(node)?.rest).toHaveLength(1);
    const html = htmlOf(':::table[Costs]\n| a |\n|---|\n| 1 |\n\nA note.\n:::\n');
    expect(html).toContain('Table 1</strong>: Costs');
    expect(html).toContain('<p>A note.</p>');
  });

  it('leaves a plain table\'s < and ^ alone', () => {
    expect(htmlOf('A :mark[b].\n\n| a | < |\n|---|---|\n| ^ | b |\n')).toContain('&lt;');
  });
});

describe('boxes, columns, alignment and space', () => {
  it('fills boxes with readable text', async () => {
    const source = ':::::box[Title]{tone=accent}\nText [link](https://x.test).\n\n### Head\n\n:::note\nIn.\n:::\n\n| a |\n|---|\n| 1 |\n:::::\n\n:::box{tone="#fde68a" title="Other"}\nSoft.\n:::\n';
    const typst = typstOf(source);
    expect(typst).toContain('fill: rgb("#1d4ed8")');
    expect(typst).toContain('#set text(fill: rgb("#ffffff"))');
    expect(typst).toContain('fill: rgb("#fde68a")');
    expect(compiled(source).pages).toBe(1);
    const html = htmlOf(source);
    expect(html).toContain('<div class="box own-text dark" style="--f: #1d4ed8; --t: #ffffff"><p class="box-title">Title</p>');
    expect(html).toContain('<div class="box" style="--f: #fde68a"><p class="box-title">Other</p>');
    const { body } = await wordOf(source);
    expect(body).toContain('w:fill="1D4ED8"');
    expect(body).toMatch(/<w:color w:val="FFFFFF"\/>.*Text /s);
  });

  it('reads columns with and without breaks, and Pandoc\'s', () => {
    const read = (source: string) => { const { count, pieces, widths } = columnsOf(firstContainer(source)); return [count, pieces.length, widths]; };
    expect(read(':::columns{count=3}\nA\n\nB\n:::\n')).toEqual([3, 1, undefined]);
    expect(read(':::columns{widths="3,1"}\nA\n\n::colbreak\n\nB\n:::\n')).toEqual([2, 2, [0.75, 0.25]]);
    expect(read('::::columns\n:::column\nA\n:::\n:::column\nB\n:::\n::::\n')).toEqual([2, 2, undefined]);
  });

  it('fills columns evenly, or breaks them where the text says', async () => {
    const even = `:::columns\n${LONG}\n\n${LONG}\n\n- a\n- b\n:::\n\nAfter.\n`;
    const split = `:::columns{widths="2,1" gap=1cm}\n${LONG}\n\n::colbreak\n\n![a](${PIC})\n:::\n\nAfter.\n`;
    expect(typstOf(even)).toContain('#flow-columns(2, 2em)[');
    expect(typstOf(split)).toContain('#grid(columns: (66.667fr, 33.333fr), column-gutter: 1cm');
    for (const source of [even, split, `:::columns\n${`${LONG}\n\n`.repeat(20)}:::\n`]) { expect(compiled(source).pages).toBeGreaterThan(0); }
    expect(htmlOf(even)).toContain('<div class="columns even" style="--n: 2');
    expect(htmlOf(split)).toContain('<div class="columns split" style="--w: minmax(0, 66.67fr) minmax(0, 33.33fr); --g: 1cm"><div class="column">');
    const { body } = await wordOf(split);
    const sections = body.match(/<w:sectPr.*?<\/w:sectPr>/gs) ?? [];
    expect(sections).toHaveLength(2);
    expect(sections[0]).toMatch(/w:num="2" w:equalWidth="(?:false|0)"/);
    expect(sections[1]).toContain('<w:type w:val="continuous"/>');
    expect(body).toContain('<w:br w:type="column"/>');
    // a picture is as wide as its column
    expect(widthsIn(body)[0]).toBeLessThan(200);
  });

  it('puts columns in a styled document under its title, and on the page a break asks for', async () => {
    const { body } = await wordOf(`---\ntitle: T\ntheme: report\n---\n\n:::columns\n${LONG}\n:::\n\nB\n\n::pagebreak\n\n:::columns\n${LONG}\n:::\n`);
    const types = (body.match(/<w:sectPr.*?<\/w:sectPr>/gs) ?? []).map((section) => [section.includes('w:val="continuous"'), section.includes('w:num="2"')]);
    expect(types).toEqual([[false, false], [true, true], [true, false], [false, true], [true, false]]);
    const nested = (await wordOf(':::::box\n::::columns\nA\n\n::colbreak\n\nB\n::::\n:::::\n')).body;
    expect(nested.match(/<w:sectPr/g)).toHaveLength(1);
    expect(nested.match(/<w:tbl>/g)).toHaveLength(2);
  });

  it('aligns and spaces text', async () => {
    const source = `:::center\nC\n\n![a](${PIC}){width=20%}\n:::\n\n:::right\nR\n:::\n\n:::justify\nJ\n:::\n\n:::block{lineHeight=1.2 space=tight align=left}\nA\n\nB\n:::\n\n::space{size=2cm}\n\nEnd.\n`;
    const typst = typstOf(source);
    for (const text of ['#set align(center)', '#set align(right)', '#set par(justify: true)', '#set par(justify: false, leading: 0.5em, spacing: 0.35em)', '#v(2cm)']) { expect(typst).toContain(text); }
    expect(compiled(source).pages).toBe(1);
    const html = htmlOf(source);
    for (const text of ['<div class="align-center">', '<div class="align-right">', '<div class="align-justify">', 'class="align-left spaced paragraph-space" style="line-height: 1.2; --s: 0.35em"', '<div class="space" style="height: 2cm">']) { expect(html).toContain(text); }
    const { body } = await wordOf(source);
    for (const text of ['<w:jc w:val="center"/>', '<w:jc w:val="right"/>', '<w:jc w:val="both"/>', 'w:line="240"', 'w:line="1134"']) { expect(body).toContain(text); }
  });
});

describe('the plain Markdown export', () => {
  it('is the source when there is nothing to change, and always when asked', async () => {
    const plain = '---\ntitle: T\n---\n\n* a\n* b\n\nText with [ref][r].\n\n[r]: https://x.test\n';
    expect(plainOf(plain)).toBe(plain);
    const rich = `---\ntheme: report\n---\n\n![a](${PIC}){width=50%}\n`;
    const outside = { browserMermaid: () => Promise.resolve(undefined), widget: () => Promise.resolve({ problem: '' }), resource: () => Promise.resolve({ problem: '' }) };
    const made = async (markdown?: 'plain' | 'source') => { const file = await makeFile({ kind: 'document', title: 'T', source: rich, format: 'md', markdown }, outside); return 'bytes' in file ? new TextDecoder().decode(file.bytes) : file.problem; };
    expect(await made('source')).toBe(rich);
    expect(await made()).toBe(`![a](${PIC})\n`);
  });

  it('writes layout as what plain Markdown has', () => {
    const out = plainOf([
      '---', 'title: Report', 'subtitle: Sub', 'author: Ann', 'numbered: true', 'toc: {depth: 1}', '---', '', '# One {#one}', '', '* kept *as* it is', '', `![a](${PIC} "Cap"){float=right} Beside :mark[this] and :kbd[Esc].`, '',
      ':::table{caption="Costs"}', '| a | < |', '|---|---|', '| 1 | 2 |', ':::', '', '::pagebreak', '', ':::tip[Do it]', 'Now.', ':::', '', ':::box[Boxed]', 'In.', ':::', '', '> [!note] Kept', '> as it was', '', '# Two', '',
    ].join('\n'));
    expect(out).toBe([
      '# Report', '', '**Sub**', '', '*Ann*', '', '**Contents**', '', '- [1 One](#1-one)', '- [2 Two](#2-two)', '', '# 1 One', '', '* kept *as* it is', '', `![a](${PIC})`, '', '*Figure 1: Cap*', '', 'Beside this and `Esc`.', '',
      '*Table 1: Costs*', '', '| a | a |', '| - | - |', '| 1 | 2 |', '', '> [!tip] Do it', '> Now.', '', '**Boxed**', '', 'In.', '', '> [!note] Kept', '> as it was', '', '# 2 Two', '',
    ].join('\n'));
    expect(plainOf(out)).toBe(out);
  });

  it('doesn\'t say a title twice, and keeps text inside unknown containers', () => {
    expect(plainOf('---\ntitle: Same\ntheme: memo\n---\n\n# Same\n\n:::fancy\nText.\n:::\n')).toBe('# Same\n\nText.\n');
  });
});

describe('the outline\'s details', () => {
  it('gives ids, page breaks, counts and labels', () => {
    const { sections, labels } = outlineDetails(`# One {#one}\n\n![a](${PIC} "Cap"){#pic}\n\n> [!note]\n> N\n\n::pagebreak\n\n# Two\n\n:::table{#t}\n| a |\n|---|\n| 1 |\n:::\n\n# Three {break=page}\n\n# Four\n`);
    expect(sections).toEqual([{ id: 'one', figures: 1, callouts: 1 }, { pageBreak: true, tables: 1 }, { pageBreak: true }, {}]);
    expect(labels).toEqual([{ id: 'one', kind: 'section', text: 'One' }, { id: 'pic', kind: 'figure', text: 'Figure 1', caption: 'Cap' }, { id: 't', kind: 'table', text: 'Table 1' }]);
  });
});

describe('the check', () => {
  it('names what is not read', async () => {
    const found = await messages([
      `![a](${PIC}){width=wide}`, '', `![a](${PIC}){width=140% size=3}`, '', `Text ![a](${PIC}){caption="x"} here.`, '', ':::table{look=fancy}', 'none', ':::', '', ':::box{tone=loud}', 'x', ':::', '', '::colbreak', '',
      ':::columns{count=9 widths="1,2"}', 'x', ':::', '', ':::block{lineHeight=9}', 'x', ':::', '', '::space{height=2em}', '', `![a](${PIC}){#x}`, '', '## H {#x}', '', 'See :ref[y].', '',
    ].join('\n'));
    for (const text of [
      /The picture: width=wide is not read: it takes a part of the text's width/, /width=140% is wider than the text/, /The picture doesn't read `size`: it takes width/, /in a line of text shows no caption/, /:::table: look=fancy is not read: it takes striped/, /:::table holds no table/,
      /:::box: tone=loud/, /::colbreak only works directly in :::columns/, /:::columns: count=9 is not read: it takes 2 to 4/, /with widths needs a ::colbreak/, /:::block: lineHeight=9/, /::space doesn't read `height`: it takes size/, /The id #x is used more than once/, /:ref\[y\] names nothing: the ids are x/,
    ]) { expect(found).toMatch(text); }
  });

  it('says nothing of what is right, and why a title doesn\'t show', async () => {
    expect(await messages(`![a](${PIC} "Cap"){width=60% float=right #a} Text.\n\n:::table{look=striped widths="60%,40%" header=1}\n| a | b |\n|---|---|\n| 1 | < |\n:::\n\n:::columns{count=2 gap=1em}\nx\n\n::colbreak\n\ny\n:::\n`)).toBe('');
    expect(await messages(`![a](${PIC} "Cap")\n`)).toMatch(/The caption "Cap" doesn't show in a document without any layout/);
  });
});
