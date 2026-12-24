/**
 * A deck's slides as the app's slide view draws them, read line by line in the browser (no Markdown parser here): the
 * deck's look and brand from its front matter, and each slide's title, columns, panels, callouts, table looks,
 * background and split pictures, sized pictures and its own background, dimming, text colour and alignment. Each
 * piece's Markdown is drawn by the document preview, so diagrams, widgets and pictures draw as they do in documents.
 */
import {
  CALLOUT_MARK, DECK_FONTS, calloutKind, DECK_SCALES, DECK_THEMES, LOGO_CORNERS, boxOpen, calloutColors, boxColors, hexColor, isBoxClose, readDim,
  readPictureAlt, readSlideBackground, resolveLook, slideLook, tableLookOf,
  type CalloutKind, type DeckFont, type DeckScale, type DeckTheme, type Fill, type Look, type LogoCorner, type SlideAlign, type SlideSide, type TableLook,
} from '../shared/deck-look.ts';

/** A piece of a slide's column as the view draws it. */
export type ViewBlock =
  | { readonly kind: 'markdown'; readonly markdown: string }
  | { readonly kind: 'picture'; readonly markdown: string; readonly width?: number; readonly height?: number; readonly grow?: boolean }
  | { readonly kind: 'table'; readonly look: TableLook; readonly markdown: string }
  | { readonly kind: 'callout'; readonly callout: CalloutKind; readonly label: string; readonly color: string; readonly fill: string; readonly markdown: string }
  | { readonly kind: 'box'; readonly fill: string; readonly text: string; readonly blocks: ViewBlock[] };

/** A picture placed on the slide (full-bleed or one side), as Markdown the preview draws. */
export interface ViewPicture {
  readonly markdown: string;
  readonly fit: 'cover' | 'contain';
  readonly side?: SlideSide;
  readonly share: number;
}

/** A slide as the view draws it. */
export interface SlideView {
  /** The title heading's text as Markdown (inline), or empty. */
  readonly title: string;
  readonly columns: ViewBlock[][];
  readonly backdrop?: ViewPicture;
  readonly split?: ViewPicture;
  readonly fill?: Fill;
  readonly dim: number;
  readonly color?: string;
  readonly align: SlideAlign;
  /** The slide's colours (its own over the deck's). */
  readonly look: Look;
}

/** The deck's brand as the view draws it. */
export interface ViewBrand {
  readonly footer?: string;
  readonly numbers: boolean;
  readonly logo?: string;
  readonly logoAt: LogoCorner;
  readonly skipTitle: boolean;
}

/** A front matter value without its quotes. */
function unquote(text: string): string {
  return text.trim().replace(/^(["'])(.*)\1$/, '$2').trim();
}

/** The deck's look and brand from its front matter's `key: value` lines (what isn't valid is left out). */
export function readFront(yaml: string): { theme: DeckTheme; look: Look; brand: ViewBrand } {
  const fields = new Map<string, string>();
  for (const line of yaml.split('\n')) {
    const match = /^([A-Za-z]+)\s*:\s*(.*)$/.exec(line.trim());
    if (match !== null) { fields.set(match[1] ?? '', unquote(match[2] ?? '')); }
  }
  const pick = <T extends string>(key: string, names: readonly T[]): T | undefined => names.find((one) => one === fields.get(key));
  const theme = pick('theme', DECK_THEMES) ?? 'light';
  const font: DeckFont | undefined = pick('font', DECK_FONTS);
  const headingFont: DeckFont | undefined = pick('headingFont', DECK_FONTS);
  const scale: DeckScale | undefined = pick('scale', DECK_SCALES);
  const look = resolveLook({ theme, accent: fields.get('accent'), background: fields.get('background'), text: fields.get('text'), titleColor: fields.get('titleColor'), font, headingFont, scale });
  const footer = fields.get('footer');
  const logo = fields.get('logo');
  return {
    theme, look,
    brand: {
      ...(footer === undefined || footer === '' ? {} : { footer }), ...(logo === undefined || logo === '' ? {} : { logo }),
      numbers: fields.get('numbers') !== 'false', logoAt: pick('logoAt', LOGO_CORNERS) ?? 'top-right', skipTitle: fields.get('skipTitle') !== 'false',
    },
  };
}

/** The layouts split into columns, and how many each has. */
const COLUMNS: Readonly<Record<string, number>> = { 'two-column': 2, 'three-column': 3, comparison: 2 };

const IMAGE = /!\[([^\]]*)\]\(([^)\s]+)\)/g;

/** A line that is only pictures marked `bg`: each picture's alt and URL. */
function bgLine(line: string): Array<{ alt: string; url: string }> | undefined {
  const pictures = [...line.matchAll(IMAGE)].map((match) => ({ alt: match[1] ?? '', url: match[2] ?? '' }));
  if (pictures.length === 0 || line.replace(IMAGE, '').trim() !== '') { return undefined; }
  return pictures.every((one) => readPictureAlt(one.alt).bg) ? pictures : undefined;
}

/** A line that is one picture with a size (`w:400`, `h:200`, `fit`): its Markdown (alt cleaned) and size. */
function sizedPicture(line: string): ViewBlock | undefined {
  const match = /^\s*!\[([^\]]*)\]\(([^)\s]+)\)\s*$/.exec(line);
  if (match === null) { return undefined; }
  const spec = readPictureAlt(match[1] ?? '');
  if (spec.bg || (spec.width === undefined && spec.height === undefined && spec.grow !== true)) { return undefined; }
  return { kind: 'picture', markdown: `![${spec.alt}](${match[2] ?? ''})`, ...(spec.width === undefined ? {} : { width: spec.width }), ...(spec.height === undefined ? {} : { height: spec.height }), ...(spec.grow === true ? { grow: true } : {}) };
}

