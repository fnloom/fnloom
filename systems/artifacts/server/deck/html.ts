/**
 * A deck as one self-contained HTML file: every slide a section of the slide's shape, scaled to the window, one shown
 * at a time (arrow keys, space, or a click to move; Home and End). Slides are written by the documents' own HTML
 * walker (text escaped, maths as MathML), diagrams and widgets as inline SVG, pictures (and backdrops, split pictures
 * and the logo) as data URLs, and the deck's fonts embedded, so it fetches nothing when opened. The look, layouts,
 * panels, callouts and table looks match the PDF's; notes are left out.
 */
import type { Root, RootContent } from 'mdast';
import { boxColors, calloutColors, panelLook, pictureRoom, titleOn, type Fill, type Look } from '../../shared/deck-look.ts';
import { escapeHtml, htmlBody, type HtmlAssets } from '../markdown/html.ts';
import type { Embeds } from '../pipeline.ts';
import { fontFaceCss, type Italics } from '../render/fonts.ts';
import { designLook, type Segment } from './design.ts';
import type { MadeSlide, ReadPicture } from './make.ts';
import type { DeckFront } from './parse.ts';
import { SLIDE_SIZES, branded, lookOf } from './typst.ts';

/** A slide's embeds for HTML: SVG inline, pictures as data URLs. */
export function htmlAssetsOf(embeds: Embeds): HtmlAssets {
  const fences: HtmlAssets['fences'] = new Map([...embeds.fences].map(([offset, drawn]) => [offset, 'problem' in drawn ? drawn : { svg: drawn.svg, ...(drawn.caption === undefined ? {} : { caption: drawn.caption }) }]));
  const images: HtmlAssets['images'] = new Map([...embeds.images].map(([url, read]) => [url, 'problem' in read ? read : { dataUrl: dataUrlOf(read) }]));
  return { fences, images };
}

/** A picture's data URL. */
function dataUrlOf(read: { bytes: Uint8Array; mime: string }): string {
  return `data:${read.mime};base64,${Buffer.from(read.bytes).toString('base64')}`;
}

/** Some nodes as HTML. */
function htmlOf(nodes: RootContent[], assets: HtmlAssets): string {
  const tree: Root = { type: 'root', children: nodes };
  return htmlBody(tree, assets);
}

/** A fill as CSS. */
function cssFill(fill: Fill): string {
  return fill.kind === 'solid' ? fill.color : `linear-gradient(135deg, ${fill.from}, ${fill.to})`;
}

/** A column's segments as HTML. */
function segmentsHtml(segments: readonly Segment[], look: Look, assets: HtmlAssets): string {
  return segments.map((segment) => {
    switch (segment.kind) {
      case 'flow': return htmlOf(segment.nodes, assets);
      case 'table': return `<div class="table table-${segment.look}">${htmlOf([segment.node], assets)}</div>`;
      case 'callout': {
        const colors = calloutColors(segment.callout, look);
        return `<div class="callout callout-${segment.callout}" style="--c: ${colors.color}; --f: ${colors.fill}"><p class="callout-label">${escapeHtml(segment.title === '' ? colors.label : segment.title)}</p>${htmlOf(segment.nodes, assets)}</div>`;
      }
      case 'box': {
        const colors = boxColors(segment.tone, look);
        const inner = panelLook(look, colors);
        return `<div class="${inner.accent === look.accent ? 'box' : 'box plain-links'}" style="background: ${colors.fill}; color: ${colors.text}">${segmentsHtml(segment.inner, inner, assets)}</div>`;
      }
    }
  }).join('\n');
}

