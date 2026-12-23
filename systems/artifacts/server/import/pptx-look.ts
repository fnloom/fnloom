/**
 * What a PowerPoint file says about its look: its theme's accent, colours and fonts, the background, logo and small
 * print of the layout most slides use (else of its master), the slide size, which slides are animated, and what each
 * slide and chart says that its text doesn't. Read from its parts, never drawn.
 */
import type { Document, Element } from 'domhandler';
import { textContent } from 'domutils';
import type { Unzipped } from 'fflate';
import { contrastOn, hexColor, MIN_CONTRAST, type Fill, type LogoCorner } from '../../shared/deck-look.ts';
import type { SlideFacts } from './adapter.ts';
import { readChart, type ChartPart } from './charts.ts';
import type { LookFacts } from './docx-look.ts';
import { readXml, type Budget } from './limits.ts';
import { at, EMU, find, fontHints, kids, mainPart, num, pickedAccent, readTheme, relations, walk, type Theme } from './ooxml.ts';
import { backdropOf, slideDrawing, slideFacts, type Drawn } from './pptx-slides.ts';
import type { RunningLine } from './tree.ts';

export interface PptxFacts extends LookFacts {
  /** The slides with animations, by number. */
  readonly animated: readonly number[];
  readonly slides: readonly SlideFacts[];
  readonly drawn: readonly Drawn[];
  /** The part of the picture behind each slide. */
  readonly backdrops: ReadonlyArray<string | undefined>;
  readonly charts: ReadonlyMap<string, ChartPart>;
  /** Charts of the kinds Office keeps apart (a waterfall, a funnel), which the parser doesn't read. */
  readonly newCharts: number;
  /** The names slides are grouped under. */
  readonly groups: readonly string[];
  /** What the background most slides have is drawn with, when the deck's is one colour in place of it. */
  readonly flattened?: 'gradient' | 'picture' | 'pattern';
}

/** The largest part of a slide a picture on every slide may cover and still be a logo. */
const LOGO_AREA = 0.15;
/** Words of a layout's own below this part of the slide are its small print. */
const SMALL_PRINT = 0.85;