/** Lines of a column as blocks: callouts, tables with a look, sized pictures and Markdown between. */
function blocksOf(lines: readonly string[], look: Look): ViewBlock[] {
  const out: ViewBlock[] = [];
  let text: string[] = [];
  let fence = '';
  let tableLook: TableLook | undefined;
  const flush = () => { const markdown = text.join('\n').trim(); if (markdown !== '') { out.push({ kind: 'markdown', markdown }); } text = []; };
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker !== undefined) { fence = fence === '' ? marker : (line.trim().startsWith(fence) ? '' : fence); }
    if (fence !== '' || marker !== undefined) { text.push(line); continue; }
    const asked = tableLookOf(line);
    if (asked !== undefined) { tableLook = asked; continue; }
    if (tableLook !== undefined && line.trim().startsWith('|')) {
      flush();
      const rows: string[] = [];
      while (index < lines.length && (lines[index] ?? '').trim().startsWith('|')) { rows.push(lines[index] ?? ''); index += 1; }
      index -= 1;
      out.push({ kind: 'table', look: tableLook, markdown: rows.join('\n') });
      tableLook = undefined;
      continue;
    }
    const callout = /^\s*>\s?(.*)$/.exec(line);
    const mark = callout === null ? null : CALLOUT_MARK.exec(callout[1] ?? '');
    if (callout !== null && mark !== null) {
      flush();
      const body: string[] = [];
      index += 1;
      while (index < lines.length && /^\s*>/.test(lines[index] ?? '')) { body.push((lines[index] ?? '').replace(/^\s*>\s?/, '')); index += 1; }
      index -= 1;
      const kind = calloutKind(mark[1]);
      const colors = calloutColors(kind, look);
      out.push({ kind: 'callout', callout: kind, label: (mark[2] ?? '').trim() || colors.label, color: colors.color, fill: colors.fill, markdown: body.join('\n').trim() });
      continue;
    }
    const sized = sizedPicture(line);
    if (sized !== undefined) { flush(); out.push(sized); continue; }
    text.push(line);
  }
  flush();
  return out;
}

/** A column's lines as blocks, panels (one level) between their open and close comments. */
function columnBlocks(lines: readonly string[], look: Look): ViewBlock[] {
  const out: ViewBlock[] = [];
  let plain: string[] = [];
  let box: { tone: string; lines: string[] } | undefined;
  const close = () => {
    if (box === undefined) { return; }
    const colors = boxColors(box.tone, look);
    out.push({ kind: 'box', fill: colors.fill, text: colors.text, blocks: blocksOf(box.lines, { ...look, text: colors.text }) });
    box = undefined;
  };
  for (const line of lines) {
    const tone = boxOpen(line);
    if (tone !== undefined && box === undefined) { out.push(...blocksOf(plain, look)); plain = []; box = { tone, lines: [] }; continue; }
    if (isBoxClose(line)) { close(); continue; }
    if (box === undefined) { plain.push(line); } else if (tone === undefined) { box.lines.push(line); }
  }
  out.push(...blocksOf(plain, look));
  close();
  return out;
}

