/**
 * What a document's HTML has when the app shows it (`toLiveHtml`) beside what the exported file has: the places where
 * the app draws pictures, diagrams and widgets itself (each says what stands there in `data-live` and `data-source`),
 * and the styles of a page on a screen in the app's light or dark: `data-theme="dark"` on the root turns the paper
 * dark, with the document's own colours lightened to read on it. Printing and the exported file are always paper.
 */
import { mix } from '../../shared/deck-look.ts';
import type { DocLook } from '../../shared/doc-look.ts';
import type { LivePart } from '../../shared/live.ts';

/** Text as an attribute's value. */
function attributeText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** The place of something the app draws at its own height, as wide as it asks to be. */
export function liveBox(part: LivePart, source: string, width: string | undefined): string {
  return `<div class="live" data-live="${part}" data-source="${attributeText(source)}"${width === undefined ? '' : ` style="width: ${width}"`}></div>`;
}

/**
 * The place of a picture. One the hub holds (a resource, or a library image) is sized by the document, as in its
 * exports; one from elsewhere, which exports leave out, is the app's to ask about before it loads.
 */
export function livePicture(url: string, alt: string, size: string, className?: string): string {
  const named = `data-source="${attributeText(url)}" data-alt="${attributeText(alt)}"`;
  if (!/^(?:hub:\/\/|images:)/i.test(url)) { return `<span class="live outside" data-live="outside" ${named}></span>`; }
  return `<img alt=""${className === undefined ? '' : ` class="${className}"`} data-live="picture" ${named}${size === '' ? '' : ` style="${size}"`}>`;
}

const DARK = ':root[data-theme="dark"]';

/** Every document's styles on the app's screen. */
export const LIVE_STYLE = `
html { overflow: auto hidden; }
body { display: flow-root; max-width: 46rem; margin: 0 auto; padding: 0 1px; overflow-wrap: break-word; }
body > :first-child, main > :first-child, header > :first-child { margin-top: 0; } body > :last-child, main > :last-child { margin-bottom: 0; }
:is(h1, h2, h3, h4, h5, h6, figure, table):target { scroll-margin-top: 1rem; }
.live { display: inline-block; width: 100%; max-width: 100%; min-height: 3rem; vertical-align: top; }
.live.outside { width: auto; min-width: 12rem; }
img[data-live] { min-width: 1.2em; min-height: 1em; }
.wide { clear: both; max-width: 100%; overflow-x: auto; margin: 1em 0; }
.wide > table { margin: 0; }
p:has(> math[display="block"]) { overflow-x: auto; }
.tint { color: var(--x); }
@media (max-width: 34rem) { .wide > table:has(tr > :nth-child(4)) :is(th, td) { min-width: 6.5em; } pre { padding: 0.75rem; } .live:not(.outside) { width: 100% !important; } }
${DARK} { color-scheme: dark; }
${DARK} body { color: #e3e6ea; }
${DARK} a { color: #9db5ff; }
${DARK} :is(code, pre, th, kbd) { background: #262b31; }
${DARK} pre code { background: none; }
${DARK} :is(th, td, hr, blockquote, kbd, .missing) { border-color: #3d444d; }
${DARK} :is(.byline, .subtitle, blockquote, figcaption, caption, .footnotes, .missing) { color: #a5afba; }
${DARK} mark { background: #665200; color: #fff; }
${DARK} .tint { color: color-mix(in oklab, var(--x) 60%, white); }
${DARK} .callout { background: color-mix(in srgb, var(--c) 18%, #171b20); }
${DARK} .callout-title { color: color-mix(in oklab, var(--c) 60%, white); }
${DARK} .box:not(.own-text) { background: color-mix(in srgb, var(--f) 12%, #1b2026); }
${DARK} .box.dark :is(pre, table, .callout, kbd) { color: #e3e6ea; } ${DARK} .box.dark :is(table, .missing) { background: #1b2026; }
${DARK} .table-striped tbody tr:nth-child(even) td { background: #20252b; } ${DARK} .table-minimal th { background: none; }
${DARK} .table-accent-header th { background: var(--a); color: var(--o); }
`;

/** The dark side of a document's own look: its accent, light enough to read. */
export function liveLookStyle(look: DocLook): string {
  const lightened = (color: string) => mix('#ffffff', color, 0.5);
  const heading = look.headingColor === undefined ? '' : `${DARK} :is(h1, h2, h3, h4, h5, h6, .toc-title) { color: ${lightened(look.headingColor)}; }\n`;
  return `${heading}${DARK} main a { color: ${lightened(look.accent)}; }
${DARK} .toc a, ${DARK} .box.own-text a, ${DARK} .box.own-text :is(h1, h2, h3, h4, h5, h6) { color: inherit; }
${DARK} :is(h1:not(.title), .title-block .title-rule) { border-color: ${lightened(look.accent)}; }
`;
}
