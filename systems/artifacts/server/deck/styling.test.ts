/**
 * Deck styling: the look (themes, custom colours, fonts, scale) and brand in front matter, per-slide looks, picture
 * placement, layouts, callouts, panels and table looks, read the same way by the slide design, written by the ops,
 * checked (contrast, bad values), and drawn by every renderer: Typst markup and a real compile, a PowerPoint file
 * opened as the zip it is (masters, backgrounds, pictures, native charts), and one HTML file.
 */
import { inflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { boxColors, calloutColors, contrast, contrastOn, DECK_FONTS, DECK_THEMES, FONT_FACES, hexColor, panelLook, pptFontScheme, readDim, readFill, readPictureAlt, readPptFontScheme, resolveLook, THEME_PRESETS, type FontKey } from '../../shared/deck-look.ts';
import type { CheckDeps } from '../check.ts';
import { readImportHere } from '../import/read.ts';
import { parseSlide } from '../markdown/parse.ts';
import type { Outside } from '../pipeline.ts';
import { slideDesign } from './design.ts';
import { checkDeck, insertSlide, makeDeckFile, parseDeck, readSlide, replaceSlide, setDeckBrand, setDeckStyle } from './index.ts';
import { makeSlides, placedSize } from './make.ts';
import { dropDanglingOverrides, dropUndefinedAxisIds } from './pptx-tidy.ts';
import { compileTypst } from '../render/offload.ts';
import { deckTypst } from './typst.ts';

const PHOTO = '<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="800"><rect width="1200" height="800" fill="#0ea5e9"/></svg>';
const LOGO = '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="40"><rect width="120" height="40" fill="#e11d48"/></svg>';
const CHART = '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="200"><rect width="400" height="200" fill="#4b5fd0"/></svg>';
const SHEET = 'rec_01JSHE0000000000000000000';

/** An outside with pictures, a widget drawer and a sheet's range as a table. */
function outside(over: Partial<Outside> = {}): Outside {
  return {
    browserMermaid: () => Promise.resolve(undefined),
    widget: () => Promise.resolve({ svg: CHART, width: 400, height: 200, title: 'Sales', readAt: Date.UTC(2026, 11, 1) }),
    resource: (uri) => Promise.resolve({ bytes: new TextEncoder().encode(uri.includes('logo') ? LOGO : PHOTO), mime: 'image/svg+xml' }),
    sheetTable: () => Promise.resolve({
      columns: [{ name: 'c1', label: 'Month', kind: 'text', nullable: false }, { name: 'c2', label: 'Budget', kind: 'integer', nullable: false }, { name: 'c3', label: 'Actual', kind: 'integer', nullable: false }],
      rows: [['Jan', 120, 110], ['Feb', 130, 142]], offset: 0, total: 2, truncated: false, sort: [],
    }),
    ...over,
  };
}

/** A matcher for text matching a pattern, typed as what it stands in for. */
const matching = (pattern: RegExp): unknown => expect.stringMatching(pattern);

const deps: CheckDeps = { mermaid: () => Promise.resolve({ ok: true, type: 'flowchart-v2' }) };

/** Every entry of a zip by name. */
function zipEntries(zip: Uint8Array): Map<string, string> {
  const buffer = Buffer.from(zip);
  const out = new Map<string, string>();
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

const DECK = `---
title: Tour
theme: paper
accent: "#0f766e"
headingFont: condensed
scale: large
footer: ACME review
logo: hub://resources/logo.svg
logoAt: bottom-left
---

<!-- slide: cover -->
<!-- layout: title-image -->
# Spring launch

March

![Hills](hub://resources/hills.svg)

---

<!-- slide: number -->
<!-- layout: big-number -->
# 42%

of new customers came from referrals

---

<!-- slide: three -->
<!-- layout: three-column -->
# Pillars

A

<!-- column -->

B

<!-- column -->

C

---

<!-- slide: compare -->
<!-- layout: comparison -->
# Before and after

## Before
- Manual

<!-- column -->

## After
- Live

---

<!-- slide: agenda -->
<!-- layout: agenda -->
# Agenda

- One
- Two

---

<!-- slide: notes -->
# Notes

> [!tip] Pro tip
> Share it.

> Just a quote.

<!-- box: accent -->
**Goal:** fifty.
<!-- /box -->

<!-- table: striped -->
| Month | Sales |
|:--|--:|
| Jan | 10 |
| Feb | 14 |

---

<!-- slide: split -->
# The view

- Clear

![bg right:40% contain](hub://resources/hills.svg)

---

<!-- slide: backdrop -->
<!-- layout: section -->
<!-- dim: 45% -->
# Part two

![bg](hub://resources/city.svg)

---

<!-- slide: own -->
<!-- background: gradient:#0f766e,#1e3a8a -->
<!-- color: #ffffff -->
<!-- align: center -->
# Its own

Text

---

<!-- slide: chart -->
# Budget

\`\`\`widget
{"sheet": "${SHEET}", "range": "Budget!A1:C3", "chart": "stacked", "title": "Budget", "legend": "top", "axis": {"format": "$#,##0"}}
\`\`\`

![w:300 Small](hub://resources/hills.svg)
`;

describe('the look and the slide dialect', () => {
  it('reads colours, fills, dims and picture words', () => {
    expect(hexColor('#ABC')).toBe('#aabbcc');
    expect(hexColor('blue')).toBeUndefined();
    expect(readFill('gradient:#000,#ffffff')).toEqual({ kind: 'gradient', from: '#000000', to: '#ffffff' });
    expect(readFill('gradient:#000')).toBeUndefined();
    expect(readDim('40%')).toBe(0.4);
    expect(readDim('2')).toBeUndefined();
    expect(readPictureAlt('bg right:40% contain A hill')).toEqual({ bg: true, side: 'right', share: 0.4, fit: 'contain', alt: 'A hill' });
    expect(readPictureAlt('bg fit')).toMatchObject({ bg: true, fit: 'contain' });
    expect(readPictureAlt('w:400 Team')).toEqual({ bg: false, width: 400, alt: 'Team' });
    // a size it was given holds, except where the slide has no room for it: then it shrinks whole
    const budget = { width: 800, height: 300 };
    expect(placedSize({ width: 400, height: 400 }, { width: 800 }, budget, 400)).toEqual({ width: 400, height: 400 });
    expect(placedSize({ width: 400, height: 200 }, { width: 800 }, budget, 400)).toEqual({ width: 600, height: 300 });
    expect(placedSize({ width: 400, height: 400 }, { height: 800 }, budget, 400)).toEqual({ width: 400, height: 400 });
    expect(readPictureAlt('right Team')).toEqual({ bg: false, alt: 'right Team' });
    expect(readPictureAlt('fit')).toEqual({ bg: false, grow: true, alt: '' });
  });

  it('gives every theme readable text and accent, and works out shades, callouts and panels', () => {
    for (const theme of DECK_THEMES) {
      const look = resolveLook({ theme });
      expect(contrastOn(look.text, look.fill), theme).toBeGreaterThanOrEqual(4.5);
      expect(contrastOn(look.accent, look.fill), theme).toBeGreaterThanOrEqual(3);
      expect(contrast(look.onAccent, look.accent), theme).toBeGreaterThanOrEqual(3);
    }
    expect(THEME_PRESETS.classic.font).toBe('book');
    const look = resolveLook({ theme: 'light', accent: '#ff0000', font: 'serif', scale: 'large' });
    expect(look).toMatchObject({ accent: '#ff0000', heading: { typst: 'Lora' }, font: { name: 'Lora' }, scale: 1.14 });
    expect(resolveLook({ theme: 'bold' }).heading).toMatchObject({ name: 'Barlow Condensed', typst: 'Barlow' });
    expect(calloutColors('warning', look).label).toBe('Warning');
    expect(boxColors('accent', look)).toEqual({ fill: '#ff0000', text: look.onAccent });
    expect(boxColors('#000000', look).text).toBe('#ffffff');
  });

  it('reads front matter look and brand, and each slide\'s own look', () => {
    const deck = parseDeck(DECK);
    expect(deck.frontProblems).toEqual([]);
    expect(deck.front).toMatchObject({ theme: 'paper', accent: '#0f766e', headingFont: 'condensed', scale: 'large', footer: 'ACME review', logo: 'hub://resources/logo.svg', logoAt: 'bottom-left', numbers: true, skipTitle: true });
    const own = deck.slides.find((slide) => slide.id === 'own');
    expect(own?.style).toEqual({ background: 'gradient:#0f766e,#1e3a8a', color: '#ffffff', align: 'center' });
    expect(own?.markdown).not.toContain('background');
    expect(deck.slides.find((slide) => slide.id === 'backdrop')?.style.dim).toBe(0.45);
    const bad = parseDeck('---\ntheme: neon\naccent: red\nbackground: "gradient:#fff"\nfont: comic\nnumbers: maybe\n---\n<!-- dim: 3 -->\n<!-- color: white -->\n<!-- align: right -->\n<!-- background: https://x/y.png -->\n# A');
    expect(bad.frontProblems).toHaveLength(5);
    expect(bad.slides[0]?.styleProblems.map((problem) => problem.message).join('\n')).toMatch(/not a dim[\s\S]*not a colour[\s\S]*not an alignment[\s\S]*not a background/);
  });

  it('lays slides out: title, columns, callouts, panels, table looks and pictures', () => {
    const deck = parseDeck(DECK);
    const design = (id: string) => {
      const slide = deck.slides.find((one) => one.id === id);
      if (slide === undefined) { throw new Error(id); }
      return slideDesign(slide, parseSlide(slide.markdown));
    };
    expect(design('cover').split).toMatchObject({ url: 'hub://resources/hills.svg', side: 'right', share: 0.45 });
    expect(design('number').title?.type).toBe('heading');
    expect(design('three').columns).toHaveLength(3);
    const notes = design('notes').columns[0] ?? [];
    expect(notes.map((segment) => segment.kind)).toEqual(['callout', 'flow', 'box', 'table']);
    expect(notes[0]).toMatchObject({ kind: 'callout', callout: 'tip', title: 'Pro tip' });
    expect(notes[3]).toMatchObject({ kind: 'table', look: 'striped' });
    expect(design('split').split).toMatchObject({ side: 'right', share: 0.4, fit: 'contain' });
    expect(design('backdrop')).toMatchObject({ backdrop: { url: 'hub://resources/city.svg', fit: 'cover' }, dim: 0.45 });
    expect(design('own')).toMatchObject({ fill: { kind: 'gradient' }, color: '#ffffff', align: 'center' });
    expect(design('chart').sizes.get('hub://resources/hills.svg')).toMatchObject({ width: 300 });
  });
});

describe('the ops', () => {
  it('set the deck\'s look and brand in its front matter, and refuse what isn\'t one', () => {
    const styled = setDeckStyle('# A', { theme: 'ocean', accent: '#F59E0B', background: 'gradient:#000,#111', font: 'rounded', scale: 'small' });
    expect(styled.ok && parseDeck(styled.source).front).toMatchObject({ theme: 'ocean', accent: '#f59e0b', background: 'gradient:#000,#111', font: 'rounded', scale: 'small' });
    const cleared = styled.ok ? setDeckStyle(styled.source, { accent: null, background: null }) : styled;
    expect(cleared.ok && parseDeck(cleared.source).front.accent).toBeUndefined();
    expect(setDeckStyle('# A', { accent: 'red' })).toMatchObject({ ok: false, problem: matching(/not a colour/) });
    expect(setDeckStyle('# A', { font: 'comic' })).toMatchObject({ ok: false });
    const branded = setDeckBrand('# A', { footer: 'ACME', numbers: false, logo: 'hub://resources/logo.png', logoAt: 'bottom-left', skipTitle: false });
    expect(branded.ok && parseDeck(branded.source).front).toMatchObject({ footer: 'ACME', numbers: false, logo: 'hub://resources/logo.png', logoAt: 'bottom-left', skipTitle: false });
    expect(setDeckBrand('# A', { logo: 'https://x/logo.png' })).toMatchObject({ ok: false });
    const gone = branded.ok ? setDeckBrand(branded.source, { footer: null, logo: null }) : branded;
    expect(gone.ok && parseDeck(gone.source).front.footer).toBeUndefined();
  });

  it('write a slide\'s own look from args or its Markdown, keep it, and remove it with null', () => {
    const made = insertSlide('# A', 'end', { markdown: '# B', background: '#0f172a', color: '#ffffff', dim: 0.3, align: 'center' });
    if (!made.ok) { throw new Error(made.problem); }
    expect(made.source).toContain('<!-- background: #0f172a -->\n<!-- dim: 0.3 -->\n<!-- color: #ffffff -->\n<!-- align: center -->');
    const kept = replaceSlide(made.source, made.id, { markdown: '# B again' });
    expect(kept.ok && readSlide(kept.source, made.id)).toMatchObject({ slide: { style: { background: '#0f172a', color: '#ffffff' } } });
    const removed = kept.ok ? replaceSlide(kept.source, made.id, { background: null, align: null }) : kept;
    expect(removed.ok && readSlide(removed.source, made.id)).toMatchObject({ slide: { style: { color: '#ffffff', dim: 0.3 } } });
    expect(removed.ok && removed.source).not.toContain('background:');
    const fromText = replaceSlide(made.source, made.id, { markdown: '<!-- background: gradient:#000,#fff -->\n# C' });
    expect(fromText.ok && readSlide(fromText.source, made.id)).toMatchObject({ slide: { style: { background: 'gradient:#000,#fff' } } });
    expect(replaceSlide(made.source, made.id, { color: 'white' })).toMatchObject({ ok: false });
    expect(replaceSlide(made.source, made.id, { layout: 'big-number' }).ok).toBe(true);
  });
});

describe('the check', () => {
  it('finds nothing wrong with the tour', async () => {
    expect((await checkDeck(DECK, deps)).filter((problem) => problem.severity === 'error')).toEqual([]);
  });

  it('warns on poor contrast, bad looks, columns, table looks and extra background pictures', async () => {
    const source = '---\nbackground: "#ffffff"\ntext: "#eeeeee"\naccent: "#fafafa"\nlogo: https://x/logo.png\n---\n<!-- color: #fefefe -->\n<!-- dim: 5 -->\n# A\n\n<!-- table: fancy -->\n| a |\n|--|\n| 1 |\n\n![bg](hub://r/a.png) ![bg](hub://r/b.png)\n\n---\n<!-- layout: three-column -->\n<!-- color: #fefefe -->\n# B\n\nx\n\n<!-- column -->\n\ny\n\n---\n<!-- layout: big-number -->\nNo heading\n';
    const messages = (await checkDeck(source, deps)).map((problem) => `${problem.severity}: ${problem.message}`).join('\n');
    expect(messages).toMatch(/warning: The text colour #eeeeee reads poorly/);
    expect(messages).toMatch(/warning: The accent colour #fafafa/);
    expect(messages).toMatch(/error: The logo "https:\/\/x\/logo.png" is not a resource uri/);
    expect(messages).toMatch(/text colour #fefefe reads poorly on the background of slide b/);
    // slide a has a picture behind its text, whose colours aren't known
    expect(messages).not.toMatch(/background of slide a/);
    expect(messages).toMatch(/error: "5" is not a dim/);
    expect(messages).toMatch(/"fancy" is not a table look/);
    expect(messages).toMatch(/1 more are left out/);
    expect(messages).toMatch(/three-column slide has 2 columns of 3/);
    expect(messages).toMatch(/big-number slide shows its first heading/);
    expect(messages).not.toMatch(/Raw HTML/);
  });
});

describe('the renderers', () => {
  it('write Typst with the look, page backgrounds, brand, layouts and panels, and compile it', async () => {
    const deck = parseDeck(DECK);
    const made = await makeSlides(deck.front, deck.slides, outside());
    const typst = deckTypst(deck.front, made.map((one) => ({ ...one, assets: { fences: new Map(), images: new Map() }, pictures: { backdrop: { name: 'f/b.svg', width: 900, height: 600 } } })), { logo: { name: 'f/l.svg', width: 90, height: 30 } });
    const source = typst.source;
    expect(source).toContain('font: ("Barlow", "Inter")');
    expect(source).toContain('size: 25.1pt');
    expect(source).toContain('gradient.linear(rgb("#0f766e"), rgb("#1e3a8a")');
    expect(source).toContain('fill: rgb(0, 0, 0, 45%)');
    expect(source).toContain('[ACME review]');
    expect(source).toContain('foreground: place(bottom + left');
    expect(source).toMatch(/#page\(footer: none[^)]*\)/);
    expect(source).toContain('size: 125.4pt');
    expect(source).toContain('#grid(columns: (1fr, 1fr, 1fr)');
    expect(source).toContain('radius: 50%');
    expect(source).toContain('[Pro tip]');
    expect(source).toContain('calc.even(y)');
    expect(source).toContain('block(width: 480pt');
    const pdf = await makeDeckFile({ title: 'Tour', source: DECK, format: 'pdf' }, outside());
    if ('problem' in pdf) { throw new Error(pdf.problem); }
    expect(pdf.pages).toBe(10);
    const png = await makeDeckFile({ title: 'Tour', source: DECK, format: 'png', page: 8, width: 480 }, outside());
    expect('problem' in png ? png.problem : png.width).toBe(480);
  });

  it('draw charts in the colours of what they stand on: the slide, a panel, or paper of their own over a picture', async () => {
    const fence = (title: string) => `\`\`\`widget\n{"widget":"widgets/sales","title":"${title}"}\n\`\`\`\n`;
    const source = `---\ntheme: dark\n---\n\n# One\n\n${fence('slide')}\n---\n\n# Two\n\n<!-- box: #ffffff -->\n\n${fence('panel')}\n<!-- /box -->\n\n---\n\n<!-- background: hub://resources/photo.svg -->\n\n# Three\n\n${fence('photo')}`;
    const grounds = new Map<string, string | undefined>();
    const drawing = outside({ widget: (embed, _size, ground) => { grounds.set(embed.title ?? '', ground?.background); return Promise.resolve({ svg: CHART, width: 400, height: 200, title: 'Sales', readAt: 0 }); } });
    const { front, slides } = parseDeck(source);
    const made = await makeSlides(front, slides, drawing);
    expect([...grounds]).toEqual([['slide', '#0f172a'], ['panel', '#ffffff'], ['photo', undefined]]);
    const [first] = made;
    if (first === undefined) { throw new Error('No slide.'); }
    const offset = [...first.embeds.fences.keys()][0] ?? 0;
    const typst = deckTypst(front, [{ ...first, assets: { fences: new Map([[offset, { name: 'f/c.svg', width: 300, height: 150, caption: 'Sales' }]]), images: new Map() }, pictures: {} }]);
    // the caption is in the deck's own secondary colour
    expect(typst.source).toContain(`fill: rgb("${resolveLook({ theme: 'dark' }).dim}"))[Sales]`);
  });

  it('draw a table across the slide, its columns as wide as what they hold asks, alike in PDF and PowerPoint', async () => {
    const source = '# Costs\n\n| Item | What it is for |\n| --- | --- |\n| Beans | Two roasts for the cafes and one for the shop |\n\n<!-- table: striped -->\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n';
    const { front, slides } = parseDeck(source);
    const typst = deckTypst(front, (await makeSlides(front, slides, outside())).map((one) => ({ ...one, assets: { fences: new Map(), images: new Map() }, pictures: {} }))).source;
    const shares = [...typst.matchAll(/columns: \(([\d.]+)fr, ([\d.]+)fr,\)/g)].map((match) => [Number(match[1]), Number(match[2])] as const);
    expect(shares).toHaveLength(2);
    expect(shares[1]).toEqual([50, 50]);
    const [narrow, wide] = shares[0] ?? [0, 0];
    expect(wide).toBeGreaterThan(narrow * 3);
    const made = await makeDeckFile({ title: 'Costs', source, format: 'pptx' }, outside());
    if ('problem' in made) { throw new Error(made.problem); }
    const cols = [...(zipEntries(made.bytes).get('ppt/slides/slide1.xml') ?? '').matchAll(/<a:gridCol w="(\d+)"/g)].map((match) => Number(match[1]));
    expect((cols[0] ?? 0) / ((cols[0] ?? 0) + (cols[1] ?? 0)) * 100).toBeCloseTo(narrow, 0);
    expect(((cols[0] ?? 0) + (cols[1] ?? 0)) / 12_700).toBeCloseTo(864, 0);
  });

  it('caption a chart with when its data was read, but not one whose numbers came with a file', async () => {
    const fence = (asOf: string) => `# One\n\n\`\`\`widget\n{"sheet":"${SHEET}","range":"Budget!A1:C3","chart":"bar","title":"Costs"${asOf}}\n\`\`\`\n`;
    const captions = async (source: string) => { const { front, slides } = parseDeck(source); return (await makeSlides(front, slides, outside())).flatMap((one) => [...one.embeds.fences.values()].map((drawn) => 'problem' in drawn ? drawn.problem : drawn.caption)); };
    expect(await captions(fence(''))).toEqual(['Costs · data as of 2026-12-01 00:00 UTC']);
    expect(await captions(fence(',"asOf":false'))).toEqual(['Costs']);
  });

  it('leave more room under a title, as far as the slide has any', async () => {
    const lines = (count: number) => `# A title\n\n${Array.from({ length: count }, (_unused, index) => `- Line ${String(index + 1)}`).join('\n')}\n`;
    const { front, slides } = parseDeck(`${lines(3)}\n---\n\n${lines(16)}`);
    const typst = deckTypst(front, (await makeSlides(front, slides, outside())).map((one) => ({ ...one, assets: { fences: new Map(), images: new Map() }, pictures: {} }))).source;
    const { svgs } = await compileTypst(typst);
    // where each line of a slide stands, from the top: the title, then its list
    const second = (svg: string | undefined) => { const tops = [...new Set([...(svg ?? '').matchAll(/<g class="typst-text" transform="matrix\(1 0 0 -1 [\d.]+ ([\d.]+)\)"/g)].map((match) => Math.round(Number(match[1]))))].sort((a, b) => a - b); return (tops[1] ?? 0) - (tops[0] ?? 0); };
    expect([second(svgs[0]), second(svgs[1])]).toEqual([46, 32]);
  });

  it('give titles their own colour, but for a slide with one of its own or a background it can\'t be read on', async () => {
    const source = '---\ntitleColor: "#111111"\naccent: "#0f766e"\n---\n\n# One\n\n[link](https://example.com)\n\n---\n\n<!-- background: #ffffff -->\n<!-- color: #7c3aed -->\n\n# Two\n\n---\n\n<!-- background: #0f172a -->\n\n# Three\n';
    const { front, slides } = parseDeck(source);
    const typst = deckTypst(front, (await makeSlides(front, slides, outside())).map((one) => ({ ...one, assets: { fences: new Map(), images: new Map() }, pictures: {} }))).source;
    const titles = (text: string) => [...text.matchAll(/weight: "bold", fill: rgb\("(#\w+)"\)/g)].map((match) => match[1]);
    expect(titles(typst)).toEqual(['#111111', '#7c3aed', '#ffffff']);
    expect(typst).toContain('#show link: set text(fill: rgb("#0f766e"))');
    const html = await makeDeckFile({ title: 'T', source, format: 'html' }, outside());
    expect('problem' in html ? [] : [...new TextDecoder().decode(html.bytes).matchAll(/--title: (#\w+)/g)].map((match) => match[1])).toEqual(['#111111', '#7c3aed', '#ffffff']);
    const pptx = await makeDeckFile({ title: 'T', source, format: 'pptx' }, outside());
    if ('problem' in pptx) { throw new Error(pptx.problem); }
    expect([1, 2, 3].map((n) => /<a:srgbClr val="(\w+)"/.exec(zipEntries(pptx.bytes).get(`ppt/slides/slide${String(n)}.xml`)?.split('type="title"')[1] ?? '')?.[1])).toEqual(['111111', '7C3AED', 'FFFFFF']);
    expect((await checkDeck(source.replace('#111111', '#eeeeee'), deps)).map((problem) => problem.message)).toContainEqual(matching(/title colour #eeeeee reads poorly/));
    expect(setDeckStyle(source, { titleColor: null })).toMatchObject({ ok: true, source: matching(/^---\naccent/) });
  });

  it('make a PowerPoint file with masters, backgrounds, pictures and a native chart in the app\'s look', async () => {
    const made = await makeDeckFile({ title: 'Tour', source: DECK, format: 'pptx' }, outside());
    if ('problem' in made) { throw new Error(made.problem); }
    const entries = zipEntries(made.bytes);
    const names = [...entries.keys()];
    const layouts = names.filter((name) => /^ppt\/slideLayouts\/slideLayout\d+\.xml$/.test(name)).map((name) => entries.get(name) ?? '');
    expect(layouts.some((xml) => xml.includes('name="DECK"'))).toBe(true);
    expect(layouts.some((xml) => xml.includes('name="DECK_PLAIN"'))).toBe(true);
    expect(layouts.some((xml) => xml.includes('ACME review') && xml.includes('type="sldNum"'))).toBe(true);
    expect(layouts.some((xml) => xml.includes('F6F1E7'))).toBe(true);
    // the title slide uses the plain master, the others the branded one
    const rels = (n: number) => entries.get(`ppt/slides/_rels/slide${String(n)}.xml.rels`) ?? '';
    expect(rels(1)).not.toEqual(rels(2));
    // a gradient background is a picture; a backdrop is a picture with its dimming over it
    expect(entries.get('ppt/slides/slide9.xml')).toContain('<p:bg>');
    expect(entries.get('ppt/slides/slide8.xml')).toMatch(/<a:alpha val="45000"\/>/);
    const charts = names.filter((name) => /^ppt\/charts\/chart\d+\.xml$/.test(name));
    expect(charts).toHaveLength(1);
    const chart = entries.get(charts[0] ?? '') ?? '';
    expect(chart).toContain('<c:grouping val="stacked"/>');
    expect(chart).toContain('<c:legendPos val="t"/>');
    expect(chart).toContain('$#,##0');
    expect(chart).toContain('4B5FD0');
    // every chart type lists exactly the axis ids its axes define (pptxgenjs adds a third that none does)
    const axes = [...chart.matchAll(/<c:(?:catAx|valAx|dateAx|serAx)>\s*<c:axId val="(\d+)"\/>/g)].map((match) => match[1]);
    const types = [...chart.matchAll(/<c:(\w+Chart)>[\s\S]*?<\/c:\1>/g)];
    expect(types.length).toBeGreaterThan(0);
    for (const type of types) { expect([...type[0].matchAll(/<c:axId val="(\d+)"\/>/g)].map((match) => match[1]).sort()).toEqual([...axes].sort()); }
    // every content type Override names a part in the file (pptxgenjs names a slide master per slide)
    const parts = new Set(names);
    const overrides = [...(entries.get('[Content_Types].xml') ?? '').matchAll(/<Override\b[^>]*\bPartName="\/([^"]*)"/g)].map((match) => match[1] ?? '');
    expect(overrides.length).toBeGreaterThan(0);
    expect(overrides.filter((part) => !parts.has(part))).toEqual([]);
    expect(overrides).toContain('ppt/slideMasters/slideMaster1.xml');
    // the theme's colours are the deck's: text, background and accent
    const theme = entries.get('ppt/theme/theme1.xml') ?? '';
    expect(theme).toContain('<a:clrScheme name="Deck">');
    expect(theme).toContain('<a:dk1><a:srgbClr val="2D2A26"/></a:dk1>');
    expect(theme).toContain('<a:lt1><a:srgbClr val="F6F1E7"/></a:lt1>');
    expect(theme).toContain('<a:accent1><a:srgbClr val="0F766E"/></a:accent1>');
    expect(theme).toContain('<a:fontScheme name="Deck (condensed, serif)"><a:majorFont><a:latin typeface="Arial Narrow"/>');
    expect(entries.get('ppt/slides/slide6.xml')).toContain('Pro tip');
    expect(made.notes.join('\n')).toMatch(/fonts every Office has: Georgia for Lora, Arial Narrow for Barlow Condensed\.[\s\S]*gradient backgrounds as pictures/);
    const pictures = await makeDeckFile({ title: 'Tour', source: DECK, format: 'pptx', charts: 'picture' }, outside());
    expect('problem' in pictures ? [] : [...zipEntries(pictures.bytes).keys()].filter((name) => /^ppt\/charts\/chart\d+\.xml$/.test(name))).toEqual([]);
    const unread = await makeDeckFile({ title: 'Tour', source: DECK, format: 'pptx' }, outside({ sheetTable: () => Promise.resolve({ problem: 'no such sheet' }) }));
    expect('problem' in unread ? '' : unread.notes.join('\n')).toMatch(/went in as a picture: no such sheet/);
  });

  it('name only fonts every Office has in PowerPoint, and come back from it with their own', async () => {
    const office = new Set(['Arial', 'Georgia', 'Times New Roman', 'Trebuchet MS', 'Arial Narrow', 'Consolas']);
    const slides = DECK.slice(DECK.indexOf('---', 4) + 3);
    const picks = [...DECK_THEMES.map((theme) => ({ front: `theme: ${theme}`, ...THEME_PRESETS[theme] })), ...DECK_FONTS.map((font) => ({ front: `font: ${font}\nheadingFont: ${font}`, font, heading: font }))];
    for (const { front, font, heading } of picks) {
      const made = await makeDeckFile({ title: 'Tour', source: `---\ntitle: Tour\nfooter: ACME\n${front}\n---${slides}`, format: 'pptx' }, outside());
      if ('problem' in made) { throw new Error(made.problem); }
      const named = [...zipEntries(made.bytes)].filter(([name]) => name.endsWith('.xml')).flatMap(([, xml]) => [...xml.matchAll(/<a:(?:latin|ea|cs|sym|buFont)\b[^>]*\btypeface="([^"+]+)"/g)].map((match) => match[1] ?? ''));
      expect(named).toContain(FONT_FACES[font].ppt);
      expect(named).toContain(FONT_FACES[heading].ppt);
      expect(named.filter((name) => !office.has(name))).toEqual([]);
      // the big number's digits stand on the line, as the deck's own font has them
      expect(named.includes('Times New Roman')).toBe(FONT_FACES[heading].ppt === 'Georgia');
      const own = (key: FontKey) => (key === 'book' ? 'serif' : key);
      expect((await readImportHere('tour.pptx', made.bytes)).look).toMatchObject({ font: own(font), headingFont: own(heading), fontName: FONT_FACES[font].name });
    }
    // one whose fonts were changed in PowerPoint has the fonts it was given
    expect(readPptFontScheme('Office')).toBeUndefined();
    expect(readPptFontScheme('Deck (wide, sans)')).toBeUndefined();
    expect(readPptFontScheme(pptFontScheme(FONT_FACES.rounded, FONT_FACES.book))).toEqual({ heading: FONT_FACES.rounded, body: FONT_FACES.book });
  }, 240_000);

  it('set a slide\'s text smaller in PowerPoint only when its font there takes more room than the slide has', async () => {
    const line = 'Every team that invites a second person in its first week stays about four times as often as one that does not';
    const sizes = async (lines: number, front: string) => {
      const made = await makeDeckFile({ title: 'Fit', source: `---\n${front}\n---\n# Fit\n\n${Array.from({ length: lines }, () => `- ${line}`).join('\n')}\n`, format: 'pptx' }, outside());
      if ('problem' in made) { throw new Error(made.problem); }
      const xml = zipEntries(made.bytes).get('ppt/slides/slide1.xml') ?? '';
      const [, body = ''] = /name="Text 1"([\s\S]*?)<\/p:sp>/.exec(xml) ?? [];
      const box = /<a:off x="\d+" y="(\d+)"\/><a:ext cx="\d+" cy="(\d+)"\/>/.exec(body);
      return { size: Number(/ sz="(\d+)"/.exec(body)?.[1]), end: (Number(box?.[1]) + Number(box?.[2])) / 914_400 };
    };
    expect((await sizes(4, 'theme: light')).size).toBe(2200);
    const narrow = await sizes(8, 'theme: paper');
    expect(narrow.size).toBeLessThan(2200);
    expect(narrow.size).toBeGreaterThanOrEqual(1540);
    expect(narrow.end).toBeLessThan(7.5 - 0.4);
  }, 120_000);

  it('put the brand over a slide\'s own background and pictures, a wrapped title over its body, and readable links in panels', async () => {
    const source = `---
theme: midnight
footer: ACME review
logo: hub://resources/logo.svg
---
<!-- slide: plain -->
# Plain

See [this](https://example.com).

---
<!-- slide: backdrop -->
<!-- layout: section -->
<!-- color: #fef9c3 -->
# Part two

![bg](hub://resources/city.svg)

---
<!-- slide: long -->
# ${'A long title that says the whole point of the slide '.repeat(2)}

Body

<!-- box: accent -->
With [a link](https://example.com).
<!-- /box -->

---
<!-- slide: quote -->
<!-- layout: quote -->
> Said well.

---
<!-- slide: panels -->
<!-- layout: comparison -->
# Panels

## [Before](https://example.com)
One

<!-- column -->

## After
Two
`;
    const made = await makeDeckFile({ title: 'Brand', source, format: 'pptx' }, outside());
    if ('problem' in made) { throw new Error(made.problem); }
    const entries = zipEntries(made.bytes);
    const slide = (n: number) => entries.get(`ppt/slides/slide${String(n)}.xml`) ?? '';
    // a plain slide has the brand on its master; one with a picture over its background has it on the slide, above the picture
    expect(slide(1)).not.toContain('ACME review');
    expect(slide(2).indexOf('ACME review')).toBeGreaterThan(slide(2).indexOf('<p:pic>'));
    expect(slide(2).match(/<p:pic>/g)).toHaveLength(2);
    expect(slide(2)).toContain('type="slidenum"');
    const layouts = [...entries].filter(([name]) => /^ppt\/slideLayouts\/slideLayout\d+\.xml$/.test(name));
    const plain = layouts.find(([, xml]) => xml.includes('name="DECK_PLAIN"'))?.[0].split('/').pop() ?? '?';
    expect(entries.get('ppt/slides/_rels/slide2.xml.rels')).toContain(plain);
    // a link is in the accent, and in the panel's text colour where the accent is the panel
    const run = (xml: string, text: string) => new RegExp(`<a:r><a:rPr(?:(?!<a:r>).)*<a:t>${text}</a:t>`, 's').exec(xml)?.[0] ?? '';
    expect(run(slide(1), 'this')).toContain('FBBF24');
    expect(run(slide(3), 'a link')).toContain('111111');
    expect(run(slide(5), 'Before')).toContain('111111');
    // the body starts under a title of two lines
    const boxes = [...slide(3).matchAll(/<a:off x="\d+" y="(\d+)"\/><a:ext cx="\d+" cy="(\d+)"\/>/g)].map((match) => ({ y: Number(match[1]), h: Number(match[2]) })).filter((box) => box.h > 0);
    expect(boxes[0]?.h).toBeGreaterThan(900_000);
    expect(boxes[1]?.y).toBeGreaterThanOrEqual((boxes[0]?.y ?? 0) + (boxes[0]?.h ?? 0));
    // a quote is in the text's colour
    expect(run(slide(4), 'Said well.')).toContain(resolveLook({ theme: 'midnight' }).text.slice(1).toUpperCase());

    const look = resolveLook({ theme: 'midnight' });
    expect(panelLook(look, boxColors('accent', look)).accent).toBe(look.onAccent);
    expect(panelLook(look, boxColors('muted', look)).accent).toBe(look.accent);
    const deck = parseDeck(source);
    const slides = await makeSlides(deck.front, deck.slides, outside());
    expect(deckTypst(deck.front, slides.map((one) => ({ ...one, assets: { fences: new Map(), images: new Map() }, pictures: {} }))).source).toContain(`#show link: set text(fill: rgb("${look.onAccent}"))`);
    const html = await makeDeckFile({ title: 'Brand', source, format: 'html' }, outside());
    expect('problem' in html ? html.problem : new TextDecoder().decode(html.bytes)).toMatch(/\.box\.plain-links a \{ color: inherit; \}[\s\S]*class="box plain-links"/);
  });

  it('make one HTML file with the look, fonts, backgrounds, pictures, panels and brand', async () => {
    const made = await makeDeckFile({ title: 'Tour', source: DECK, format: 'html' }, outside());
    if ('problem' in made) { throw new Error(made.problem); }
    const html = new TextDecoder().decode(made.bytes);
    expect(html).toContain('font-src data:');
    expect(html).toContain('@font-face { font-family: "Barlow Condensed"');
    expect(html).not.toContain('font-family: "Inter"; font-weight');
    expect(html).toContain('background: #f6f1e7');
    expect(html).toContain('class="split" style="right: 0; width: 40%');
    expect(html).toContain('background: rgb(0 0 0 / 45%)');
    expect(html).toContain('background: linear-gradient(135deg, #0f766e, #1e3a8a)');
    expect(html).toContain('class="callout callout-tip"');
    expect(html).toContain('class="box plain-links"');
    expect(html).toContain('class="table table-striped"');
    expect(html).toContain('<img style="width: 300px; max-height: 536px; object-fit: contain"');
    expect(html).toContain('<span class="footer">ACME review</span>');
    expect(html).toContain('class="logo logo-bottom-left"');
    expect((html.match(/class="footer"/g) ?? []).length).toBe(9);
  });
});

describe('the PowerPoint tidy', () => {
  it('keeps the axis ids a chart\'s axes define, a 3D chart\'s series axis too', () => {
    const flat = '<c:plotArea><c:barChart><c:ser/><c:axId val="1"/><c:axId val="2"/><c:axId val="3"/></c:barChart><c:catAx><c:axId val="1"/><c:crossAx val="2"/></c:catAx><c:valAx><c:axId val="2"/><c:crossAx val="1"/></c:valAx></c:plotArea>';
    expect(dropUndefinedAxisIds(flat)).toBe(flat.replace('<c:axId val="3"/>', ''));
    const deep = '<c:plotArea><c:bar3DChart><c:axId val="1"/><c:axId val="2"/><c:axId val="3"/></c:bar3DChart><c:catAx><c:axId val="1"/></c:catAx><c:valAx><c:axId val="2"/></c:valAx><c:serAx><c:axId val="3"/></c:serAx></c:plotArea>';
    expect(dropUndefinedAxisIds(deep)).toBe(deep);
  });

  it('drops content type Overrides whose part is missing', () => {
    const xml = '<Types><Default Extension="xml" ContentType="application/xml"/><Override PartName="/ppt/a.xml" ContentType="x"/><Override PartName="/ppt/b.xml" ContentType="x"/></Types>';
    expect(dropDanglingOverrides(xml, { 'ppt/a.xml': new Uint8Array() })).toBe('<Types><Default Extension="xml" ContentType="application/xml"/><Override PartName="/ppt/a.xml" ContentType="x"/></Types>');
  });
});