/** A slide's own look directives, read from its comments. */
export interface ViewStyle {
  readonly background?: string;
  readonly dim?: string;
  readonly color?: string;
  readonly align?: string;
}

/** Lay a slide out for the view from its text (the slide, layout and notes directives taken out; markers kept). */
export function slideView(text: string, layout: string, style: ViewStyle, deckLook: Look): SlideView {
  const lines = text.split('\n');
  // the title: the first heading (level 1 or 2; any level is a big number)
  let title = '';
  const first = lines.findIndex((line) => line.trim() !== '');
  const heading = first < 0 ? null : /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(lines[first] ?? '');
  if (heading !== null && layout !== 'blank' && ((heading[1] ?? '').length <= 2 || layout === 'big-number')) {
    title = heading[2] ?? '';
    lines.splice(first, 1);
  }
  let backdrop: ViewPicture | undefined;
  let split: ViewPicture | undefined;
  const background = style.background === undefined ? undefined : readSlideBackground(style.background);
  if (background !== undefined && 'picture' in background) { backdrop = { markdown: `![](${background.picture})`, fit: 'cover', share: 1 }; }
  const kept: string[] = [];
  let fence = '';
  for (const line of lines) {
    const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker !== undefined) { fence = fence === '' ? marker : (line.trim().startsWith(fence) ? '' : fence); }
    const pictures = fence === '' && marker === undefined ? bgLine(line) : undefined;
    if (pictures === undefined) { kept.push(line); continue; }
    for (const picture of pictures) {
      const spec = readPictureAlt(picture.alt);
      const placed = { markdown: `![${spec.alt}](${picture.url})`, fit: spec.fit ?? 'cover', share: spec.share ?? 0.5 } as const;
      if (spec.side !== undefined && split === undefined) { split = { ...placed, side: spec.side }; } else if (spec.side === undefined && backdrop === undefined) { backdrop = placed; }
    }
  }
  if (layout === 'title-image' && split === undefined) {
    const at = kept.findIndex((line) => /^\s*!\[[^\]]*\]\([^)\s]+\)\s*$/.test(line));
    const found = at < 0 ? null : /!\[([^\]]*)\]\(([^)\s]+)\)/.exec(kept[at] ?? '');
    if (found !== null) { split = { markdown: `![${readPictureAlt(found[1] ?? '').alt}](${found[2] ?? ''})`, fit: 'cover', side: 'right', share: 0.45 }; kept.splice(at, 1); }
  }
  const fill = background !== undefined && 'fill' in background ? background.fill : undefined;
  const dim = style.dim === undefined ? 0 : readDim(style.dim) ?? 0;
  const color = hexColor(style.color);
  const look = slideLook(deckLook, { fill, color: color ?? (backdrop !== undefined && dim >= 0.3 ? '#ffffff' : undefined) });
  const many = COLUMNS[layout] !== undefined;
  const columns: string[][] = [[]];
  for (const line of kept) {
    if (/^\s*<!--\s*column\s*-->\s*$/i.test(line)) { if (many) { columns.push([]); } continue; }
    columns.at(-1)?.push(line);
  }
  const align: SlideAlign = style.align === 'center' || style.align === 'left' ? style.align : layout === 'title' || layout === 'big-number' ? 'center' : 'left';
  return {
    title, columns: columns.map((column) => columnBlocks(column, look)),
    ...(backdrop === undefined ? {} : { backdrop }), ...(split === undefined ? {} : { split }), ...(fill === undefined ? {} : { fill }),
    dim, ...(color === undefined ? {} : { color }), align, look,
  };
}

/** A fill as CSS. */
export function cssFill(fill: Fill): string {
  return fill.kind === 'solid' ? fill.color : `linear-gradient(135deg, ${fill.from}, ${fill.to})`;
}