/** Read what a PowerPoint file says about itself. */
export function readPptxLook(parts: Unzipped, budget: Budget): PptxFacts {
  const main = mainPart(parts, 'ppt/presentation.xml', budget);
  const show = at(readXml(parts, main, budget), 'p:presentation');
  const rels = relations(parts, main, budget);
  const linked = (list: string, item: string) => kids(at(show, list), item).flatMap((one) => { const path = rels.find((rel) => rel.id === one.attribs['r:id'])?.path; return path === undefined ? [] : [path]; });
  const next = (path: string | undefined, type: string) => path === undefined ? undefined : relations(parts, path, budget).find((rel) => rel.type === type)?.path;
  const read = (path: string | undefined, root: string) => path === undefined ? undefined : at(readXml(parts, path, budget), root);

  const roots = new Map<string, Element | undefined>();
  const kept = (path: string | undefined, root: string) => { if (path !== undefined && !roots.has(path)) { roots.set(path, read(path, root)); } return path === undefined ? undefined : roots.get(path); };
  const slides = linked('p:sldIdLst', 'p:sldId').map((path) => {
    const root = read(path, 'p:sld');
    const layout = next(path, 'slideLayout');
    const parents = { layout: kept(layout, 'p:sldLayout'), master: kept(next(layout, 'slideMaster'), 'p:sldMaster') };
    const behind = (from: string | undefined, of: Element | undefined) => { const id = backdropOf(of); return id === undefined || from === undefined ? undefined : relations(parts, from, budget).find((rel) => rel.id === id)?.path; };
    const plain = at(root, 'p:cSld/p:bg') === undefined;
    const bare = plain && at(parents.layout, 'p:cSld/p:bg') === undefined;
    return { layout, facts: slideFacts(root, parents), shapes: slideDrawing(root), backdrop: behind(path, root) ?? (plain ? behind(layout, parents.layout) : undefined) ?? (bare ? behind(next(layout, 'slideMaster'), parents.master) : undefined), ...readSlide(root) };
  });
  const uses = new Map<string, number>();
  for (const { layout } of slides) { if (layout !== undefined) { uses.set(layout, (uses.get(layout) ?? 0) + 1); } }
  const layoutPath = [...uses].sort((a, b) => b[1] - a[1])[0]?.[0];
  const masterPath = next(layoutPath, 'slideMaster') ?? linked('p:sldMasterIdLst', 'p:sldMasterId')[0];
  const layout = read(layoutPath, 'p:sldLayout');
  const master = read(masterPath, 'p:sldMaster');
  const themePath = next(masterPath, 'theme');
  const themed = themePath === undefined ? undefined : readXml(parts, themePath, budget);
  const theme = readTheme(themed);

  const size = at(show, 'p:sldSz');
  const slide = { width: (num(size, 'cx') ?? 12_192_000) / EMU, height: (num(size, 'cy') ?? 6_858_000) / EMU };
  const colours = new Colours(theme, at(master, 'p:clrMap'));
  const accent = pickedAccent(theme.colours.get('accent1'));
  const background = colours.background(layout) ?? colours.background(master);
  const flattened = flattenedFill(at(layout, 'p:cSld/p:bg') ?? at(master, 'p:cSld/p:bg'), themed);
  const said = colours.of(at(master, 'p:txStyles/p:bodyStyle/a:lvl1pPr/a:defRPr/a:solidFill')) ?? colours.named('tx1');
  const titles = colours.of(at(master, 'p:txStyles/p:titleStyle/a:lvl1pPr/a:defRPr/a:solidFill')) ?? colours.named('tx1');
  // slides drawn by hand have words in a colour of their own over a background the master's can't be read on
  const text = said !== undefined && contrastOn(said, background ?? { kind: 'solid', color: '#ffffff' }) >= MIN_CONTRAST ? said : undefined;
  const fixed = [[layoutPath, layout], [masterPath, master]] as const;
  const drawn = fixed.map(([path, root]) => {
    const { logo, footer } = root === undefined ? {} : fixedOn(root, slide);
    const media = logo === undefined || path === undefined ? undefined : relations(parts, path, budget).find((rel) => rel.id === logo.id)?.path;
    return { footer, logo: logo === undefined || media === undefined ? undefined : { path: media, corner: logo.corner, ...(logo.slot === undefined ? {} : { slot: logo.slot }) } };
  });
  const footerText = slides.map((one) => one.footer).find((one) => one !== '');
  const footer = footerText === undefined ? drawn.map((one) => one.footer).find((one) => one !== undefined) : { left: footerText };
  const logo = drawn.map((one) => one.logo).find((one) => one !== undefined);
  return {
    look: {
      ...(accent === undefined ? {} : { accent }), ...(text === undefined ? {} : { text }), ...(titles === undefined ? {} : { titleColor: titles }), ...(background === undefined ? {} : { background }),
      ...fontHints(theme.minor, theme.major), slide, ...(footer === undefined ? {} : { footer }), ...(slides.some((one) => one.numbered) ? { slideNumbers: true } : {}),
    },
    ...(logo === undefined ? {} : { logo }),
    diagrams: slides.reduce((sum, one) => sum + one.diagrams, 0), objects: slides.reduce((sum, one) => sum + one.objects, 0),
    animated: slides.flatMap((one, i) => one.animated ? [i + 1] : []),
    slides: slides.map((one) => one.facts), drawn: slides.map((one) => one.shapes), backdrops: slides.map((one) => one.backdrop),
    charts: new Map(Object.keys(parts).filter((path) => /^ppt\/charts\/chart\d*\.xml$/.test(path)).map((path) => [path.slice(path.lastIndexOf('/') + 1), readChart(readXml(parts, path, budget), (name) => colours.named(name))])),
    newCharts: slides.reduce((sum, one) => sum + one.newCharts, 0),
    groups: [...walk(show)].filter((one) => one.name === 'p14:section').map((one) => one.attribs['name'] ?? '').filter((name) => name !== '' && name !== 'Default Section'),
    ...(flattened === undefined ? {} : { flattened }),
  };
}

/** Where a theme's own background fills start (`p:bgRef idx="1001"` is the first). */
const THEME_BACKGROUNDS = 1001;

/** What a background is drawn with that a deck's one colour is not: a gradient or picture of the theme's, or a pattern. */
function flattenedFill(background: Element | undefined, theme: Document | undefined): PptxFacts['flattened'] {
  if (at(background, 'p:bgPr/a:pattFill') !== undefined) { return 'pattern'; }
  const index = num(at(background, 'p:bgRef'), 'idx');
  const fill = index === undefined ? undefined : kids(at(theme, 'a:theme/a:themeElements/a:fmtScheme/a:bgFillStyleLst'))[index - THEME_BACKGROUNDS];
  switch (fill?.name) {
    case 'a:gradFill': return 'gradient';
    case 'a:blipFill': return 'picture';
    case 'a:pattFill': return 'pattern';
    case undefined: default: return undefined;
  }
}