/** One slide as a section. */
function slideSection(made: MadeSlide, index: number, front: DeckFront, logo: string | undefined): string {
  const assets = htmlAssetsOf(made.embeds);
  const design = made.design;
  const look = designLook(lookOf(front), design);
  const title = design.title === undefined ? '' : `<h1 class="slide-title">${htmlOf([{ type: 'paragraph', children: design.title.children }], assets).replace(/^<p>|<\/p>$/g, '')}</h1>`;
  const columns = design.columns.map((column) => segmentsHtml(column, look, assets));
  const many = made.slide.layout === 'two-column' || made.slide.layout === 'three-column' || made.slide.layout === 'comparison';
  const count = made.slide.layout === 'three-column' ? 3 : 2;
  let body = many
    ? `<div class="columns" style="grid-template-columns: repeat(${String(count)}, 1fr)">${[...columns.slice(0, count - 1), columns.slice(count - 1).join('\n')].map((column) => `<div>${column}</div>`).join('')}</div>`
    : `<div class="body">${columns.join('\n')}</div>`;
  // inline pictures at the size their alt text gives, but never taller than the slide has room for under its title
  const room = `max-height: ${String(pictureRoom(look.scale, design.title !== undefined))}px; object-fit: contain`;
  for (const [url, spec] of design.sizes) {
    const image = assets.images.get(url);
    if (image === undefined || 'problem' in image) { continue; }
    const style = spec.width !== undefined ? `width: ${String(spec.width)}px; ${room}` : spec.height !== undefined ? `height: ${String(spec.height)}px; width: auto; ${room}` : `width: 100%; ${room}`;
    body = body.split(`<img src="${image.dataUrl}"`).join(`<img style="${style}" src="${image.dataUrl}"`);
  }
  const picture = (url: string | undefined): string | undefined => {
    const read = url === undefined ? undefined : made.embeds.images.get(url);
    return read === undefined || 'problem' in read ? undefined : dataUrlOf(read);
  };
  const layers: string[] = [];
  const backdrop = picture(design.backdrop?.url);
  if (backdrop !== undefined) {
    layers.push(`<div class="backdrop" style="background-image: url(${backdrop}); background-size: ${design.backdrop?.fit ?? 'cover'}"></div>`);
    if (design.dim > 0) { layers.push(`<div class="backdrop" style="background: rgb(0 0 0 / ${String(Math.round(design.dim * 100))}%)"></div>`); }
  }
  const style: string[] = [];
  const split = picture(design.split?.url);
  if (design.split !== undefined) {
    const share = `${String(Math.round(design.split.share * 100))}%`;
    if (split !== undefined) { layers.push(`<div class="split" style="${design.split.side}: 0; width: ${share}; background-image: url(${split}); background-size: ${design.split.fit}"></div>`); }
    style.push(`padding-${design.split.side}: calc(${share} + 64px)`);
  }
  if (design.fill !== undefined) { style.push(`background: ${cssFill(design.fill)}`); }
  if (look.text !== lookOf(front).text) { style.push(`color: ${look.text}`, `--dim: ${look.dim}`, `--code: ${look.code}`, `--rule: ${look.rule}`); }
  if (design.color !== undefined || titleOn(look, undefined) !== titleOn(lookOf(front), undefined)) { style.push(`--title: ${titleOn(look, design.color)}`); }
  if (design.align === 'center') { style.push('text-align: center'); }
  const brand = branded(front, made.slide);
  const marks = brand ? [
    ...(front.footer === undefined ? [] : [`<span class="footer">${escapeHtml(front.footer)}</span>`]),
    ...(front.numbers ? [`<span class="number">${String(index + 1)}</span>`] : []),
    ...(logo === undefined ? [] : [`<img class="logo logo-${front.logoAt}" src="${logo}" alt="">`]),
  ] : [];
  return `<section class="slide layout-${made.slide.layout}" id="${escapeHtml(made.slide.id)}" data-index="${String(index + 1)}"${style.length === 0 ? '' : ` style="${style.join('; ')}"`}${index === 0 ? '' : ' hidden'}>${layers.join('')}${title}${body}${marks.join('')}</section>`;
}

/** The @font-face rules for the families a look uses that the deck carries (embedded, so nothing is fetched). */
function fontFaces(look: Look, italics: Italics): string {
  const families = [...new Set([look.font.name, look.heading.name])];
  return families.flatMap((family) => fontFaceCss(family, italics)).join('\n');
}

