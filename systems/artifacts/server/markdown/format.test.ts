/**
 * The richer document format: directives and attribute braces as they parse, other tools' spellings read as ours,
 * every front matter key read and checked, what each exporter does with them (Typst compiled for real, the Word file
 * opened as the zip it is, HTML with its print CSS), and `doc_style`.
 */
import { strFromU8, unzipSync } from 'fflate';
import type { ContainerDirective } from 'mdast-util-directive';
import { describe, expect, it } from 'vitest';
import { resolveDocLook, runningParts } from '../../shared/doc-look.ts';
import { checkSource } from '../check.ts';
import { makeFile } from '../pipeline.ts';
import { compileTypstHere } from '../render/typst.ts';
import { readAttributes } from './attributes.ts';
import { toDocx } from './docx.ts';
import { toHtml } from './html.ts';
import { insertAfter, outline, readSection, replaceSection } from './ops.ts';
import { parseDoc, parseSlide, plainText, walkTree } from './parse.ts';
import { setDocStyle } from './style.ts';
import { toTypst } from './typst.ts';

const PIXEL = new Uint8Array(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
const NONE = { fences: new Map(), images: new Map() };
const deps = { mermaid: () => Promise.resolve({ ok: true as const, type: 'flowchart-v2' }) };

const typstOf = (source: string) => { const doc = parseDoc(source); return toTypst(doc.tree, doc.front, NONE).source; };
const htmlOf = (source: string) => { const doc = parseDoc(source); return toHtml(doc.tree, doc.front, 'T', NONE); };
const pagesOf = (source: string) => compileTypstHere(typstOf(source));
async function wordOf(source: string): Promise<{ body: string; styles: string; part: (name: string) => string; names: string[] }> {
  const doc = parseDoc(source);
  const parts = unzipSync(await toDocx(doc.tree, doc.front, 'T', { ...NONE, maths: new Map() }));
  const part = (name: string) => strFromU8(parts[name] ?? new Uint8Array());
  return { body: part('word/document.xml'), styles: part('word/styles.xml'), part, names: Object.keys(parts) };
}
const front = (yaml: string, body = '# One\n\nText.\n\n## Two\n\nMore.\n') => `---\n${yaml}\n---\n\n${body}`;
const messages = async (source: string) => (await checkSource('document', source, deps, 50)).problems.map((problem) => `${problem.severity} ${String(problem.line ?? 0)}: ${problem.message}`);
const containers = (source: string): ContainerDirective[] => [...walkTree(parseDoc(source).tree)].filter((node): node is ContainerDirective => node.type === 'containerDirective');
/** The names of a source's inline or leaf directives, in order. */
const namesOf = (source: string, type: 'textDirective' | 'leafDirective') => [...walkTree(parseDoc(source).tree)].flatMap((node) => (node.type === type ? [node.name] : []));

describe('directives', () => {
  it('reads known names and leaves prose alone', () => {
    const prose = 'The ratio a:b, 10:30, see note:x, mark:up, :smile:, :sup[2], :mark and :kbd{x=1}.\n\n::unknown\n';
    expect([...walkTree(parseDoc(prose).tree)].map((node) => node.type)).toEqual([...walkTree(parseSlide(prose).tree)].map((node) => node.type));
    expect(plainText(parseDoc(prose).tree)).toBe(plainText(parseSlide(prose).tree));
    expect(namesOf('A :mark[b *c*], :kbd[Ctrl+S], :span[d]{color=accent .smallcaps} and `:mark[e]`.', 'textDirective')).toEqual(['mark', 'kbd', 'span']);
    expect(namesOf('::pagebreak\n\n::toc{depth=2}\n', 'leafDirective')).toEqual(['pagebreak', 'toc']);
  });

  it('reads attribute braces, and only what are attributes', () => {
    expect(readAttributes('#id .a .b width=50% title="two words"')).toEqual({ id: 'id', classes: ['a', 'b'], values: { width: '50%', title: 'two words' } });
    for (const text of ['', 'a, b', 'word', '#', 'a=', '#a, .b']) { expect(readAttributes(text)).toBeUndefined(); }
    const doc = parseDoc('# Results {#results break=page}\n\n## Set {a, b}\n\n## Kept \\{#x}\n\n## Closed {.unnumbered} ##\n\n![Plan](hub://p.png "Cap"){width=60%} after\n');
    expect(doc.sections.map((section) => [section.key, section.id])).toEqual([['Results', 'results'], ['Results > Set {a, b}', undefined], ['Results > Kept {#x}', undefined], ['Results > Closed', undefined]]);
    const image = [...walkTree(doc.tree)].find((node) => node.type === 'image');
    expect(image?.type === 'image' && image.data?.attributes?.values['width']).toBe('60%');
    expect(plainText(doc.tree)).toContain(' after');
    expect(plainText(doc.tree)).not.toContain('width');
  });

  it('makes one node of > [!note] and :::note', () => {
    for (const source of ['> [!tip] A title\n> Body *here*.', ':::tip[A title]\nBody *here*.\n:::', ':::tip{title="A title"}\nBody *here*.\n:::']) {
      const [node] = containers(source);
      expect(node?.name).toBe('tip');
      expect(node === undefined ? '' : plainText(node)).toBe('A titleBody here.');
    }
    expect(containers('> A quote\n> [!not] one')).toEqual([]);
  });

  it('keeps section ops on the source as it was written', () => {
    const source = '# A {#a}\n\n::: note Hello there\ntext\n:::\n\n# B {break=page}\n\nend\n';
    expect(outline(source).sections.map((section) => section.key)).toEqual(['A', 'B']);
    expect(readSection(source, 'A', true)).toEqual({ ok: true, markdown: '# A {#a}\n\n::: note Hello there\ntext\n:::' });
    const replaced = replaceSection(source, 'B', 'new', true);
    expect(replaced.ok && replaced.source).toBe('# A {#a}\n\n::: note Hello there\ntext\n:::\n\n# B {break=page}\n\nnew\n');
    const inserted = insertAfter(source, 'A', '# Mid');
    expect(inserted.ok && inserted.source).toContain(':::\n\n# Mid\n\n# B {break=page}');
  });
});

describe('other spellings', () => {
  it('reads Pandoc, Quarto and VitePress containers as ours, with a warning each', () => {
    const cases: Array<[string, string, string]> = [
      ['::: note', 'note', ''], ['::: warning Mind this', 'warning', 'Mind this'], ['::: {.callout-tip title="Do it"}', 'tip', 'Do it'], ['::: danger', 'caution', ''],
      [':::info[Told]', 'note', 'Told'], ['::: {.landscape}', 'landscape', ''],
    ];
    for (const [open, name, title] of cases) {
      const source = `Before.\n\n${open}\nInside.\n:::\n\nAfter.`;
      const doc = parseDoc(source);
      const [node] = containers(source);
      expect(node?.name).toBe(name);
      expect(node === undefined ? '' : plainText(node)).toBe(`${title}Inside.`);
      expect(doc.notes).toHaveLength(1);
      expect(doc.notes[0]).toMatchObject({ severity: 'warning', line: 3 });
      const last = doc.tree.children.at(-1);
      expect(source.slice(last?.position?.start.offset, last?.position?.end.offset)).toBe('After.');
    }
    expect(parseDoc('A.\n\n:::note\nB.\n:::\n').notes).toEqual([]);
  });

  it('nests containers with the same number of colons, and leaves code alone', () => {
    const source = ':::landscape\n:::note\nIn.\n:::\nOut.\n:::\n\nAfter.\n';
    const [outer, inner] = containers(source);
    expect([outer?.name, inner?.name, outer === undefined ? '' : plainText(outer), plainText(parseDoc(source).tree)]).toEqual(['landscape', 'note', 'In.Out.', 'In.Out.After.']);
    expect(parseDoc(source).notes.map((note) => note.message).join()).toMatch(/one more/);
    expect(parseDoc('::::landscape\n:::note\nIn.\n:::\nOut.\n::::\n').notes).toEqual([]);
    const code = '```\n::: note\n\\newpage\n[a]{.smallcaps}\n```\n';
    expect(parseDoc(code).notes).toEqual([]);
    expect(plainText(parseDoc(code).tree)).toBe('::: note\n\\newpage\n[a]{.smallcaps}');
  });

  it('reads \\newpage, ::newpage, :::pagebreak and bracketed spans', () => {
    for (const text of ['\\newpage', '::newpage', ':::pagebreak', ':::pagebreak\n:::']) {
      const doc = parseDoc(`A\n\n${text}\n\nB`);
      expect(doc.tree.children.map((node) => node.type)).toEqual(['paragraph', 'leafDirective', 'paragraph']);
      expect(doc.notes.length).toBeGreaterThan(0);
    }
    const spans = 'A [b]{.smallcaps} [c]{.mark} [d]{.other} [e](https://x.test).';
    expect(namesOf(spans, 'textDirective')).toEqual(['span', 'mark']);
    expect(plainText(parseDoc(spans).tree)).toContain('[d]{.other}');
  });

  it('names an unclosed container, a stray closing line, and unknown names', async () => {
    expect(await messages('A\n\n:::note\nB\n')).toEqual([expect.stringMatching(/^error 3: :::note is never closed/)]);
    expect((await messages(':::note\nB\n:::\n\n:::\n')).join('\n')).toMatch(/closes nothing/);
    expect(plainText(parseDoc('A\n\n:::\n').tree)).toBe('A:::');
    const found = (await messages(':::fancy\nB\n:::\n\n::jump\n\nA :sup[2].\n\n:cite[box]\n')).join('\n');
    expect(found).toMatch(/:::fancy is not known.*:::landscape/);
    expect(found).toMatch(/::jump is not known.*::pagebreak/);
    expect(found).toMatch(/:sup\[…\] is not known/);
    expect(found).toMatch(/:cite\[box\] has no source/);
  });

  it('says where a break or a landscape page can\'t be, and which headings the outline misses', async () => {
    const found = (await messages('- a\n\n  :::landscape\n  b\n  :::\n\n:::note\n::pagebreak\n\n## Hidden\n:::\n')).join('\n');
    expect(found).toMatch(/:::landscape only turns/);
    expect(found).toMatch(/::pagebreak only works/);
    expect(found).toMatch(/"Hidden" is inside :::note/);
  });
});

describe('front matter', () => {
  it('reads every key', () => {
    const doc = parseDoc(front([
      'title: T', 'subtitle: S', 'paper: legal', 'orientation: landscape', 'margins: {x: 1in, y: 20px}', 'theme: report', 'accent: "#123"', 'font: serif', 'headingFont: sans', 'size: 12pt', 'lineHeight: relaxed',
      'paragraphSpace: 0.8em', 'justify: false', 'columns: 2', 'numbered: true', 'titlePage: true', 'logo: hub://l.png', 'abstract: A', 'toc: {depth: 2}', 'pageBreakBefore: 1', 'header: Top',
      'footer: {left: {title}, right: "{page}/{pages}"}', 'numbers: true', 'headerOnFirstPage: true', 'lang: en-GB',
    ].join('\n')));
    expect(doc.frontProblems).toEqual([]);
    expect(doc.front).toEqual({
      title: 'T', subtitle: 'S', paper: 'legal', orientation: 'landscape', margins: { x: '1in', y: '15pt' }, theme: 'report', accent: '#112233', font: 'serif', headingFont: 'sans', size: 12, lineHeight: 1.7,
      paragraphSpace: '0.8em', justify: false, columns: 2, numbered: true, titlePage: true, logo: 'hub://l.png', abstract: 'A', toc: { depth: 2, title: 'Contents' }, pageBreakBefore: 1, header: { left: 'Top' },
      footer: { left: '{title}', right: '{page}/{pages}' }, numbers: true, headerOnFirstPage: true, lang: 'en-GB',
    });
  });

  it('says what each key takes, and still uses the rest', () => {
    const wrong = [
      'paper: b9', 'orientation: sideways', 'margins: 40cm', 'margins: {z: 1cm}', 'theme: loud', 'accent: red', 'accent: #123456', 'font: comic', 'size: 90', 'size: 2em', 'lineHeight: 9', 'paragraphSpace: lots',
      'justify: maybe', 'columns: 9', 'numbered: 2', 'titlePage: x', 'logo: {a: 1}', 'toc: {deep: 1}', 'toc: 3', 'pageBreakBefore: 9', 'header: {top: x}', 'footer: "{pagina}"', 'footer: {left: [1]}', 'numbers: x',
      'headerOnFirstPage: x', 'lang: "?"',
    ];
    for (const line of wrong) {
      const doc = parseDoc(front(`title: T\n${line}`));
      const key = line.split(':')[0] ?? '';
      expect(doc.frontProblems, line).toHaveLength(1);
      expect(doc.frontProblems[0]?.message, line).toContain(`\`${key}\` must be`);
      expect(doc.front).toEqual({ title: 'T' });
    }
  });

  it('warns of a pale accent, another spelling of a key, a title page without a title and contents without headings', async () => {
    const found = (await messages('---\naccent: "#ffff66"\npage-break-before: 1\ntitlePage: true\ntoc: true\nlogo: https://x.test/a.png\n---\n\nText.\n')).join('\n');
    expect(found).toMatch(/hard to read on white/);
    expect(found).toMatch(/`page-break-before` is not read: write it pageBreakBefore/);
    expect(found).toMatch(/needs a `title`/);
    expect(found).toMatch(/this document has none/);
    expect(found).toMatch(/error 1: The logo/);
  });

  it('puts the page number in the footer unless the document says otherwise', () => {
    expect(resolveDocLook({ subtitle: 'S' }).footer).toEqual({ center: '{page}' });
    expect(resolveDocLook({ numbers: false }).footer).toBeUndefined();
    expect(resolveDocLook({ footer: { center: 'Mine' } }).footer).toEqual({ center: 'Mine' });
    expect(resolveDocLook({ footer: { center: 'Mine' }, numbers: true }).footer).toEqual({ center: 'Mine', right: '{page}' });
    expect(resolveDocLook({ header: { right: '{page}' } }).footer).toBeUndefined();
    expect(runningParts('{title}: {page} of {pages} {x}', { title: 'T' })).toEqual([{ text: 'T: ' }, { field: 'page' }, { text: ' of ' }, { field: 'pages' }, { text: ' {x}' }]);
  });
});

/** One key at a time: what the Typst, the Word file and the HTML must hold for it. */
const KEYS: Array<{ yaml: string; typst: string[]; word: string[]; html: string[] }> = [
  { yaml: 'paper: a5', typst: ['paper: "a5"'], word: ['w:w="8391" w:h="11906"'], html: ['size: A5 portrait'] },
  { yaml: 'paper: legal', typst: ['paper: "us-legal"'], word: ['w:w="12240" w:h="20160"'], html: ['size: legal portrait'] },
  { yaml: 'orientation: landscape', typst: ['flipped: true'], word: ['w:orient="landscape"', 'w:w="16838" w:h="11906"'], html: ['size: A4 landscape'] },
  { yaml: 'margins: {x: 1in, y: 2in}', typst: ['margin: (x: 1in, y: 2in)'], word: ['w:top="2880" w:right="1440" w:bottom="2880" w:left="1440"'], html: ['margin: 2in 1in'] },
  { yaml: 'theme: report', typst: ['"Lora"', 'stroke: (bottom: 0.75pt'], word: ['w:val="1F4E79"', 'Georgia'], html: ['#1f4e79', 'font-family: "Lora"'] },
  { yaml: 'theme: memo', typst: ['font: "Inter", size: 10pt'], word: ['Calibri'], html: ['#374151'] },
  { yaml: 'accent: "#0f766e"', typst: ['fill: rgb("#0f766e")'], word: ['0F766E'], html: ['color: #0f766e'] },
  { yaml: 'font: serif', typst: ['#set text(font: ("Lora", "Inter")'], word: ['w:ascii="Georgia"'], html: ['body { font-family: Lora', '@font-face', 'font-src data:'] },
  { yaml: 'headingFont: condensed', typst: ['#show heading: set text(font: ("Barlow", "Inter")'], word: ['Arial Narrow'], html: ['h6 { font-family: "Barlow Condensed"'] },
  { yaml: 'size: 13', typst: ['size: 13pt'], word: ['<w:sz w:val="26"/>'], html: ['font-size: 13pt'] },
  { yaml: 'lineHeight: 1.7', typst: ['leading: 1em'], word: ['w:line="340"'], html: ['line-height: 1.7'] },
  { yaml: 'paragraphSpace: 12pt', typst: ['spacing: 12pt'], word: ['w:after="240"'], html: ['p { margin: 0 0 12pt; }'] },
  { yaml: 'justify: false', typst: ['justify: false'], word: ['<w:jc w:val="left"/>'], html: ['<main>'] },
  { yaml: 'columns: 2\ntitle: T', typst: ['columns: 2', 'scope: "parent"'], word: ['w:num="2"', 'w:val="continuous"'], html: ['columns: 2'] },
  { yaml: 'numbered: true', typst: ['heading(level: 2, numbering: (..) => "1.1")'], word: ['w:lvlText w:val="%1.%2"'], html: ['<span class="number">1.1</span> Two'] },
  { yaml: 'title: T\nsubtitle: Sub\nabstract: |\n  First.\n\n  Second.', typst: ['[Sub]', 'First.\n\nSecond.'], word: ['w:pStyle w:val="Subtitle"', 'w:pStyle w:val="Abstract"'], html: ['<p class="subtitle">Sub</p>', '<p>First.</p><p>Second.</p>'] },
  { yaml: 'title: T\ntitlePage: true', typst: ['#page(header: none, footer: none, columns: 1)[#align(horizon)'], word: ['<w:vAlign w:val="center"/>'], html: ['title-block title-page', 'break-after: page'] },
  { yaml: 'toc: {depth: 1, title: Inside}', typst: ['#outline(title: [Inside], depth: 1'], word: ['TOC \\h \\o &quot;1-1&quot;', 'w:pStyle w:val="TOCHeading"', 'Inside'], html: ['<p class="toc-title">Inside</p>', 'href="#one"', '<h1 id="one">'] },
  { yaml: 'pageBreakBefore: 2', typst: ['#pagebreak(weak: true)\n#heading(level: 2)'], word: ['<w:pageBreakBefore/>'], html: ['<h2 class="starts-page">'] },
  {
    yaml: 'title: T\nheader: {left: "{title}", right: "{date}"}\ndate: May', typst: ['grid(columns: (1fr, auto, 1fr)', 'here().page() > 1'], word: ['<w:titlePg/>', 'w:type="first"', 'w:headerReference'],
    html: ['@top-left { content: "T"', '@top-right { content: "May"', '@page :first { @top-left { content: none; }'],
  },
  { yaml: 'header: Top\nheaderOnFirstPage: true', typst: ['header: context { set text(size: 0.85em, fill: luma(90)); grid('], word: ['w:headerReference'], html: ['@top-left { content: "Top"'] },
  { yaml: 'footer: "Page {page} of {pages}"', typst: ['counter(page).final()'], word: ['w:footerReference'], html: ['@bottom-center { content: "Page " counter(page) " of " counter(pages)'] },
  { yaml: 'numbers: false', typst: ['footer: none'], word: ['w:sectPr'], html: ['<main>'] },
  { yaml: 'lang: en-GB', typst: ['lang: "en", region: "GB"'], word: ['w:val="en-GB"'], html: ['<html lang="en-GB">'] },
];

describe('each key in each export', () => {
  for (const { yaml, typst, word, html } of KEYS) {
    it(yaml.replace(/\n/g, ', '), async () => {
      const source = front(yaml);
      const markup = typstOf(source);
      for (const text of typst) { expect(markup).toContain(text); }
      expect(compileTypstHere(markup).pages).toBeGreaterThan(0);
      const file = await wordOf(source);
      const all = `${file.body}${file.styles}${file.part('word/numbering.xml')}`;
      for (const text of word) { expect(all).toContain(text); }
      const page = htmlOf(source);
      for (const text of html) { expect(page).toContain(text); }
    });
  }
});

describe('the Word file of a styled document', () => {
  const SOURCE = front(
    'title: T\nsubtitle: S\nauthor: A\ntheme: report\nnumbered: true\ntoc: true\ntitlePage: true\nheader: "{title}"\nfooter: "Page {page} of {pages}"',
    '# One\n\nText `code`.\n\n> quote\n\n```\ncode\n```\n\n> [!note] Hi\n> There.\n\n> [!tip]\n> - a list\n\n## Left out {.unnumbered}\n\n::pagebreak\n\n| a |\n|---|\n| 1 |\n\n:::landscape\nWide.\n:::\n\n# Two\n',
  );

  it('names its styles', async () => {
    const { body, styles } = await wordOf(SOURCE);
    for (const id of ['Normal', 'Heading1', 'Heading2', 'Heading3', 'Heading4', 'Heading5', 'Heading6', 'Title', 'Subtitle', 'Caption', 'Quote', 'Code', 'Callout', 'TOC1', 'Header', 'Footer']) {
      expect(styles.split(`w:styleId="${id}"`), id).toHaveLength(2);
    }
    for (const id of ['Heading1', 'Title', 'Subtitle', 'Quote', 'Code', 'Callout']) { expect(body).toContain(`<w:pStyle w:val="${id}"/>`); }
    // the headings' numbers belong to their styles, and one left out says so itself
    expect(/<w:style [^>]*w:styleId="Heading1".*?<\/w:style>/s.exec(styles)?.[0]).toMatch(/<w:numPr>.*<w:numId w:val="\d+"\/>/s);
    expect(body).toMatch(/<w:pStyle w:val="Heading2"\/>.*?<w:numId w:val="0"\/>/);
  });

  it('has a section each for the title page, the body, the landscape pages and the rest, with their header and footer', async () => {
    const { body, part, names } = await wordOf(SOURCE);
    const sections = body.match(/<w:sectPr.*?<\/w:sectPr>/gs) ?? [];
    expect(sections).toHaveLength(4);
    expect(sections[0]).toContain('w:vAlign');
    expect(sections.map((section) => section.includes('w:orient="landscape"'))).toEqual([false, false, true, false]);
    for (const section of sections) { expect(section).toContain('w:headerReference'); expect(section).toContain('w:footerReference'); }
    const footers = names.filter((name) => /^word\/footer\d+\.xml$/.test(name)).map(part);
    expect(footers.some((footer) => footer.includes('PAGE') && footer.includes('NUMPAGES'))).toBe(true);
    expect(names.filter((name) => /^word\/header\d+\.xml$/.test(name)).map(part).some((header) => header.includes('>T<'))).toBe(true);
  });

  it('has the contents as a field, with the headings in it', async () => {
    const { body } = await wordOf(SOURCE);
    expect(body).toMatch(/w:fldCharType="begin" w:dirty="true"/);
    expect(body).toContain('TOC \\h \\o &quot;1-3&quot;');
    expect(body).toMatch(/w:pStyle w:val="TOC1"/);
  });

  it('gives a document without a look its page break, landscape pages and callouts only', async () => {
    const { body, styles } = await wordOf('A\n\n::pagebreak\n\nB\n\n:::landscape\nC\n:::\n\n> [!note]\n> D\n');
    expect(body.match(/<w:pageBreakBefore\/>/g)).toHaveLength(1);
    expect(body.match(/<w:sectPr/g)).toHaveLength(3);
    expect(styles).toContain('w:styleId="Callout"');
    expect(styles).not.toContain('w:styleId="Code"');
  });
});

describe('breaks, landscape pages and callouts', () => {
  const BODY = '# One\n\n> [!warning]\n> Mind :mark[this], :kbd[Esc] and :span[Small]{.smallcaps size=small color="#b91c1c"}.\n\n::pagebreak\n\n# Two {break=page}\n\n:::landscape\nWide.\n\n::pagebreak\n\nWide too.\n:::\n\nUpright.\n\n::toc{depth=1}\n';

  it('compiles to the pages it asks for, each its own size', () => {
    for (const source of [BODY, front('title: T\ntheme: report', BODY)]) {
      const out = pagesOf(source);
      expect(out.pages).toBe(5);
      const widths = out.svgs.map((svg) => Number(/ width="([\d.]+)pt"/.exec(svg)?.[1]));
      expect(widths.map((width) => width > 800)).toEqual([false, false, true, true, false]);
    }
    expect(pagesOf(front('title: T\ntitlePage: true\ntoc: true\npageBreakBefore: 1', BODY)).pages).toBe(7);
  });

  it('writes them in HTML with print CSS', () => {
    const html = htmlOf(BODY);
    for (const text of [
      '<aside class="callout callout-warning"', '<div class="page-break"></div>', '<h1 id="two" class="starts-page">', '<section class="landscape">', '<mark>this</mark>', '<kbd>Esc</kbd>',
      '<span class="smallcaps" style="color: #b91c1c; font-size: 0.85em">Small</span>', '<nav class="toc"><ul><li class="toc-1"><a href="#one">One</a></li>',
    ]) { expect(html).toContain(text); }
  });

  it('keeps text out of the CSS and the markup it goes into', () => {
    const source = front('title: "</style><script>x</script>\\" }"\nheader: "{title}"');
    expect(htmlOf(source)).not.toContain('<script>');
    expect(pagesOf(source).pages).toBe(1);
  });
});

describe('the logo', () => {
  it('is read and drawn in every format', async () => {
    const asked: string[] = [];
    const outside = {
      browserMermaid: () => Promise.resolve(undefined), widget: () => Promise.resolve({ problem: 'none' }),
      resource: (uri: string) => { asked.push(uri); return Promise.resolve({ bytes: PIXEL, mime: 'image/png' }); },
    };
    for (const format of ['pdf', 'docx', 'html'] as const) {
      const made = await makeFile({ kind: 'document', title: 'T', source: front('title: T\nlogo: hub://logo.png'), format }, outside);
      expect('bytes' in made && made.bytes.length).toBeGreaterThan(1000);
      if ('bytes' in made && format === 'html') { expect(new TextDecoder().decode(made.bytes)).toContain('<img class="logo" src="data:image/png'); }
    }
    expect(asked).toEqual(['hub://logo.png', 'hub://logo.png', 'hub://logo.png']);
  });
});

describe('setting the style', () => {
  const refusal = (result: ReturnType<typeof setDocStyle>) => (result.ok ? '' : `${result.key ?? ''}: ${result.problem}`);

  it('sets, keeps and removes keys, and makes or drops the block', () => {
    expect(setDocStyle('# A\n\nText.\n', { theme: 'report', footer: { center: '{page}' } })).toEqual({ ok: true, source: '---\ntheme: report\nfooter:\n  center: "{page}"\n---\n\n# A\n\nText.\n' });
    const changed = setDocStyle('---\n# mine\ntitle: T\naccent: "#123456"\n---\nBody\n', { accent: null, size: 12 });
    expect(changed.ok && changed.source).toBe('---\n# mine\ntitle: T\nsize: 12\n---\n\nBody\n');
    expect(setDocStyle('---\ntheme: memo\n---\n\nBody\n', { theme: null })).toEqual({ ok: true, source: 'Body\n' });
  });

  it('refuses what the document could not read back, a pale accent and nothing at all', () => {
    expect(refusal(setDocStyle('A', { margins: 'huge' }))).toMatch(/^margins: `margins` must be narrow/);
    expect(refusal(setDocStyle('A', { accent: '#ffff00' }))).toMatch(/^accent: .*too pale/);
    expect(setDocStyle('A', {}).ok).toBe(false);
    expect(refusal(setDocStyle('---\n: [\n---\nA', { size: 11 }))).toMatch(/not valid YAML/);
    // a key that was wrong before doesn't stop another
    expect(setDocStyle('---\npaper: b9\n---\nA', { size: 11 }).ok).toBe(true);
  });
});
