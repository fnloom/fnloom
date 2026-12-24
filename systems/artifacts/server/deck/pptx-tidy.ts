/**
 * The PowerPoint file pptxgenjs writes, put right where it strays from the schema, and its theme made the deck's:
 * [Content_Types].xml names a slide master per slide though there is one (an Override whose part doesn't exist), and
 * 2D bar, line and area charts list a third axis id that no axis defines (a chart type holds exactly the ids of its
 * axes). The theme's colour scheme becomes the deck's (text, background, secondary text, panels, accent), so
 * PowerPoint's theme colours match the slides, and its font scheme says which of our fonts it stands for. Each slide's
 * title, a plain text box to pptxgenjs, becomes the title placeholder of its layout, so PowerPoint's outline, its slide
 * list and a screen reader name the slide by it. Every other part is kept as written. The file is a zip (fflate).
 */
import { strFromU8, strToU8, unzipSync, zipSync, type Unzipped } from 'fflate';
import { pptFontScheme, titleOn, type Look } from '../../shared/deck-look.ts';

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

/** What a slide's title is called while pptxgenjs writes it, for `titled` to find. */
export const TITLE_NAME = 'Title';

/** A slide with its title as the placeholder of its layout's (its own place, font and colours stay on it). */
export function titled(xml: string): string {
  // pptxgenjs describes a picture without a description by a file name of its own
  return xml.replaceAll(' descr="preencoded.png"', ' descr=""').replace(new RegExp(`(<p:cNvPr id="\\d+" name="${TITLE_NAME}">(?:(?!</p:nvSpPr>)[\\s\\S])*?)<p:cNvSpPr[^>]*/>\\s*<p:nvPr>\\s*</p:nvPr>`), '$1<p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="title"/></p:nvPr>');
}

/** Where a title stands, in inches. */
export interface TitleBox {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

/** A layout (or the master) with the title placeholder its slides' titles belong to, in the deck's look. */
export function withTitlePlaceholder(xml: string, look: Look, box: TitleBox): string {
  const emu = (inches: number) => String(Math.round(inches * 914_400));
  // the font is named as pptxgenjs names it on the slides: PowerPoint picks its stand-in by the first mention
  const font = look.heading.ppt.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  const shape = '<p:sp><p:nvSpPr><p:cNvPr id="1001" name="Title Placeholder"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>'
    + `<p:spPr><a:xfrm><a:off x="${emu(box.x)}" y="${emu(box.y)}"/><a:ext cx="${emu(box.w)}" cy="${emu(box.h)}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>`
    + '<p:txBody><a:bodyPr wrap="square" lIns="0" tIns="0" rIns="0" bIns="0" anchor="t"/>'
    + `<a:lstStyle><a:lvl1pPr algn="l"><a:defRPr sz="${String(Math.round(32 * look.scale) * 100)}" b="1" kern="1200"><a:solidFill>${look.title === undefined ? '<a:schemeClr val="accent1"/>' : `<a:srgbClr val="${titleOn(look, undefined).slice(1).toUpperCase()}"/>`}</a:solidFill><a:latin typeface="${font}" pitchFamily="34" charset="0"/><a:ea typeface="${font}" pitchFamily="34" charset="-122"/><a:cs typeface="${font}" pitchFamily="34" charset="-120"/></a:defRPr></a:lvl1pPr></a:lstStyle>`
    + '<a:p><a:r><a:rPr lang="en-US"/><a:t>Title</a:t></a:r></a:p></p:txBody></p:sp>';
  return /<p:ph\b[^>]*type="title"/.test(xml) ? xml : xml.replace(/<\/p:grpSpPr>/, (end) => `${end}${shape}`);
}

/** The file with its content types and charts as the schema has them, its titles as titles, and its theme in the deck's colours. */
export function tidyPptx(bytes: Uint8Array, look: Look, title: TitleBox): Uint8Array {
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
    if (/^ppt\/slides\/slide\d+\.xml$/.test(name)) { edit(name, titled); }
    if (/^ppt\/(?:slideLayouts\/slideLayout|slideMasters\/slideMaster)\d+\.xml$/.test(name)) { edit(name, (xml) => withTitlePlaceholder(xml, look, title)); }
    if (name === 'ppt/theme/theme1.xml') { edit(name, (xml) => themeInLook(xml, look)); }
  }
  return zipSync(files, { level: 6 });
}
