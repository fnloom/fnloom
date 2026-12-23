/**
 * From a source to files, with the outside faked: diagrams drawn by the browser when it answers, by the pure
 * renderer for its types when it doesn't, and refused with why for the rest; a document's embeds (a diagram, a widget
 * frozen with when its data was read, a picture read from its resource) made once and carried into PDF, PNG pages,
 * Word, HTML and Markdown. Typst, resvg and beautiful-mermaid run for real.
 */
import { describe, expect, it } from 'vitest';
import { diagramOutline, diagramText, drawPure, flattenSvg, resolveValue, diagramKeyword } from './mermaid/draw.ts';
import { errorLine, MermaidChecker, shortError } from './mermaid/check.ts';
import { drawDiagram, makeFile, mathPng, mermaidPage, normalizeSvg, pictureSize, type Outside } from './pipeline.ts';
import { outputName, outputPath, outputUri, renderKey, slug } from './outputs.ts';
import { useRenderPool } from './render/offload.ts';
import { RenderPool } from './render/pool.ts';
import { splitPages, topLevel } from './render/typst.ts';

/** A matcher for text matching a pattern, typed as what it stands in for. */
const matching = (pattern: RegExp): unknown => expect.stringMatching(pattern);

const PIXEL = new Uint8Array(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
const FLOW = 'flowchart LR\n  A[Start] --> B{Ok?}\n  B -->|yes| C[Done]';
const CHART = '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="200"><rect width="400" height="200" fill="#4b5fd0"/><text x="10" y="20">Sales</text></svg>';

/** A worker that takes every job and never answers. */
const SILENT = new URL('data:text/javascript,import { parentPort } from "node:worker_threads"; parentPort.on("message", () => {});');

/** An outside with no browser, a widget that draws, and one picture. */
function outside(over: Partial<Outside> = {}): Outside & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    browserMermaid: () => Promise.resolve(undefined),
    widget: (embed) => { asked.push(`widget:${JSON.stringify(embed)}`); return Promise.resolve({ svg: CHART, width: 400, height: 200, title: 'Sales', readAt: Date.UTC(2026, 10, 30, 9, 5) }); },
    resource: (uri) => { asked.push(`resource:${uri}`); return Promise.resolve(uri.endsWith('gone.png') ? { problem: 'there is no such resource' } : { bytes: PIXEL, mime: 'image/png' }); },
    ...over,
  };
}

const DOC = `---
title: Report
---
# Report

Some **text** and maths $x^2$.

\`\`\`mermaid
${FLOW}
\`\`\`

\`\`\`widget
{"widget": "widgets/sales_by_month", "title": "Monthly sales"}
\`\`\`

![pixel](hub://resources/uploads/p.png) ![gone](hub://resources/uploads/gone.png)

$$
\\frac{1}{2}
$$
`;

