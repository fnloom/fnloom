/**
 * The PowerPoint file pptxgenjs writes, put right where it strays from the schema, and its theme made the deck's:
 * [Content_Types].xml names a slide master per slide though there is one (an Override whose part doesn't exist), and
 * 2D bar, line and area charts list a third axis id that no axis defines (a chart type holds exactly the ids of its
 * axes). The theme's colour scheme becomes the deck's (text, background, secondary text, panels, accent), so
 * PowerPoint's theme colours match the slides, and its font scheme says which of our fonts it stands for. Every other part is kept as written. The file is a zip (fflate).
 */
import { strFromU8, strToU8, unzipSync, zipSync, type Unzipped } from 'fflate';
import { pptFontScheme, type Look } from '../../shared/deck-look.ts';

/** A colour as the theme takes it. */
function hex(color: string): string {
  return color.replace(/^#/, '').toUpperCase();
}

/** [Content_Types].xml without the Overrides whose part isn't in the file. */
export function dropDanglingOverrides(xml: string, files: Unzipped): string {
  const present = new Set(Object.keys(files).map((name) => name.toLowerCase()));
  return xml.replace(/<Override\b[^>]*\bPartName="([^"]*)"[^>]*\/>/g, (whole, part: string) => present.has(part.replace(/^\//, '').toLowerCase()) ? whole : '');
}

/** A chart part with each chart type listing only the axis ids its chart's axes define. */
export function dropUndefinedAxisIds(xml: string): string {
  const defined = new Set([...xml.matchAll(/<c:(?:catAx|valAx|dateAx|serAx)>\s*<c:axId val="(\d+)"\/>/g)].map((match) => match[1]));
  return xml.replace(/<c:(\w+Chart)>[\s\S]*?<\/c:\1>/g, (type) => type.replace(/<c:axId val="(\d+)"\/>/g, (axis, id: string) => defined.has(id) ? axis : ''));
}

/** A theme part with its colour scheme in the deck's look, and its fonts named for the deck's. */
export function themeInLook(xml: string, look: Look): string {
  const slot = (name: string, color: string) => `<a:${name}><a:srgbClr val="${hex(color)}"/></a:${name}>`;
  return xml.replace(/<a:fontScheme name="[^"]*"/, `<a:fontScheme name="${pptFontScheme(look.heading, look.font)}"`).replace(/<a:clrScheme\b[^>]*>([\s\S]*?)<\/a:clrScheme>/, (_whole, inner: string) => {
    let out = inner;
    const set = (name: string, color: string) => { out = out.replace(new RegExp(`<a:${name}>[\\s\\S]*?</a:${name}>`), slot(name, color)); };
    // the master maps bg1/tx1 to lt1/dk1 and bg2/tx2 to lt2/dk2
    set('dk1', look.text);
    set('lt1', look.base);
    set('dk2', look.dim);
    set('lt2', look.code);
    set('accent1', look.accent);
    set('hlink', look.accent);
    return `<a:clrScheme name="Deck">${out}</a:clrScheme>`;
  });
}

/** The file with its content types and charts as the schema has them, and its theme in the deck's colours. */
export function tidyPptx(bytes: Uint8Array, look: Look): Uint8Array {
  const files = unzipSync(bytes);
  const edit = (name: string, change: (xml: string) => string) => {
    const part = files[name];
    if (part === undefined) { return; }
    const before = strFromU8(part);
    const after = change(before);
    if (after !== before) { files[name] = strToU8(after); }
  };
  edit('[Content_Types].xml', (xml) => dropDanglingOverrides(xml, files));
  for (const name of Object.keys(files)) {
    if (/^ppt\/charts\/chart\d+\.xml$/.test(name)) { edit(name, dropUndefinedAxisIds); }
    if (name === 'ppt/theme/theme1.xml') { edit(name, (xml) => themeInLook(xml, look)); }
  }
  return zipSync(files, { level: 6 });
}
