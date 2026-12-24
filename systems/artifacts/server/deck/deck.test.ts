/**
 * Decks: the dialect read (front matter, separators outside fences, directives, ids given and made), ids written once
 * and kept, every op by slide id (and what each says when it can't), the outline and search text, the check (front
 * matter, layouts, ids, fences, pictures, raw HTML, words, and fullness measured by Typst), and the files: PDF and PNG
 * through a real Typst compile, an editable PowerPoint file opened as the zip it is, and one HTML file.
 */
import { inflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import type { CheckDeps } from '../check.ts';
import type { Outside } from '../pipeline.ts';
import {
  checkDeck, deckOutline, deckText, insertSlide, makeDeckFile, measureDeck, moveSlide, normalizeDeck, parseDeck, readSlide, removeSlide, replaceSlide,
  setDeckStyle, setSlideNotes, slideText, splitDeck,
} from './index.ts';

/** A matcher for text matching a pattern, typed as what it stands in for. */
const matching = (pattern: RegExp): unknown => expect.stringMatching(pattern);

const PIXEL = new Uint8Array(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
const CHART = '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="200"><rect width="400" height="200" fill="#4b5fd0"/></svg>';
const DIAGRAM = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 120"><rect width="300" height="120" fill="#eee"/><text x="10" y="60">A to B</text></svg>';

/** An outside whose browser draws Mermaid, with a widget and pictures. */
function outside(over: Partial<Outside> = {}): Outside {
  return {
    browserMermaid: () => Promise.resolve(DIAGRAM),
    widget: () => Promise.resolve({ svg: CHART, width: 400, height: 200, title: 'Sales', readAt: Date.UTC(2026, 10, 30, 9) }),
    resource: (uri) => Promise.resolve(uri.endsWith('gone.png') ? { problem: 'there is no such resource' } : uri.endsWith('.svg') ? { bytes: new TextEncoder().encode(CHART), mime: 'image/svg+xml' } : uri.endsWith('.bmp') ? { bytes: PIXEL, mime: 'image/bmp' } : { bytes: PIXEL, mime: 'image/png' }),
    ...over,
  };
}

/** Mermaid's parse, faked: a diagram ending in an arrow is broken on its line 2. */
const deps: CheckDeps = { mermaid: (source) => Promise.resolve(source.trim().endsWith('-->') ? { ok: false, message: 'Parse error on line 2: oops', line: 2 } : { ok: true, type: 'flowchart-v2' }) };

const DECK = `---
title: Spring launch
author: Ann
theme: light
size: "16:9"
---

<!-- slide: intro -->
<!-- layout: title -->
# Spring launch

Ann, March

---

# Goals

- Ship the beta to **50** people
- Weekly *feedback*, \`code\` and [a link](https://example.com)
  - nested point
1. first

<!-- notes: Say the
number twice. -->

---

<!-- layout: two-column -->
## Before and after

Old way

<!-- column -->

New way

---

<!-- slide: flow -->
<!-- layout: image -->
# Flow

\`\`\`mermaid
flowchart LR
  A --> B
\`\`\`

---

# Numbers

| Month | Sales |
|:--|--:|
| Jan | 10 |

\`\`\`js
const x = 1;
---
\`\`\`

\`\`\`widget
{"widget": "widgets/sales_by_month", "title": "Monthly sales"}
\`\`\`
`;

/** The text of one entry of a zip (stored or deflated). */
function zipEntry(zip: Uint8Array, name: string): string | undefined {
  return zipEntries(zip).get(name);
}

/** Every entry of a zip by name. */
function zipEntries(zip: Uint8Array): Map<string, string> {
  const buffer = Buffer.from(zip);
  const out = new Map<string, string>();
  // read the central directory (local headers may defer sizes to a data descriptor)
  const end = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = buffer.readUInt16LE(end + 10);
  let at = buffer.readUInt32LE(end + 16);
  for (let index = 0; index < count; index += 1) {
    const method = buffer.readUInt16LE(at + 10);
    const size = buffer.readUInt32LE(at + 20);
    const nameLength = buffer.readUInt16LE(at + 28);
    const extra = buffer.readUInt16LE(at + 30);
    const comment = buffer.readUInt16LE(at + 32);
    const local = buffer.readUInt32LE(at + 42);
    const name = buffer.toString('utf8', at + 46, at + 46 + nameLength);
    const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
    const data = buffer.subarray(start, start + size);
    out.set(name, (method === 8 ? inflateRawSync(data) : data).toString('utf8'));
    at += 46 + nameLength + extra + comment;
  }
  return out;
}

describe('reading a deck', () => {
  it('reads front matter, slides split outside fences, directives, titles, notes and ids', () => {
    const deck = parseDeck(DECK);
    expect(deck.front).toEqual({ title: 'Spring launch', author: 'Ann', theme: 'light', size: '16:9', numbers: true, logoAt: 'top-right', skipTitle: true });
    expect(deck.frontProblems).toEqual([]);
    expect(deck.slides.map((slide) => slide.id)).toEqual(['intro', 'goals', 'before-and-after', 'flow', 'numbers']);
    expect(deck.slides.map((slide) => slide.layout)).toEqual(['title', 'content', 'two-column', 'image', 'content']);
    expect(deck.slides.map((slide) => slide.idGiven)).toEqual([true, false, false, true, false]);
    const goals = deck.slides[1];
    expect(goals?.notes).toBe('Say the\nnumber twice.');
    expect(goals?.markdown.startsWith('# Goals')).toBe(true);
    expect(goals?.markdown).not.toContain('notes');
    expect(goals?.title).toBe('Goals');
    expect(goals?.line).toBe(DECK.split('\n').indexOf('# Goals') + 1);
    expect(deck.slides[2]?.markdown).toContain('<!-- column -->');
    expect(deck.slides[4]?.markdown).toContain('const x = 1;\n---');
    expect(deck.slides[3]?.embeds).toBe(1);
    expect(deck.slides[4]?.embeds).toBe(1);
  });

  it('reads bad front matter and decks without any', () => {
    expect(parseDeck('---\ntheme: neon\nsize: 21:9\n---\n# A').frontProblems).toHaveLength(2);
    expect(parseDeck('---\n: : [\n---\n# A').frontProblems[0]).toMatch(/not valid YAML/);
    expect(parseDeck('---\n- a\n---\n# A').frontProblems[0]).toMatch(/key: value/);
    expect(parseDeck('---\n---\n# A').slides).toHaveLength(1);
    const plain = parseDeck('# One\n---\n# One\n---\n');
    expect(plain.front).toEqual({ theme: 'light', size: '16:9', numbers: true, logoAt: 'top-right', skipTitle: true });
    expect(plain.slides.map((slide) => slide.id)).toEqual(['one', 'one-2', 's3']);
    expect(splitDeck('# A').parts).toEqual([{ start: 0, end: 3 }]);
    expect(parseDeck('---\ndate: 2026-03-01\ntitle: 5\n---\n# A').front).toMatchObject({ date: '2026-03-01', title: '5' });
  });

  it('writes the ids slides are addressed by, once', () => {
    const normal = normalizeDeck(DECK);
    expect(normal).toContain('<!-- slide: goals -->\n# Goals');
    expect(normal).toContain('<!-- slide: before-and-after -->\n<!-- layout: two-column -->');
    expect(normalizeDeck(normal)).toBe(normal);
    expect(parseDeck(normal).slides.every((slide) => slide.idGiven)).toBe(true);
    // everything else stays as it was
    expect(normal.replace(/<!-- slide: (goals|before-and-after|numbers) -->\n/g, '')).toBe(DECK);
    expect(normalizeDeck('# A\n---')).toBe('<!-- slide: a -->\n# A\n---\n<!-- slide: s2 -->\n');
  });

  it('outlines a deck and gives its search text', () => {
    const outline = deckOutline(DECK);
    expect(outline).toMatchObject({ title: 'Spring launch', theme: 'light', size: '16:9' });
    expect(outline.slides[1]).toEqual({ n: 2, id: 'goals', layout: 'content', title: 'Goals', words: 12, notes: true, embeds: 0 });
    const text = deckText(DECK);
    expect(text).toContain('Spring launch');
    expect(text).toContain('Ship the beta');
    expect(text).toContain('number twice');
    expect(text).toContain('Monthly sales');
    expect(deckText('# A\n\n```widget\n{"widget": "widgets/x"}\n```')).toContain('widgets/x');
  });
});

describe('changing a deck by slide id', () => {
  it('reads a slide, and names the ids when one is unknown', () => {
    const read = readSlide(DECK, 'goals');
    expect(read.ok && read.slide.notes).toBe('Say the\nnumber twice.');
    expect(read.ok && read.index).toBe(2);
    const missing = readSlide(DECK, 'nope');
    expect(missing.ok ? '' : missing.problem).toMatch(/intro, goals, before-and-after, flow, numbers/);
  });

  it('replaces a slide\'s Markdown, layout or notes, keeping what isn\'t given', () => {
    const done = replaceSlide(DECK, 'goals', { markdown: '# Aims\n\n- One' });
    if (!done.ok) { throw new Error(done.problem); }
    const slide = parseDeck(done.source).slides[1];
    expect(slide).toMatchObject({ id: 'goals', title: 'Aims', notes: 'Say the\nnumber twice.', layout: 'content' });
    const layout = replaceSlide(done.source, 'goals', { layout: 'quote', notes: '' });
    if (!layout.ok) { throw new Error(layout.problem); }
    expect(parseDeck(layout.source).slides[1]).toMatchObject({ layout: 'quote', notes: '', markdown: '# Aims\n\n- One' });
    const fromText = replaceSlide(DECK, 'intro', { markdown: '<!-- layout: section -->\n<!-- slide: other -->\n# Part one\n<!-- notes: hi --> ' });
    if (!fromText.ok) { throw new Error(fromText.problem); }
    expect(parseDeck(fromText.source).slides[0]).toMatchObject({ id: 'intro', layout: 'section', notes: 'hi', markdown: '# Part one' });
    expect(replaceSlide(DECK, 'goals', { markdown: '# A\n\n---\n\n# B' })).toMatchObject({ ok: false, problem: matching(/more than one slide/) });
    expect(replaceSlide(DECK, 'goals', { layout: 'wide' })).toMatchObject({ ok: false, problem: matching(/not a layout/) });
    expect(replaceSlide(DECK, 'zzz', {})).toMatchObject({ ok: false });
    const notes = setSlideNotes(DECK, 'flow', 'Point at --> the arrow');
    expect(notes.ok && parseDeck(notes.source).slides[3]?.notes).toBe('Point at - -> the arrow');
  });

  it('inserts slides at the start, the end and after one, with ids made or given', () => {
    const end = insertSlide(DECK, 'end', { markdown: '# Thanks' });
    if (!end.ok) { throw new Error(end.problem); }
    expect(end.id).toBe('thanks');
    expect(parseDeck(end.source).slides.map((slide) => slide.id).at(-1)).toBe('thanks');
    const start = insertSlide(end.source, 'start', { markdown: '# Thanks', layout: 'section' });
    expect(start.ok && start.id).toBe('thanks-2');
    expect(start.ok && parseDeck(start.source).slides[0]).toMatchObject({ id: 'thanks-2', layout: 'section' });
    const after = insertSlide(DECK, 'goals', { markdown: 'Plain text', id: 'middle', notes: 'n' });
    if (!after.ok) { throw new Error(after.problem); }
    expect(parseDeck(after.source).slides.map((slide) => slide.id)).toEqual(['intro', 'goals', 'middle', 'before-and-after', 'flow', 'numbers']);
    expect(insertSlide(DECK, 'goals', { markdown: '# X', id: 'Bad Id' })).toMatchObject({ ok: false, problem: matching(/can't be a slide id/) });
    expect(insertSlide(DECK, 'goals', { markdown: '# X', id: 'intro' })).toMatchObject({ ok: false, problem: matching(/already a slide/) });
    expect(insertSlide(DECK, 'nowhere', { markdown: '# X' })).toMatchObject({ ok: false, problem: matching(/not start, end/) });
    expect(insertSlide(DECK, 'end', { markdown: '# X\n---\n# Y' })).toMatchObject({ ok: false });
    // an empty deck's one empty slide is replaced, a deck without front matter starts at its first line
    const empty = insertSlide('', 'end', { markdown: '# First' });
    expect(empty.ok && empty.source).toBe('<!-- slide: first -->\n\n# First\n');
    const top = insertSlide('# A', 'start', { markdown: '# B' });
    expect(top.ok && parseDeck(top.source).slides.map((slide) => slide.id)).toEqual(['b', 'a']);
    const tail = insertSlide('# A', 'end', { markdown: '# B' });
    expect(tail.ok && parseDeck(tail.source).slides.map((slide) => slide.title)).toEqual(['A', 'B']);
  });

  it('moves and removes slides', () => {
    const moved = moveSlide(DECK, 'numbers', 'intro');
    if (!moved.ok) { throw new Error(moved.problem); }
    expect(parseDeck(moved.source).slides.map((slide) => slide.id)).toEqual(['intro', 'numbers', 'goals', 'before-and-after', 'flow']);
    const first = moveSlide(DECK, 'flow', 'start');
    expect(first.ok && parseDeck(first.source).slides.map((slide) => slide.id)[0]).toBe('flow');
    const last = moveSlide(DECK, 'intro', 'end');
    expect(last.ok && parseDeck(last.source).slides.map((slide) => slide.id).at(-1)).toBe('intro');
    expect(last.ok && parseDeck(last.source).front.title).toBe('Spring launch');
    expect(moveSlide(DECK, 'intro', 'intro')).toMatchObject({ ok: false });
    expect(moveSlide(DECK, 'intro', 'gone')).toMatchObject({ ok: false });
    expect(moveSlide(DECK, 'gone', 'end')).toMatchObject({ ok: false });
    const removed = removeSlide(DECK, 'goals');
    expect(removed.ok && parseDeck(removed.source).slides.map((slide) => slide.id)).toEqual(['intro', 'before-and-after', 'flow', 'numbers']);
    const tail = removeSlide(DECK, 'numbers');
    expect(tail.ok && parseDeck(tail.source).slides).toHaveLength(4);
    expect(removeSlide('# Only', 'only')).toMatchObject({ ok: false, problem: matching(/at least one/) });
    expect(removeSlide(DECK, 'gone')).toMatchObject({ ok: false });
  });

  it('sets the deck\'s title, theme and size in its front matter', () => {
    const styled = setDeckStyle(DECK, { theme: 'dark', size: '4:3', title: 'Launch' });
    if (!styled.ok) { throw new Error(styled.problem); }
    expect(parseDeck(styled.source).front).toMatchObject({ title: 'Launch', theme: 'dark', size: '4:3', author: 'Ann' });
    const made = setDeckStyle('# A', { theme: 'classic' });
    expect(made.ok && made.source).toBe('---\ntheme: classic\n---\n\n# A');
    expect(setDeckStyle(DECK, { theme: 'neon' })).toMatchObject({ ok: false });
    expect(setDeckStyle(DECK, { size: '21:9' })).toMatchObject({ ok: false });
    expect(setDeckStyle('---\na: [\n---\n# A', { theme: 'dark' })).toMatchObject({ ok: false, problem: matching(/not valid YAML/) });
    expect(slideText('x', 'content', '', 'n')).toBe('<!-- slide: x -->\n\n\n<!-- notes: n -->\n');
  });
});

describe('checking a deck', () => {
  it('finds nothing wrong with a good deck', async () => {
    expect((await checkDeck(DECK, deps)).filter((problem) => problem.severity === 'error')).toEqual([]);
  });

  it('lists front matter, ids, layouts, fences, pictures, raw HTML, columns, words and empty slides', async () => {
    const words = Array.from({ length: 100 }, (_, index) => `word${String(index)}`).join(' ');
    const source = `---\ntheme: neon\n---\n<!-- slide: Bad_Id -->\n<!-- layout: wide -->\n# A\n\n<div>raw</div>\n\n![x](https://example.com/x.png) ![y](local.png)\n\n---\n<!-- slide: dup -->\n<!-- layout: two-column -->\n# B\n\n\`\`\`mermaid\nflowchart LR\n  A -->\n\`\`\`\n\n\`\`\`widget\nnope\n\`\`\`\n\n---\n<!-- slide: dup -->\n${words}\n\n<!-- column -->\n\n---\n\n---\n<!-- layout: image -->\n# Nothing\n`;
    const problems = await checkDeck(source, deps);
    const messages = problems.map((problem) => problem.message).join('\n');
    expect(messages).toMatch(/theme/);
    expect(messages).toMatch(/Bad_Id/);
    expect(messages).toMatch(/"wide" is not a layout/);
    expect(messages).toMatch(/Two slides have the id "dup"/);
    expect(messages).toMatch(/on the web/);
    expect(messages).toMatch(/not a resource uri/);
    expect(messages).toMatch(/Raw HTML/);
    expect(messages).toMatch(/has 1 column of 2/);
    expect(messages).toMatch(/only splits a two-column, three-column or comparison slide/);
    expect(messages).toMatch(/100 words/);
    expect(messages).toMatch(/Slide 4 is empty/);
    expect(messages).toMatch(/image slide has no picture/);
    const diagram = problems.find((problem) => problem.message.startsWith('In the diagram'));
    expect(diagram).toMatchObject({ severity: 'error', where: 'slide dup', line: source.split('\n').indexOf('```mermaid') + 1 + 2 });
    expect(problems.some((problem) => problem.where === 'slide dup' && /widget/i.test(problem.message))).toBe(true);
  });

  it('says an empty deck has no slides', async () => {
    expect(await checkDeck('', deps)).toEqual([{ severity: 'error', message: matching(/no slides/) }]);
  });

  it('measures each slide and says which are too full, by how much', async () => {
    const bullets = Array.from({ length: 40 }, (_, index) => `- Point number ${String(index + 1)}`).join('\n');
    const source = `<!-- slide: short -->\n# Short\n\n- One\n\n---\n<!-- slide: long -->\n# Long\n\n${bullets}\n\n---\n<!-- slide: pic -->\n<!-- layout: image -->\n# Picture\n\n![p](hub://resources/p.png)\n`;
    const measured = await measureDeck(parseDeck(source).front, parseDeck(source).slides);
    if ('problem' in measured) { throw new Error(measured.problem); }
    expect(measured.fullness.map((one) => one.height > one.room)).toEqual([false, true, false]);
    const problems = await checkDeck(source, deps);
    const full = problems.filter((problem) => /too full/.test(problem.message));
    expect(full).toHaveLength(1);
    expect(full[0]).toMatchObject({ severity: 'warning', where: 'slide long', line: 7, message: matching(/\d+% taller than the slide/) });
  });
});

describe('a deck\'s files', () => {
  it('makes a PDF with one page per slide', async () => {
    const made = await makeDeckFile({ title: 'Deck', source: DECK, format: 'pdf' }, outside());
    if ('problem' in made) { throw new Error(made.problem); }
    expect(made.pages).toBe(5);
    expect(Buffer.from(made.bytes.slice(0, 5)).toString()).toBe('%PDF-');
  });

  it('draws one slide as a PNG of the slide\'s shape, in every theme and size', async () => {
    for (const [theme, size, ratio] of [['light', '16:9', 16 / 9], ['dark', '4:3', 4 / 3], ['classic', '16:9', 16 / 9]] as const) {
      const source = DECK.replace('theme: light', `theme: ${theme}`).replace('"16:9"', `"${size}"`);
      const made = await makeDeckFile({ title: 'Deck', source, format: 'png', page: 4, width: 960 }, outside());
      if ('problem' in made) { throw new Error(made.problem); }
      expect(made.width).toBe(960);
      expect((made.width ?? 0) / (made.height ?? 1)).toBeCloseTo(ratio, 1);
      expect(made.pages).toBe(5);
    }
    const past = await makeDeckFile({ title: 'Deck', source: '# One', format: 'png', page: 9 }, outside());
    expect('problem' in past ? past.problem : past.width).toBe(1280);
  });

  it('makes an editable PowerPoint file: text boxes, notes, a table and pictures', async () => {
    const source = `${DECK}\n---\n<!-- layout: section -->\n# Part two\n\nMore\n\n---\n<!-- layout: quote -->\n> To be $x$\n\n$$\ny\n$$\n\n---\n<!-- layout: blank -->\n![p](hub://resources/p.png) ![s](hub://resources/s.svg) ![g](hub://resources/gone.png) ![b](hub://resources/b.bmp)\n\n![solo](hub://resources/solo.png)\n\n- [x] done\n- [ ] todo\n\n3. three\n4. four\n\n***\n\n\`\`\`widget\nbad\n\`\`\`\n`;
    const made = await makeDeckFile({ title: 'Deck', source, format: 'pptx' }, outside());
    if ('problem' in made) { throw new Error(made.problem); }
    expect(made.pages).toBe(8);
    expect(made.notes).toContain('PowerPoint holds the maths as its LaTeX text.');
    const entries = zipEntries(made.bytes);
    expect(zipEntry(made.bytes, 'ppt/slides/slide1.xml')).toContain('<a:t>Spring launch</a:t>');
    expect(entries.get('ppt/slides/slide2.xml')).toContain('Ship the beta to ');
    expect([...entries.keys()].some((name) => name.startsWith('ppt/notesSlides/'))).toBe(true);
    expect([...entries.values()].some((xml) => xml.includes('number twice'))).toBe(true);
    expect([...entries.keys()].some((name) => name.startsWith('ppt/media/'))).toBe(true);
    expect(entries.get('ppt/slides/slide5.xml')).toContain('<a:tbl>');
    expect(entries.get('ppt/presentation.xml')).toContain('cx="12192000"');
  });

  it('makes one HTML file with every slide and nothing fetched', async () => {
    const made = await makeDeckFile({ title: 'Deck', source: DECK, format: 'html' }, outside());
    if ('problem' in made) { throw new Error(made.problem); }
    const html = new TextDecoder().decode(made.bytes);
    for (const id of ['intro', 'goals', 'before-and-after', 'flow', 'numbers']) { expect(html).toContain(`id="${id}"`); }
    expect(html).toContain('<svg');
    expect(html).toContain('class="columns"');
    expect(html).not.toContain('number twice');
    expect(html).not.toMatch(/src="https?:/);
    expect(made.mime).toBe('text/html');
  });

  it('gives the Markdown as it is, and notes what couldn\'t be drawn', async () => {
    const md = await makeDeckFile({ title: 'Deck', source: DECK, format: 'md' }, outside());
    expect('problem' in md ? '' : new TextDecoder().decode(md.bytes)).toBe(DECK);
    const failing = await makeDeckFile({ title: 'Deck', source: DECK, format: 'pdf' }, outside({ browserMermaid: () => Promise.resolve(undefined), widget: () => Promise.resolve({ problem: 'no widgets' }) }));
    expect('problem' in failing ? '' : failing.pages).toBe(5);
    const pictures = await makeDeckFile({ title: 'Deck', source: '# P\n\n![p](hub://r/p.png) ![s](hub://r/s.svg) ![b](hub://r/b.bmp) ![g](hub://r/gone.png)', format: 'pdf' }, outside());
    expect('problem' in pictures ? '' : pictures.pages).toBe(1);
  });
});