/** The deck's style for its look and size. */
function style(front: DeckFront, italics: Italics): string {
  const look = lookOf(front);
  const size = SLIDE_SIZES[front.size];
  const width = Math.round(size.width / 0.75);
  const height = Math.round(size.height / 0.75);
  const px = (value: number) => `${String(Math.round(value * look.scale))}px`;
  return `
${fontFaces(look, italics)}
:root { color-scheme: ${look.dark ? 'dark' : 'light'}; }
html, body { margin: 0; height: 100%; background: #111; overflow: hidden; }
.stage { position: absolute; left: 50%; top: 50%; width: ${String(width)}px; height: ${String(height)}px; transform-origin: center; }
.slide { --dim: ${look.dim}; --code: ${look.code}; --rule: ${look.rule}; --title: ${titleOn(look, undefined)}; box-sizing: border-box; position: absolute; inset: 0; padding: 48px 64px 58px; background: ${cssFill(look.fill)}; color: ${look.text}; font: ${px(26)}/1.4 ${look.font.css}; overflow: hidden; display: flex; flex-direction: column; }
.slide[hidden] { display: none; }
.slide > * { position: relative; }
.slide > .backdrop, .slide > .split { position: absolute; top: 0; bottom: 0; background-position: center; background-repeat: no-repeat; }
.backdrop { left: 0; right: 0; }
.slide-title { margin: 0 0 20px; font: 700 ${px(40)}/1.2 ${look.heading.css}; color: var(--title); }
h1, h2, h3 { font-family: ${look.heading.css}; margin: 0.6em 0 0.3em; line-height: 1.2; }
.body, .columns { flex: 1; min-height: 0; }
.columns { display: grid; gap: 36px; align-items: start; }
.layout-title, .layout-title-image, .layout-section, .layout-quote, .layout-big-number { justify-content: center; }
.layout-title, .layout-big-number { text-align: center; }
.layout-title .slide-title, .layout-title-image .slide-title { font-size: ${px(58)}; color: inherit; }
.layout-title .body, .layout-title-image .body, .layout-big-number .body { flex: 0; color: var(--dim); font-size: ${px(32)}; }
.layout-big-number .slide-title { font-size: ${px(150)}; line-height: 1; color: var(--title); }
.layout-section .slide-title { font-size: ${px(54)}; color: inherit; border-left: 8px solid ${look.accent}; padding-left: 24px; }
.layout-section .body { flex: 0; color: var(--dim); padding-left: 32px; }
.layout-quote .body { flex: 0; font-size: ${px(36)}; font-style: italic; text-align: center; }
.layout-image .body { display: flex; align-items: center; justify-content: center; }
.layout-comparison .columns > div { background: var(--code); border-radius: 12px; padding: 16px; }
.layout-comparison .columns > div > :is(h1, h2, h3, h4):first-child { margin: 0 0 12px; padding: 8px 14px; border-radius: 8px; background: ${look.accent}; color: ${look.onAccent}; font-size: 1em; }
.layout-agenda .body ul, .layout-agenda .body ol { list-style: none; counter-reset: agenda; padding: 0; }
.layout-agenda .body li { counter-increment: agenda; display: flex; align-items: center; gap: 14px; margin: 0 0 14px; }
.layout-agenda .body li::before { content: counter(agenda); flex: none; width: 1.5em; height: 1.5em; border-radius: 50%; background: ${look.accent}; color: ${look.onAccent}; font-weight: 700; font-size: 0.8em; display: grid; place-items: center; }
p { margin: 0 0 0.6em; }
a { color: ${look.accent}; }
code { font: 0.85em ui-monospace, Consolas, monospace; background: var(--code); padding: 0.1em 0.3em; border-radius: 4px; }
pre { background: var(--code); padding: 0.6em 0.8em; border-radius: 6px; overflow: hidden; text-align: left; }
pre code { background: none; padding: 0; }
blockquote { margin: 0.5em 0; padding: 0.1em 1em; border-left: 4px solid ${look.accent}; }
table { width: 100%; border-collapse: collapse; }
th, td { border: 1px solid var(--rule); padding: 0.25em 0.6em; }
th { background: var(--code); }
.table-striped th, .table-striped td { border: none; } .table-striped th { border-bottom: 1px solid var(--rule); } .table-striped tr:nth-child(even) td { background: ${look.stripe}; }
.table-minimal th, .table-minimal td { border: none; border-bottom: 1px solid var(--rule); background: none; } .table-minimal th { border-bottom: 2px solid currentColor; }
.table-grid th, .table-grid td { border-width: 1.5px; }
.table-accent-header th { background: ${look.accent}; color: ${look.onAccent}; }
.callout { margin: 0 0 0.6em; padding: 10px 16px; border-left: 5px solid var(--c); border-radius: 6px; background: var(--f); text-align: left; }
.callout-label { margin: 0 0 4px; color: var(--c); font-weight: 700; font-size: 0.8em; }
.box { margin: 0 0 0.6em; padding: 16px 20px; border-radius: 12px; }
.box > :last-child, .callout > :last-child { margin-bottom: 0; }
figure { margin: 0; text-align: center; }
figure svg, figure img, p img { max-width: 100%; max-height: 380px; height: auto; }
figcaption { color: var(--dim); font-size: 0.6em; }
.missing { border: 1px dashed var(--rule); padding: 0.6em; color: var(--dim); }
.number { position: absolute; right: 24px; bottom: 16px; color: var(--dim); font-size: ${px(16)}; }
.footer { position: absolute; left: 64px; bottom: 16px; color: var(--dim); font-size: ${px(16)}; }
.logo { position: absolute; height: 35px; width: auto; max-width: 120px; object-fit: contain; }
.logo-top-right { top: 16px; right: 64px; } .logo-top-left { top: 16px; left: 64px; } .logo-bottom-right { bottom: 14px; right: 64px; } .logo-bottom-left { bottom: 14px; left: 64px; }
.footer:has(~ .logo-bottom-left) { left: 200px; }
.number:has(~ .logo-bottom-right) { right: 200px; }
@media print { html, body { overflow: visible; background: none; } .stage { position: static; transform: none !important; } .slide, .slide[hidden] { display: flex; position: relative; width: ${String(width)}px; height: ${String(height)}px; page-break-after: always; } }
`;
}