describe('Mermaid without a browser', () => {
  it('draws the pure types as plain SVG: no variables, no font import, Inter set', () => {
    const svg = drawPure(FLOW);
    expect(svg).not.toMatch(/var\(|color-mix|@import/);
    expect(svg).toContain('font-family="Inter"');
    expect(resolveValue('var(--x, color-mix(in srgb, #000000 50%, #ffffff))', new Map())).toBe('#808080');
    expect(resolveValue('var(--a)', new Map([['--a', 'var(--b)'], ['--b', '#123456']]))).toBe('#123456');
    expect(flattenSvg('<svg style="--bg:#fff;--fg:#000"><rect fill="var(--fg)"/></svg>')).toContain('fill="#000"');
  });

  it('outlines flowcharts and names other types', () => {
    expect(diagramOutline(FLOW)).toMatchObject({ type: 'flowchart', nodes: [{ id: 'A', label: 'Start' }, { id: 'B' }, { id: 'C' }], edges: [{ from: 'A', to: 'B' }, { from: 'B', to: 'C', label: 'yes' }] });
    expect(diagramOutline('pie title Pets\n "Dogs": 3')).toMatchObject({ type: 'pie', nodes: [], note: matching(/flowchart and state/) });
    expect(diagramOutline('flowchart TD\n  subgraph G [Group]\n  A --> B\n  end').groups[0]).toMatchObject({ label: 'Group' });
    expect(diagramText(FLOW)).toContain('Start');
    expect(diagramText('pie title Pets\n "Dogs": 3')).toContain('Dogs');
    expect(diagramKeyword('---\ntitle: x\n---\n%% note\nsequenceDiagram\n A->>B: hi')).toBe('sequencediagram');
  });

  it('reads Mermaid errors short, with their line', () => {
    expect(errorLine('Parse error on line 3:\n...')).toBe(3);
    expect(errorLine('nothing')).toBeUndefined();
    expect(shortError('No diagram type detected matching given configuration for text: x')).toMatch(/first line must name the type/);
    expect(shortError("Parse error on line 2:\n...A -->\n------^\nExpecting 'X', got 'EOF'")).toBe("Parse error on line 2: ...A --> ------^ Expecting 'X', got 'EOF'");
  });

  it('checks every type in its worker, with line numbers', async () => {
    const checker = new MermaidChecker(60_000);
    try {
      expect(await checker.check(FLOW)).toEqual({ ok: true, type: 'flowchart-v2' });
      expect(await checker.check('pie title Pets\n "Dogs": 3')).toEqual({ ok: true, type: 'pie' });
      expect(await checker.check('flowchart TD\n  A -->\n  B -->')).toMatchObject({ ok: false, line: 4 });
    } finally {
      await checker.close();
    }
  }, 120_000);

  it('says when a check runs over its time limit', async () => {
    const silent = new RenderPool({ entry: SILENT, timeout: 60_000 });
    useRenderPool(silent);
    try {
      expect(await new MermaidChecker(1).check(FLOW)).toMatchObject({ ok: false, message: matching(/took longer/) });
    } finally {
      useRenderPool(undefined);
      await silent.close();
    }
  }, 60_000);
});

describe('drawing a diagram', () => {
  it('takes the browser\'s drawing when it answers, made safe and sized', async () => {
    const drawn = await drawDiagram(FLOW, outside({ browserMermaid: () => Promise.resolve('<svg viewBox="0 0 300 120" width="100%" style="max-width: 300px;" onload="x()"><script>bad()</script><image href="https://e.com/a.png"/></svg>') }));
    expect(drawn).toMatchObject({ width: 300, height: 120 });
    if ('problem' in drawn) { return; }
    expect(drawn.svg).not.toMatch(/script|onload|https:/);
    expect(drawn.svg).toContain('xmlns="http://www.w3.org/2000/svg"');
  });

  it('falls back to the pure renderer, noting a browser problem, and refuses types neither draws', async () => {
    const notes: string[] = [];
    const drawn = await drawDiagram(FLOW, outside({ browserMermaid: () => Promise.resolve({ problem: 'timed out' }) }), notes);
    expect('svg' in drawn).toBe(true);
    expect(notes[0]).toMatch(/timed out/);
    expect(await drawDiagram('pie title Pets\n "Dogs": 3', outside())).toEqual({ problem: matching(/pie diagrams are drawn by the web system's browser/) });
    expect(await drawDiagram('pie title P\n "a": 1', outside({ browserMermaid: () => Promise.reject(new Error('down')) }))).toEqual({ problem: matching(/couldn't draw the diagram: down/) });
  });

  it('writes the browser\'s page with the source escaped and labels as SVG text', () => {
    const page = mermaidPage('A --> B<script>', 'AAAA');
    expect(page).toContain('A --&gt; B&lt;script&gt;');
    expect(page).toContain('"htmlLabels":false');
    expect(page).toContain('base64,AAAA');
    expect(mermaidPage('A', undefined)).not.toContain('@font-face');
  });

  it('sizes SVG from its viewBox, else its width and height', () => {
    expect(normalizeSvg('<svg width="50px" height="20"></svg>')).toMatchObject({ width: 50, height: 20 });
    expect(normalizeSvg('<svg></svg>')).toMatchObject({ width: 800, height: 600 });
  });
});

describe('making files', () => {
  it('makes a diagram as SVG, PNG, PDF and Mermaid, and refuses a document format', async () => {
    const svg = await makeFile({ kind: 'diagram', title: 'Flow', source: FLOW, format: 'svg' }, outside());
    expect('bytes' in svg && Buffer.from(svg.bytes).toString()).toMatch(/^<svg/);
    const png = await makeFile({ kind: 'diagram', title: 'Flow', source: FLOW, format: 'png', width: 600 }, outside());
    expect(png).toMatchObject({ mime: 'image/png', width: 600 });
    const pdf = await makeFile({ kind: 'diagram', title: 'Flow', source: FLOW, format: 'pdf' }, outside());
    expect('bytes' in pdf && Buffer.from(pdf.bytes.slice(0, 5)).toString()).toBe('%PDF-');
    const mmd = await makeFile({ kind: 'diagram', title: 'Flow', source: FLOW, format: 'mmd' }, outside());
    expect('bytes' in mmd && Buffer.from(mmd.bytes).toString()).toBe(FLOW);
    expect(await makeFile({ kind: 'diagram', title: 'Flow', source: FLOW, format: 'docx' }, outside())).toEqual({ problem: matching(/svg, png, pdf or mmd/) });
    expect(await makeFile({ kind: 'diagram', title: 'P', source: 'pie title P\n "a": 1', format: 'png' }, outside())).toHaveProperty('problem');
  });

  it('makes a document as PDF and PNG pages with its diagram, widget and pictures, and Markdown as it is', async () => {
    const out = outside();
    const pdf = await makeFile({ kind: 'document', title: 'Report', source: DOC, format: 'pdf' }, out);
    expect(pdf).toMatchObject({ mime: 'application/pdf', pages: 1 });
    expect(out.asked).toContain('widget:{"widget":"widgets/sales_by_month","title":"Monthly sales"}');
    expect(out.asked).toContain('resource:hub://resources/uploads/p.png');
    const png = await makeFile({ kind: 'document', title: 'Report', source: DOC, format: 'png', page: 9, width: 500 }, outside());
    expect(png).toMatchObject({ mime: 'image/png', width: 500, pages: 1 });
    const md = await makeFile({ kind: 'document', title: 'Report', source: DOC, format: 'md' }, outside());
    expect('bytes' in md && Buffer.from(md.bytes).toString()).toBe(DOC);
    expect(await makeFile({ kind: 'document', title: 'R', source: DOC, format: 'svg' }, outside())).toHaveProperty('problem');
    expect(await makeFile({ kind: 'sheet', title: 'R', source: '', format: 'pdf' }, outside())).toHaveProperty('problem');
  });

  it('makes a document as Word and HTML, the widget frozen with when it was read', async () => {
    const html = await makeFile({ kind: 'document', title: 'Report', source: DOC, format: 'html' }, outside());
    const text = 'bytes' in html ? Buffer.from(html.bytes).toString() : '';
    expect(text).toContain('Monthly sales · data as of 2026-11-30 09:05 UTC');
    expect(text).toContain('data:image/png;base64,');
    expect(text).toContain('there is no such resource');
    const docx = await makeFile({ kind: 'document', title: 'Report', source: DOC, format: 'docx' }, outside({ widget: () => Promise.resolve({ problem: 'no widgets system' }) }));
    expect(docx).toMatchObject({ mime: matching(/wordprocessingml/) });
  });

  it('draws maths as a picture for Word, and says when it can\'t', async () => {
    const drawn = await mathPng('x^2', false);
    expect(drawn).toMatchObject({ type: 'png' });
    expect(await mathPng('\\frac{a}{', true)).toHaveProperty('problem');
  });

  it('reads picture sizes from PNG and JPEG headers', () => {
    expect(pictureSize(PIXEL, 'image/png')).toEqual({ width: 1, height: 1 });
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 17, 8, 0, 30, 0, 40, 3]);
    expect(pictureSize(jpeg, 'image/jpeg')).toEqual({ width: 40, height: 30 });
    expect(pictureSize(new Uint8Array(3), 'image/gif')).toEqual({ width: 800, height: 600 });
  });
});

describe('Typst pages', () => {
  it('cuts stacked pages apart with the shared defs, each its own height', () => {
    const svg = '<svg viewBox="0 0 100 300" width="100pt" height="300pt"><path d="M0 0"/><g><use href="#a"/></g><!-- x --><path d="M0 0"/><g transform="matrix(1 0 0 1 0 100)"><use href="#a"/></g><g transform="translate(0 250)"/><defs id="glyph"><symbol id="a"/></defs></svg>';
    expect(topLevel(svg).elements.map((element) => element.name)).toEqual(['path', 'g', 'path', 'g', 'g', 'defs']);
    const pages = splitPages(svg);
    expect(pages).toHaveLength(3);
    expect(pages[0]).toContain('viewBox="0 0 100 100"');
    expect(pages[1]).toContain('viewBox="0 100 100 150"');
    expect(pages[1]).toContain('<g transform="translate(0 100)"><path d="M0 0"/></g>');
    expect(pages[2]).toContain('viewBox="0 250 100 50"');
    expect(pages.every((page) => page.includes('<symbol id="a"/>'))).toBe(true);
    expect(() => topLevel('nope')).toThrow(/Not an SVG/);
  });
});

describe('kept files', () => {
  it('names files after the title and a key of what made them, in the person\'s private folder', () => {
    expect(slug('Résumé: Q3 Plan!')).toBe('resume-q3-plan');
    expect(slug('!!!')).toBe('artifact');
    expect(renderKey({ a: 1 })).toHaveLength(16);
    expect(renderKey({ a: 1 })).not.toBe(renderKey({ a: 2 }));
    expect(outputName('Plan', 'abcdef0123456789', 'pdf')).toBe('plan-abcdef012345.pdf');
    expect(outputPath('rec_1')).toBe('artifacts/rec_1');
    expect(outputUri('rec_1', 'a b.pdf')).toBe('hub://resources/artifacts/rec_1/a%20b.pdf');
  });
});
