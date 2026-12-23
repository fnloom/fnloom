/**
 * A document written for the app's View: the export's own markup and styles, with pictures, diagrams and widgets as
 * places for the app, tables that scroll, headings to jump to, and colours that read in the dark.
 */
import { describe, expect, it } from 'vitest';
import { contrast } from '../../shared/deck-look.ts';
import { toHtml, toLiveHtml } from './html.ts';
import { parseDoc } from './parse.ts';

const live = (source: string) => { const doc = parseDoc(source); return toLiveHtml(doc.tree, doc.front, 'T').html; };
const exported = (source: string) => { const doc = parseDoc(source); return toHtml(doc.tree, doc.front, 'T', { fences: new Map(), images: new Map() }); };
const bodyOf = (html: string) => /<body>([\s\S]*)<\/body>/.exec(html)?.[1]?.trim() ?? '';

describe('a document for the app\'s View', () => {
  it('is the export\'s markup where nothing is drawn', () => {
    const source = '---\ntheme: report\nnumbered: true\ntoc: true\n---\n\n# One\n\nText **bold** and `code`.\n\n> [!note]\n> Mind this.\n\n:::columns\nOne two.\n:::\n\n- a\n- b\n\n$x^2$\n';
    expect(bodyOf(live(source))).toBe(bodyOf(exported(source)));
  });

  it('leaves places for diagrams, widgets and pictures, as wide as they ask to be, with their captions', () => {
    const html = bodyOf(live('```mermaid {width=50% caption="Steps" #steps}\nflowchart LR\n  A["x"] --> B\n```\n\n```widget\n{"widget": "widgets/sales"}\n```\n\n![Hills](hub://a.png "Cap"){width=40% float=right} Text.\n\n![Now](images:rec_01JIMG0000000000000000000)\n\n![Web](https://example.com/a.png)\n'));
    expect(html).toContain('<figure id="steps"><div class="live" data-live="diagram" data-source="flowchart LR\n  A[&quot;x&quot;] --&gt; B" style="width: 50%"></div><figcaption><strong>Figure 1</strong>: Steps</figcaption></figure>');
    expect(html).toContain('<div class="live" data-live="widget" data-source="{&quot;widget&quot;: &quot;widgets/sales&quot;}"></div>');
    expect(html).toContain('<figure class="float-right" style="width: 40%"><img alt="" data-live="picture" data-source="hub://a.png" data-alt="Hills"');
    expect(html).toContain('data-live="picture" data-source="images:rec_01JIMG0000000000000000000"');
    expect(html).toContain('<span class="live outside" data-live="outside" data-source="https://example.com/a.png" data-alt="Web"></span>');
  });

  it('says what a widget fence got wrong, and draws a logo', () => {
    expect(bodyOf(live('```widget\nnope\n```'))).toContain('<div class="missing">');
    expect(bodyOf(live('---\nlogo: hub://logo.png\n---\n\nText.'))).toContain('class="logo" data-live="picture" data-source="hub://logo.png"');
  });

  it('gives every heading an id to jump to, and every table room to scroll', () => {
    const html = bodyOf(live('# One\n\n| a |\n|---|\n| 1 |\n\n:::table{look=grid}\n| a |\n|---|\n| 1 |\n:::\n'));
    expect(html).toContain('<h1 id="one">One</h1>');
    expect(html.match(/<div class="wide"><table/g)).toHaveLength(2);
    expect(bodyOf(exported('# One\n\n| a |\n|---|\n| 1 |\n'))).not.toMatch(/wide|id=/);
  });

  it('lightens the document\'s own colours in the dark', () => {
    const html = live('---\naccent: "#1f4e79"\n---\n\n# One\n\n:span[red]{color="#b91c1c"}\n');
    const heading = /data-theme="dark"\] :is\(h1, h2, h3, h4, h5, h6, \.toc-title\) \{ color: (#[0-9a-f]{6}); \}/.exec(html)?.[1] ?? '#000000';
    expect(contrast(heading, '#1b1d21')).toBeGreaterThan(4.5);
    expect(html).toContain('<span class="tint" style="--x: #b91c1c">red</span>');
    expect(exported('---\naccent: "#1f4e79"\n---\n\n# One\n')).not.toContain('data-theme');
  });

  it('carries no address to load and no script, whatever the document says', () => {
    const html = live('---\ntitle: "</title><script>x()</script>"\nheader: "</style><script>x()</script>"\n---\n\n<script>x()</script>\n\n[a](javascript:x()) ![b" onerror="x()](hub://a.png)\n\n```mermaid\n"></div><script>x()</script>\n```\n');
    expect(html).not.toMatch(/<script|\son\w+="|href="javascript|url\((?!data:)/);
    expect(html).toContain('Content-Security-Policy" content="default-src \'none\'');
  });
});
