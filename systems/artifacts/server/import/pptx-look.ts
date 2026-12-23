/**
 * What a PowerPoint file says about its look: its theme's accent, colours and fonts, the background, logo and small
 * print of the layout most slides use (else of its master), the slide size, and which slides are animated. Read from
 * its parts, never drawn.
 */
import type { Element } from 'domhandler';
import { textContent } from 'domutils';
import type { Unzipped } from 'fflate';
import { hexColor, type Fill, type LogoCorner } from '../../shared/deck-look.ts';
import type { LookFacts } from './docx-look.ts';
import { readXml, type Budget } from './limits.ts';
import { at, EMU, find, fontHints, kids, mainPart, num, pickedAccent, readTheme, relations, walk, type Theme } from './ooxml.ts';
import type { RunningLine } from './tree.ts';

export interface PptxFacts extends LookFacts {
  /** The slides with animations, by number. */
  readonly animated: readonly number[];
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

  const slides = linked('p:sldIdLst', 'p:sldId').map((path) => ({ layout: next(path, 'slideLayout'), ...readSlide(read(path, 'p:sld')) }));
  const uses = new Map<string, number>();
  for (const { layout } of slides) { if (layout !== undefined) { uses.set(layout, (uses.get(layout) ?? 0) + 1); } }
  const layoutPath = [...uses].sort((a, b) => b[1] - a[1])[0]?.[0];
  const masterPath = next(layoutPath, 'slideMaster') ?? linked('p:sldMasterIdLst', 'p:sldMasterId')[0];
  const layout = read(layoutPath, 'p:sldLayout');
  const master = read(masterPath, 'p:sldMaster');
  const themePath = next(masterPath, 'theme');
  const theme = readTheme(themePath === undefined ? undefined : readXml(parts, themePath, budget));

  const size = at(show, 'p:sldSz');
  const slide = { width: (num(size, 'cx') ?? 12_192_000) / EMU, height: (num(size, 'cy') ?? 6_858_000) / EMU };
  const colours = new Colours(theme, at(master, 'p:clrMap'));
  const accent = pickedAccent(theme.colours.get('accent1'));
  const background = colours.background(layout) ?? colours.background(master);
  const text = colours.of(at(master, 'p:txStyles/p:bodyStyle/a:lvl1pPr/a:defRPr/a:solidFill')) ?? colours.named('tx1');
  const fixed = [[layoutPath, layout], [masterPath, master]] as const;
  const drawn = fixed.map(([path, root]) => {
    const { logo, footer } = root === undefined ? {} : fixedOn(root, slide);
    const media = logo === undefined || path === undefined ? undefined : relations(parts, path, budget).find((rel) => rel.id === logo.id)?.path;
    return { footer, logo: logo === undefined || media === undefined ? undefined : { path: media, corner: logo.corner } };
  });
  const footerText = slides.map((one) => one.footer).find((one) => one !== '');
  const footer = footerText === undefined ? drawn.map((one) => one.footer).find((one) => one !== undefined) : { left: footerText };
  const logo = drawn.map((one) => one.logo).find((one) => one !== undefined);
  return {
    look: {
      ...(accent === undefined ? {} : { accent }), ...(text === undefined ? {} : { text }), ...(background === undefined ? {} : { background }),
      ...fontHints(theme.minor, theme.major), slide, ...(footer === undefined ? {} : { footer }), ...(slides.some((one) => one.numbered) ? { slideNumbers: true } : {}),
    },
    ...(logo === undefined ? {} : { logo }),
    diagrams: slides.reduce((sum, one) => sum + one.diagrams, 0), objects: slides.reduce((sum, one) => sum + one.objects, 0),
    animated: slides.flatMap((one, i) => one.animated ? [i + 1] : []),
  };
}

/** What a slide itself holds that its text doesn't say. */
function readSlide(root: Element | undefined): { animated: boolean; numbered: boolean; footer: string; diagrams: number; objects: number } {
  const found = { animated: false, numbered: false, footer: '', diagrams: 0, objects: 0 };
  for (const one of walk(root)) {
    switch (one.name) {
      case 'p:cTn': found.animated ||= one.attribs['presetClass'] !== undefined; break;
      case 'p:oleObj': found.objects += 1; break;
      case 'a:graphicData': if ((one.attribs['uri'] ?? '').endsWith('/diagram')) { found.diagrams += 1; } break;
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
function fixedOn(root: Element, slide: { width: number; height: number }): { logo?: { id: string; corner: LogoCorner }; footer?: RunningLine } {
  let logo: { id: string; corner: LogoCorner } | undefined;
  let footer: RunningLine | undefined;
  for (const one of walk(at(root, 'p:cSld/p:spTree'))) {
    if (one.name !== 'p:pic' && one.name !== 'p:sp') { continue; }
    const place = at(one, 'p:spPr/a:xfrm');
    const part = (element: string, attribute: string, whole: number) => { const value = num(at(place, element), attribute); return value === undefined ? undefined : value / EMU / whole; };
    const [x, y, width, height] = [part('a:off', 'x', slide.width), part('a:off', 'y', slide.height), part('a:ext', 'cx', slide.width), part('a:ext', 'cy', slide.height)];
    if (x === undefined || y === undefined || width === undefined || height === undefined) { continue; }
    const right = x + width / 2 > 0.5;
    const id = one.name === 'p:pic' ? find(one, 'a:blip')?.attribs['r:embed'] : undefined;
    if (logo === undefined && id !== undefined && width * height <= LOGO_AREA) { logo = { id, corner: `${y + height / 2 > 0.5 ? 'bottom' : 'top'}-${right ? 'right' : 'left'}` }; }
    const text = one.name === 'p:sp' && holder(one) === undefined && y > SMALL_PRINT ? shapeText(one) : '';
    if (footer === undefined && text !== '') { footer = right ? { right: text } : { left: text }; }
  }
  return { ...(logo === undefined ? {} : { logo }), ...(footer === undefined ? {} : { footer }) };
}
