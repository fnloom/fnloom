/**
 * Documents as text: the parse (front matter, section keys from structure), the ops by section key, the edits'
 * never-silent matching, the check's problems with lines, and the converters to HTML, Typst (compiled for real) and
 * Word (opened as the zip it is).
 */
import { inflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { checkSource, isResourceUri, checkOf } from '../check.ts';
import { applyEdits, occurrences } from '../edits.ts';
import { compileTypstHere as compileTypst } from '../render/typst.ts';
import { toDocx, mathKey, type DocxPicture } from './docx.ts';
import { escapeHtml, toHtml } from './html.ts';
import { insertAfter, moveSection, outline, readSection, replaceSection } from './ops.ts';
import { parseDoc, wordCount } from './parse.ts';
import { escapeText, preamble, toTypst } from './typst.ts';

const DOC = `---
title: Launch plan
author: Ann
paper: letter
theme: modern
---
Intro words before any heading.

# Plan

The plan in short.

## Goals

- Ship the beta
- [x] Hire a designer

## Timeline

\`\`\`mermaid
flowchart LR
  A --> B
\`\`\`

# Risks

Supplier may be late.
`;

const NO_ASSETS = { fences: new Map(), images: new Map() };
const okMermaid = { mermaid: () => Promise.resolve({ ok: true as const, type: 'flowchart-v2' }) };

describe('parsing a document', () => {
  it('reads front matter and keys sections by their heading path', () => {
    const doc = parseDoc(DOC);
    expect(doc.front).toEqual({ title: 'Launch plan', author: 'Ann', paper: 'letter', theme: 'modern' });
    expect(doc.sections.map((section) => section.key)).toEqual(['Plan', 'Plan > Goals', 'Plan > Timeline', 'Risks']);
    expect(doc.bodyStart).toBeGreaterThan(0);
  });

  it('says what is wrong with front matter', () => {
    expect(parseDoc('---\npaper: b9\ntheme: loud\n---\nHi').frontProblems).toHaveLength(2);
    expect(parseDoc('---\n: [\n---\nHi').frontProblems[0]?.message).toMatch(/not valid YAML/);
    expect(parseDoc('---\n- a\n---\nHi').frontProblems[0]?.message).toMatch(/key: value/);
    expect(parseDoc('---\ndate: 2026-11-30\n---\nHi').front.date).toBe('2026-11-30');
  });

  it('numbers repeated headings so each key is unique', () => {
    expect(parseDoc('# A\n## Notes\n# B\n## Notes\n## Notes').sections.map((section) => section.key)).toEqual(['A', 'A > Notes', 'B', 'B > Notes', 'B > Notes ~2']);
  });

  it('counts words', () => {
    expect(wordCount('Hello, world: it’s 2026')).toBe(4);
    expect(wordCount('')).toBe(0);
  });
});

describe('the document ops', () => {
  it('outlines with words and embeds', () => {
    const found = outline(DOC);
    expect(found.title).toBe('Launch plan');
    expect(found.preamble).toBe(5);
    expect(found.sections.find((section) => section.key === 'Plan > Timeline')).toMatchObject({ level: 2, embeds: 1 });
    expect(found.sections.find((section) => section.key === 'Plan > Goals')?.words).toBeGreaterThan(3);
    expect(outline('# Only\n\ntext').title).toBe('Only');
  });

  it('reads a section with or without its sub-sections, the root text, and a heading by its title alone', () => {
    const plan = readSection(DOC, 'Plan', true);
    expect(plan.ok && plan.markdown).toContain('## Goals');
    const own = readSection(DOC, 'Plan', false);
    expect(own.ok && own.markdown).not.toContain('## Goals');
    expect(readSection(DOC, '(root)', true)).toEqual({ ok: true, markdown: 'Intro words before any heading.' });
    const goals = readSection(DOC, 'Goals', true);
    expect(goals.ok && goals.markdown).toContain('Ship the beta');
    const missing = readSection(DOC, 'Nope', true);
    expect(!missing.ok && missing.problem).toMatch(/There is no section "Nope". Its sections are "Plan"/);
    const none = readSection('just text', 'X', true);
    expect(!none.ok && none.problem).toMatch(/no headings/);
  });

  it('replaces a section under its heading, or whole, and the root text', () => {
    const kept = replaceSection(DOC, 'Plan > Goals', '- Ship the beta to 80 people', true);
    expect(kept.ok && kept.source).toContain('## Goals\n\n- Ship the beta to 80 people\n\n## Timeline');
    const whole = replaceSection(DOC, 'Risks', '', false);
    expect(whole.ok && whole.source).not.toContain('# Risks');
    const root = replaceSection(DOC, '(root)', 'New intro.', true);
    expect(root.ok && root.source).toMatch(/---\n\nNew intro\.\n\n# Plan/);
    expect(replaceSection(DOC, 'Gone', 'x', true).ok).toBe(false);
  });

  it('inserts at the start, the end and after a section with its sub-sections', () => {
    const after = insertAfter(DOC, 'Plan', '# Budget\n\nTen dollars.');
    expect(after.ok && after.source).toMatch(/B\n```\n\n# Budget\n\nTen dollars\.\n\n# Risks/);
    const start = insertAfter(DOC, 'start', 'First!');
    expect(start.ok && start.source).toMatch(/---\n\nFirst!\n\nIntro/);
    const end = insertAfter(DOC, 'end', 'Last.');
    expect(end.ok && end.source.trimEnd().endsWith('Last.')).toBe(true);
    const root = insertAfter('Pre.\n\n# A\n', '(root)', 'More pre.');
    expect(root.ok && root.source).toBe('Pre.\n\nMore pre.\n\n# A\n');
    expect(insertAfter(DOC, 'end', '  ').ok).toBe(false);
    expect(insertAfter(DOC, 'Nope', 'x').ok).toBe(false);
  });

  it('moves a section with its sub-sections, and refuses a move into itself', () => {
    const moved = moveSection(DOC, 'Risks', 'start');
    expect(moved.ok && moved.source.indexOf('# Risks')).toBeLessThan(moved.ok ? moved.source.indexOf('# Plan') : 0);
    const down = moveSection(DOC, 'Plan > Goals', 'Plan > Timeline');
    expect(down.ok && down.source.indexOf('## Timeline')).toBeLessThan(down.ok ? down.source.indexOf('## Goals') : 0);
    const inside = moveSection(DOC, 'Plan', 'Plan > Goals');
    expect(!inside.ok && inside.problem).toMatch(/can't move into itself/);
    expect(moveSection(DOC, 'Nope', 'end').ok).toBe(false);
    expect(moveSection(DOC, 'Risks', 'Nope').ok).toBe(false);
  });
});

describe('edits', () => {
  it('replaces one match, every match with all, in order', () => {
    expect(applyEdits('a b a', [{ find: 'a', replace: 'c', all: true }, { find: 'b', replace: 'd' }])).toEqual({ ok: true, text: 'c d c', replaced: [2, 1] });
    expect(applyEdits('$1', [{ find: '$1', replace: '$&$&' }])).toEqual({ ok: true, text: '$&$&', replaced: [1] });
  });

  it('never fails silently: no match, a near miss and several matches are each named', () => {
    const result = applyEdits('one  two\nthree three', [{ find: 'four', replace: '' }, { find: 'one two', replace: '' }, { find: 'three', replace: '' }, { find: '', replace: 'x' }]);
    expect(result.ok).toBe(false);
    if (result.ok) { return; }
    expect(result.problems.map((problem) => problem.path)).toEqual(['edits.0.find', 'edits.1.find', 'edits.2.find', 'edits.3.find']);
    expect(result.problems[0]?.message).toMatch(/matches nothing in the source/);
    expect(result.problems[1]?.message).toMatch(/spaces and line breaks are ignored/);
    expect(result.problems[2]?.message).toMatch(/matches 2 places/);
    expect(occurrences('aaa', 'aa')).toBe(1);
    expect(occurrences('x', '')).toBe(0);
  });
});

describe('checks', () => {
  it('passes a clean document and caps problems with errors first', async () => {
    expect(await checkSource('document', DOC, okMermaid, 6)).toEqual({ ok: true, errors: 0, warnings: 0, problems: [] });
    const capped = checkOf([{ severity: 'warning', message: 'w', line: 1 }, { severity: 'error', message: 'e2', line: 9 }, { severity: 'error', message: 'e1', line: 2 }], 2);
    expect(capped.problems.map((problem) => problem.message)).toEqual(['e1', 'e2']);
    expect(capped).toMatchObject({ ok: false, errors: 2, warnings: 1 });
  });

  it('finds pictures on the web, bad widgets, raw HTML, heading jumps, bad maths and front matter', async () => {
    const source = [
      '---\npaper: b9\n---', '# Top', '### Deep', '<div>raw</div>', '![web](https://example.com/a.png)', '![local](pic.png)', '![ok](hub://resources/uploads/a.png)',
      '```widget\n{"widget": 3}\n```', '$\\frac{a}{$',
    ].join('\n\n');
    const found = await checkSource('document', source, okMermaid, 20);
    const messages = found.problems.map((problem) => problem.message).join('\n');
    expect(found.errors).toBe(4);
    expect(messages).toMatch(/paper/);
    expect(messages).toMatch(/is on the web/);
    expect(messages).toMatch(/not a resource uri/);
    expect(messages).toMatch(/widget fence needs/);
    expect(messages).toMatch(/jumps from level 1 to 3/);
    expect(messages).toMatch(/Raw HTML/);
    expect(messages).toMatch(/can't be read for PDF/);
    expect(isResourceUri('file:///a.png')).toBe(true);
    const spelled = await checkSource('document', '```widget\n{"widget": "widgets__sales"}\n```\n\n```widget\n{"spec": {"title": "T", "source": "hub__records_table", "args": {}, "visuals": [{"visual": "table", "style": "table", "bind": {}}], "presets": [], "drill": {"fn": "hub__records_table", "label": "x", "bind": {}}}}\n```\n', okMermaid, 5);
    expect(spelled.errors).toBe(0);
    expect((await checkSource('document', '', okMermaid, 5)).warnings).toBe(1);
  });

  it('puts a Mermaid fence\'s error on its line in the document', async () => {
    const bad = { mermaid: () => Promise.resolve({ ok: false as const, message: 'Parse error on line 2: oops', line: 2 }) };
    const found = await checkSource('document', '# A\n\n```mermaid\nflowchart TD\n  A -->\n```\n', bad, 5);
    expect(found.problems[0]).toMatchObject({ severity: 'error', line: 5 });
    expect(found.problems[0]?.message).toMatch(/In the diagram on line 3: Parse error/);
  });

  it('checks a diagram: empty, a parse error, and types only the browser draws', async () => {
    expect((await checkSource('diagram', ' ', okMermaid, 5)).errors).toBe(1);
    const bad = { mermaid: () => Promise.resolve({ ok: false as const, message: 'nope' }) };
    expect((await checkSource('diagram', 'flowchart TD\n A', bad, 5)).problems[0]?.message).toBe('nope');
    const pie = await checkSource('diagram', 'pie title Pets\n "Dogs": 3', okMermaid, 5);
    expect(pie).toMatchObject({ ok: true, warnings: 1 });
    expect(pie.problems[0]?.message).toMatch(/pie diagrams are drawn by the web system's browser/);
    expect((await checkSource('sheet', 'x', okMermaid, 5)).problems[0]?.message).toMatch(/isn't JSON/);
  });
});

describe('to HTML', () => {
  it('escapes text, drops raw HTML and unsafe links, and draws tables, maths, lists and footnotes', () => {
    const doc = parseDoc('---\ntitle: T & "x"\nauthor: A\n---\n# H <i>\n\n<script>alert(1)</script>\n\n[bad](javascript:alert(1)) **b** _i_ ~~s~~ `c`\n\n| a | b |\n|:-:|--:|\n| 1 | 2 |\n\n$x^2$\n\n- [ ] todo\n\n3. three\n\n> q\n\nNote[^n].\n\n[^n]: The note.\n\n---\n\n```js\nlet a = 1 < 2;\n```\n');
    const html = toHtml(doc.tree, doc.front, 'T', NO_ASSETS);
    expect(html).toContain('<h1 class="title">T &amp; &quot;x&quot;</h1>');
    expect(html).toContain('<h1>H </h1>');
    expect(html).not.toContain('<script>alert');
    expect(html).toContain('href="#"');
    expect(html).toContain('<th style="text-align:center">a</th>');
    expect(html).toContain('<math');
    expect(html).toContain('type="checkbox"');
    expect(html).toContain('<ol start="3">');
    expect(html).toContain('<blockquote>');
    expect(html).toContain('class="footnotes"');
    expect(html).toContain('let a = 1 &lt; 2;');
    expect(html).toContain("default-src 'none'");
    expect(escapeHtml(`<&'>`)).toBe('&lt;&amp;&#39;&gt;');
  });

  it('inlines drawn fences and pictures, and says where one is missing', () => {
    const doc = parseDoc('```mermaid\nflowchart LR\n```\n\n```widget\n{}\n```\n\n![a](hub://x/a.png) ![b](hub://x/b.png)\n');
    const fences = doc.tree.children.filter((node) => node.type === 'code').map((node) => node.position?.start.offset ?? 0);
    const html = toHtml(doc.tree, doc.front, 'T', {
      fences: new Map([[fences[0] ?? 0, { svg: '<svg id="d"></svg>', caption: 'Cap' }], [fences[1] ?? 0, { problem: 'no widgets' }]]),
      images: new Map([['hub://x/a.png', { dataUrl: 'data:image/png;base64,AA' }], ['hub://x/b.png', { problem: 'gone' }]]),
    });
    expect(html).toContain('<figure><svg id="d"></svg><figcaption>Cap</figcaption></figure>');
    expect(html).toContain('no widgets');
    expect(html).toContain('src="data:image/png;base64,AA"');
    expect(html).toContain('gone');
  });
});

describe('to Typst', () => {
  it('escapes every character that starts markup', () => {
    expect(escapeText('a*b_c#d$e@f<g>[h]~/=+-"\'^`\\')).toBe('a\\*b\\_c\\#d\\$e\\@f\\<g\\>\\[h\\]\\~\\/\\=\\+\\-\\"\\\'\\^\\`\\\\');
    expect(preamble({ paper: 'letter', theme: 'modern' })).toContain('us-letter');
    expect(preamble({})).toContain('Libertinus Serif');
  });

  it('compiles a document with every node kind to a PDF and page drawings', () => {
    const source = `${DOC}\n\nText with *em*, **strong**, ~~gone~~, \`code\`, [link](https://example.com), a break  \nthere, maths $\\sqrt{2}$ and # $ @ < > [ ] ~ / signs.\n\n| L | C | R |\n|:--|:-:|--:|\n| 1 | 2 |\n\n1. one\n2. two\n   - nested\n\n> quoted\n\n\`\`\`ts\nconst x = "y";\n\`\`\`\n\n$$\n\\frac{1}{2}\n$$\n\nNote[^1] and [ref][r].\n\n[^1]: A note.\n[r]: https://example.com\n\n---\n\n![missing](hub://resources/x.png)\n\n<b>raw</b>\n`;
    const doc = parseDoc(source);
    const typst = toTypst(doc.tree, doc.front, NO_ASSETS);
    expect(typst.problems).toEqual([]);
    expect(typst.source).toContain('#set document(title: "Launch plan", author: "Ann")');
    const out = compileTypst(typst.source);
    expect(out.pages).toBeGreaterThanOrEqual(1);
    expect(out.svgs).toHaveLength(out.pages);
    expect(Buffer.from(out.pdf.slice(0, 5)).toString()).toBe('%PDF-');
    expect(out.svgs[0]).toMatch(/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  });

  it('keeps maths it can\'t read as code, and says so', () => {
    const doc = parseDoc('$$\n\\frac{a}{\n$$\n');
    const typst = toTypst(doc.tree, doc.front, NO_ASSETS);
    expect(typst.problems[0]).toMatch(/can't be read/);
    expect(typst.source).toContain('#raw(');
  });
});

/** The text of one entry of a zip (stored or deflated), enough to read a .docx. */
function zipEntry(zip: Uint8Array, name: string): string | undefined {
  const buffer = Buffer.from(zip);
  let at = 0;
  while (at < buffer.length - 30 && buffer.readUInt32LE(at) === 0x04034b50) {
    const method = buffer.readUInt16LE(at + 8);
    const size = buffer.readUInt32LE(at + 18);
    const nameLength = buffer.readUInt16LE(at + 26);
    const extra = buffer.readUInt16LE(at + 28);
    const entry = buffer.toString('utf8', at + 30, at + 30 + nameLength);
    const start = at + 30 + nameLength + extra;
    const data = buffer.subarray(start, start + size);
    if (entry === name) { return (method === 8 ? inflateRawSync(data) : data).toString('utf8'); }
    at = start + size;
  }
  return undefined;
}

describe('to Word', () => {
  it('makes a docx with headings, lists, a table, code, a quote, a footnote and pictures', async () => {
    const source = '---\ntitle: Report\nauthor: Ann\ntheme: modern\n---\n# Heading\n\nText **bold** _it_ ~~x~~ `code` [link](https://example.com) $x$\n\n- a\n  - b\n- [x] c\n\n1. one\n2. two\n\n| A | B |\n|:-:|--:|\n| 1 | 2 |\n\n> quoted\n\n```\nline 1\nline 2\n```\n\n$$\ny\n$$\n\nNote[^1].\n\n[^1]: The note.\n\n```mermaid\nflowchart LR\n```\n\n```widget\n{}\n```\n\n![pic](hub://x/p.png) ![gone](hub://x/g.png)\n\n---\n';
    const doc = parseDoc(source);
    const fences = doc.tree.children.filter((node) => node.type === 'code' && (node.lang === 'mermaid' || node.lang === 'widget')).map((node) => node.position?.start.offset ?? 0);
    // the smallest PNG: one pixel
    const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
    const picture: DocxPicture = { bytes: new Uint8Array(pixel), type: 'png', width: 1400, height: 800, caption: 'Drawn' };
    const docx = await toDocx(doc.tree, doc.front, 'Report', {
      fences: new Map<number, DocxPicture>([[fences[0] ?? 0, picture], [fences[1] ?? 0, { problem: 'no widgets here' }]]),
      images: new Map<string, DocxPicture>([['hub://x/p.png', picture], ['hub://x/g.png', { problem: 'gone' }]]),
      maths: new Map([[mathKey('x', false), picture]]),
    });
    expect(Buffer.from(docx.slice(0, 2)).toString()).toBe('PK');
    const xml = zipEntry(docx, 'word/document.xml') ?? '';
    expect(xml).toContain('Heading1');
    expect(xml).toContain('Title');
    expect(xml).toContain('<w:tbl>');
    expect(xml).toContain('line 2');
    expect(xml).toContain('no widgets here');
    expect(xml).toContain('Drawn');
    expect(xml).toContain('w:footnoteReference');
    expect(zipEntry(docx, 'word/footnotes.xml')).toContain('The note.');
  });
});