/** The script that scales the stage to the window and moves between slides. */
const SCRIPT = `
(function () {
  var slides = Array.prototype.slice.call(document.querySelectorAll('.slide'));
  var stage = document.querySelector('.stage');
  var at = 0;
  function show(n) { at = Math.max(0, Math.min(slides.length - 1, n)); slides.forEach(function (s, i) { s.hidden = i !== at; }); }
  function fit() { var s = Math.min(window.innerWidth / stage.offsetWidth, window.innerHeight / stage.offsetHeight); stage.style.transform = 'translate(-50%, -50%) scale(' + s + ')'; }
  document.addEventListener('keydown', function (e) {
    if (e.key === 'ArrowRight' || e.key === 'PageDown' || e.key === ' ') { show(at + 1); e.preventDefault(); }
    else if (e.key === 'ArrowLeft' || e.key === 'PageUp') { show(at - 1); e.preventDefault(); }
    else if (e.key === 'Home') { show(0); } else if (e.key === 'End') { show(slides.length - 1); }
  });
  document.addEventListener('click', function (e) { if (e.target.closest && e.target.closest('a')) { return; } show(e.clientX < window.innerWidth / 3 ? at - 1 : at + 1); });
  window.addEventListener('resize', fit);
  fit();
})();
`;

/** A deck as one HTML file. */
export function deckHtml(front: DeckFront, title: string, made: readonly MadeSlide[], logo?: ReadPicture): string {
  const logoUrl = logo === undefined || 'problem' in logo ? undefined : dataUrlOf(logo);
  const sections = made.map((one, index) => slideSection(one, index, front, logoUrl)).join('\n');
  const italics = { italic: sections.includes('<em>'), boldItalic: /<strong>[^<]*<em>|<em>[^<]*<strong>|<h\d[^>]*>[^<]*<em>/.test(sections) };
  // links in a panel the accent can't be read on
  const panels = sections.includes('class="box plain-links"') ? '.box.plain-links a { color: inherit; }\n' : '';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<title>${escapeHtml(title)}</title>
<style>${style(front, italics)}${panels}</style>
</head>
<body>
<main class="stage">
${sections}
</main>
<script>${SCRIPT}</script>
</body>
</html>
`;
}