/** What a slide itself holds that its text doesn't say. */
function readSlide(root: Element | undefined): { animated: boolean; numbered: boolean; footer: string; diagrams: number; objects: number; newCharts: number } {
  const found = { animated: false, numbered: false, footer: '', diagrams: 0, objects: 0, newCharts: 0 };
  for (const one of walk(root)) {
    switch (one.name) {
      case 'p:cTn': found.animated ||= one.attribs['presetClass'] !== undefined; break;
      case 'p:oleObj': found.objects += 1; break;
      case 'a:graphicData': if ((one.attribs['uri'] ?? '').endsWith('/diagram')) { found.diagrams += 1; } if ((one.attribs['uri'] ?? '').endsWith('/chartex')) { found.newCharts += 1; } break;
      case 'p:sp': {
        const kind = holder(one);
        found.numbered ||= kind === 'sldNum';
        if (kind === 'ftr') { found.footer = shapeText(one); }
        break;
      }
      default: break;
    }
  }
  return found;
}

/** The colours a master gives by role, over its theme. */
class Colours {
  readonly #theme: Theme;
  readonly #map: Element | undefined;

  constructor(theme: Theme, map: Element | undefined) {
    this.#theme = theme;
    this.#map = map;
  }

  /** A colour by its role (`tx1`, `bg1`) or its place in the theme (`accent1`). */
  named(name: string): string | undefined {
    return this.#theme.colours.get(this.#map?.attribs[name] ?? name);
  }

  /** The colour inside a fill; a shade of a theme colour is taken as the colour. */
  of(fill: Element | undefined): string | undefined {
    const colour = kids(fill)[0];
    if (colour?.name === 'a:schemeClr') { return this.named(colour.attribs['val'] ?? ''); }
    return hexColor(`#${colour?.attribs['lastClr'] ?? colour?.attribs['val'] ?? ''}`);
  }

  /** A master's or layout's background: a colour, or a gradient by its two ends; a picture or pattern is none. */
  background(root: Element | undefined): Fill | undefined {
    const bg = at(root, 'p:cSld/p:bg');
    const stops = kids(at(bg, 'p:bgPr/a:gradFill/a:gsLst'), 'a:gs').sort((a, b) => (num(a, 'pos') ?? 0) - (num(b, 'pos') ?? 0));
    const from = this.of(stops[0]);
    const to = this.of(stops.at(-1));
    if (from !== undefined && to !== undefined) { return { kind: 'gradient', from, to }; }
    const color = this.of(at(bg, 'p:bgPr/a:solidFill')) ?? this.of(at(bg, 'p:bgRef'));
    return color === undefined ? undefined : { kind: 'solid', color };
  }
}

/** The kind of a placeholder shape (`title`, `ftr`, `sldNum`), or undefined for a shape of its own. */
function holder(shape: Element): string | undefined {
  const place = at(shape, 'p:nvSpPr/p:nvPr/p:ph');
  return place === undefined ? undefined : place.attribs['type'] ?? 'body';
}

/** A shape's words on one line. */
function shapeText(shape: Element): string {
  return kids(at(shape, 'p:txBody'), 'a:p').map((one) => textContent(one)).join(' ').replace(/\s+/g, ' ').trim();
}

/** What a layout or master draws on every slide: a small picture (its logo) and words along the bottom. */
function fixedOn(root: Element, slide: { width: number; height: number }): { logo?: { id: string; corner: LogoCorner; slot?: string }; footer?: RunningLine } {
  let logo: { id: string; corner: LogoCorner; slot?: string } | undefined;
  let footer: RunningLine | undefined;
  for (const one of walk(at(root, 'p:cSld/p:spTree'))) {
    if (one.name !== 'p:pic' && one.name !== 'p:sp') { continue; }
    const place = at(one, 'p:spPr/a:xfrm');
    const part = (element: string, attribute: string, whole: number) => { const value = num(at(place, element), attribute); return value === undefined ? undefined : value / EMU / whole; };
    const [x, y, width, height] = [part('a:off', 'x', slide.width), part('a:off', 'y', slide.height), part('a:ext', 'cx', slide.width), part('a:ext', 'cy', slide.height)];
    if (x === undefined || y === undefined || width === undefined || height === undefined) { continue; }
    const right = x + width / 2 > 0.5;
    const id = one.name === 'p:pic' ? find(one, 'a:blip')?.attribs['r:embed'] : undefined;
    // a picture that runs off an edge is part of the design, not a logo
    const clear = x > 0.004 && y > 0.004 && x + width < 0.996 && y + height < 0.996;
    if (logo === undefined && id !== undefined && clear && width * height <= LOGO_AREA) {
      const alt = find(one, 'p:cNvPr')?.attribs['descr'] ?? '';
      logo = { id, corner: `${y + height / 2 > 0.5 ? 'bottom' : 'top'}-${right ? 'right' : 'left'}`, ...(alt.startsWith('{{') ? { slot: alt } : {}) };
    }
    const text = one.name === 'p:sp' && holder(one) === undefined && y > SMALL_PRINT ? shapeText(one) : '';
    if (footer === undefined && text !== '') { footer = right ? { right: text } : { left: text }; }
  }
  return { ...(logo === undefined ? {} : { logo }), ...(footer === undefined ? {} : { footer }) };
}
