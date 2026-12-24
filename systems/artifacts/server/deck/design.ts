/**
 * A slide as every renderer draws it: its title, its columns (split at `<!-- column -->` lines) as segments (plain
 * Markdown flow, filled panels, callouts and tables with their look), its pictures placed (a full-bleed backdrop, one
 * side of a split slide, inline sizes), and its own background, dimming, text colour and alignment. Worked out from
 * the slide's Markdown tree without changing it, so one parse serves every format.
 */
import type { ChartGround } from '@fnloom/system-widgets';
import type { Heading, Image, RootContent, Table } from 'mdast';
import {
  boxColors, boxOpen, calloutColors, isBoxClose, mix, readFill, readPictureAlt, readSlideBackground, slideLook, tableLookOf,
  type CalloutKind, type Fill, type Look, type PictureSpec, type SlideAlign, type SlideSide, type TableLook,
} from '../../shared/deck-look.ts';
import { calloutOf } from '../markdown/directives.ts';
import { walkTree, type ParsedDoc } from '../markdown/parse.ts';
import { COLUMN_LAYOUTS, type Slide } from './parse.ts';

/** A piece of a column: Markdown flowed as it is, a filled panel, a callout, or a table with a look. */
export type Segment =
  | { readonly kind: 'flow'; readonly nodes: RootContent[] }
  | { readonly kind: 'box'; readonly tone: string; readonly inner: Segment[] }
  | { readonly kind: 'callout'; readonly callout: CalloutKind; readonly title: string; readonly nodes: RootContent[] }
  | { readonly kind: 'table'; readonly look: TableLook; readonly node: Table };

/** A picture placed on the slide: full-bleed, or one side of a split slide. */
export interface PlacedPicture {
  readonly url: string;
  readonly alt: string;
  readonly fit: 'cover' | 'contain';
  readonly side?: SlideSide;
  /** A split's share of the slide's width. */
  readonly share: number;
}

/** A slide laid out. */
export interface SlideDesign {
  readonly title?: Heading;
  readonly columns: Segment[][];
  /** The full-bleed picture behind the slide. */
  readonly backdrop?: PlacedPicture;
  /** The picture on one side of a split slide (content takes the rest). */
  readonly split?: PlacedPicture;
  /** The slide's own background paint. */
  readonly fill?: Fill;
  /** How much a backdrop is darkened (0 to 0.9). */
  readonly dim: number;
  /** The slide's own text colour. */
  readonly color?: string;
  readonly align: SlideAlign;
  /** Inline pictures' sizes by URL (`w:400`, `h:200`, `fit`). */
  readonly sizes: ReadonlyMap<string, PictureSpec>;
  /** Background pictures beyond the one backdrop and one split a slide draws. */
  readonly unused: number;
}

/** Whether a node is a `<!-- column -->` marker. */
export function isColumn(node: RootContent): boolean {
  return node.type === 'html' && /^<!--\s*column\s*-->$/i.test(node.value.trim());
}

/** The background pictures of a paragraph that holds only pictures marked `bg` (and spaces), else undefined. */
function bgPictures(node: RootContent): Array<{ image: Image; spec: PictureSpec }> | undefined {
  if (node.type !== 'paragraph') { return undefined; }
  const found: Array<{ image: Image; spec: PictureSpec }> = [];
  for (const child of node.children) {
    if (child.type === 'text' && child.value.trim() === '') { continue; }
    if (child.type === 'break') { continue; }
    if (child.type !== 'image') { return undefined; }
    const spec = readPictureAlt(child.alt ?? '');
    if (!spec.bg) { return undefined; }
    found.push({ image: child, spec });
  }
  return found.length === 0 ? undefined : found;
}

/** Nodes as segments: callouts, tables with the look a comment before them gave, and plain flow between. */
function flatSegments(nodes: readonly RootContent[]): Segment[] {
  const out: Segment[] = [];
  let flow: RootContent[] = [];
  let look: TableLook | undefined;
  const flush = () => { if (flow.length > 0) { out.push({ kind: 'flow', nodes: flow }); flow = []; } };
  for (const node of nodes) {
    if (node.type === 'html') {
      const asked = tableLookOf(node.value);
      if (asked !== undefined) { look = asked; }
      continue;
    }
    if (node.type === 'table' && look !== undefined) {
      flush();
      out.push({ kind: 'table', look, node });
      look = undefined;
      continue;
    }
    const callout = node.type === 'blockquote' ? calloutOf(node) : undefined;
    if (callout !== undefined) {
      flush();
      out.push({ kind: 'callout', ...callout });
      continue;
    }
    flow.push(node);
  }
  flush();
  return out;
}

/** A column's nodes as segments, panels (one level) gathered between their open and close comments. */
export function segmentsOf(nodes: readonly RootContent[]): Segment[] {
  const out: Segment[] = [];
  let plain: RootContent[] = [];
  let box: { tone: string; nodes: RootContent[] } | undefined;
  for (const node of nodes) {
    const tone = node.type === 'html' ? boxOpen(node.value) : undefined;
    if (tone !== undefined && box === undefined) {
      out.push(...flatSegments(plain));
      plain = [];
      box = { tone, nodes: [] };
      continue;
    }
    if (node.type === 'html' && isBoxClose(node.value)) {
      if (box !== undefined) { out.push({ kind: 'box', tone: box.tone, inner: flatSegments(box.nodes) }); box = undefined; }
      continue;
    }
    if (box === undefined) { plain.push(node); } else if (tone === undefined) { box.nodes.push(node); }
  }
  out.push(...flatSegments(plain));
  // a panel left open ends with its column
  if (box !== undefined) { out.push({ kind: 'box', tone: box.tone, inner: flatSegments(box.nodes) }); }
  return out;
}

/** The colours a chart takes from what is behind it. */
function groundOn(background: string, text: string): ChartGround {
  return { background, text, muted: mix(text, background, 0.35), grid: mix(background, text, 0.22) };
}

/**
 * What each chart of a slide stands on, by its fence's offset: the slide, or the panel or callout it is in. A slide
 * with a picture behind it gives none, so a chart there keeps white paper of its own and can be read on any picture.
 */
export function chartGrounds(design: SlideDesign, look: Look, comparison: boolean): Map<number, ChartGround> {
  const grounds = new Map<number, ChartGround>();
  if (design.backdrop !== undefined) { return grounds; }
  const visit = (segments: readonly Segment[], ground: ChartGround): void => {
    for (const segment of segments) {
      if (segment.kind === 'box') { const { fill, text } = boxColors(segment.tone, look); visit(segment.inner, groundOn(fill, text)); continue; }
      const on = segment.kind === 'callout' ? groundOn(calloutColors(segment.callout, look).fill, look.text) : ground;
      for (const node of walkTree({ type: 'root', children: segmentNodes([segment]) })) {
        if (node.type === 'code' && node.lang === 'widget') { grounds.set(node.position?.start.offset ?? -1, on); }
      }
    }
  };
  for (const column of design.columns) { visit(column, groundOn(comparison ? look.code : look.base, look.text)); }
  return grounds;
}

/** Every node of some segments, in order (for counting pictures and the like). */
export function segmentNodes(segments: readonly Segment[]): RootContent[] {
  return segments.flatMap((segment): RootContent[] => {
    switch (segment.kind) {
      case 'flow': case 'callout': return segment.nodes;
      case 'box': return segmentNodes(segment.inner);
      case 'table': return [segment.node];
    }
  });
}

/** The inline pictures of some nodes and their placement words. */
function sizesIn(nodes: RootContent[], sizes: Map<string, PictureSpec>): void {
  for (const node of walkTree({ type: 'root', children: nodes })) {
    if (node.type === 'image') {
      const spec = readPictureAlt(node.alt ?? '');
      if (!spec.bg && (spec.width !== undefined || spec.height !== undefined || spec.grow === true)) { sizes.set(node.url, spec); }
    }
  }
}

/** A paragraph that is only a picture (not a background one): the picture. */
function solePicture(node: RootContent): Image | undefined {
  if (node.type !== 'paragraph' || node.children.length !== 1) { return undefined; }
  const only = node.children[0];
  return only?.type === 'image' && !readPictureAlt(only.alt ?? '').bg ? only : undefined;
}

/** Lay a slide out from its parsed Markdown. */
export function slideDesign(slide: Slide, doc: ParsedDoc): SlideDesign {
  const nodes = doc.tree.children.filter((node) => node.type !== 'yaml');
  const first = nodes[0];
  const title = slide.layout !== 'blank' && first?.type === 'heading' && (first.depth <= 2 || slide.layout === 'big-number') ? first : undefined;
  let rest = title === undefined ? nodes : nodes.slice(1);
  // background pictures, each a paragraph of its own
  let backdrop: PlacedPicture | undefined;
  let split: PlacedPicture | undefined;
  let unused = 0;
  const directive = slide.style.background === undefined ? undefined : readSlideBackground(slide.style.background);
  if (directive !== undefined && 'picture' in directive) { backdrop = { url: directive.picture, alt: '', fit: 'cover', share: 1 }; }
  rest = rest.filter((node) => {
    const pictures = bgPictures(node);
    if (pictures === undefined) { return true; }
    for (const { image, spec } of pictures) {
      const placed = { url: image.url, alt: spec.alt, fit: spec.fit ?? 'cover', share: spec.share ?? 0.5 };
      if (spec.side !== undefined && split === undefined) { split = { ...placed, side: spec.side }; } else if (spec.side === undefined && backdrop === undefined) { backdrop = placed; } else { unused += 1; }
    }
    return false;
  });
  // a title-image slide puts its first picture on the right
  if (slide.layout === 'title-image' && split === undefined) {
    const at = rest.findIndex((node) => solePicture(node) !== undefined);
    const found = rest[at];
    const picture = found === undefined ? undefined : solePicture(found);
    if (picture !== undefined) {
      split = { url: picture.url, alt: readPictureAlt(picture.alt ?? '').alt, fit: 'cover', side: 'right', share: 0.45 };
      rest = rest.filter((_, index) => index !== at);
    }
  }
  const columns: RootContent[][] = [[]];
  const many = COLUMN_LAYOUTS[slide.layout] !== undefined;
  for (const node of rest) {
    if (isColumn(node)) { if (many) { columns.push([]); } continue; }
    columns.at(-1)?.push(node);
  }
  const sizes = new Map<string, PictureSpec>();
  sizesIn(rest, sizes);
  const fill = directive !== undefined && 'fill' in directive ? directive.fill : undefined;
  return {
    ...(title === undefined ? {} : { title }),
    columns: columns.map(segmentsOf),
    ...(backdrop === undefined ? {} : { backdrop }),
    ...(split === undefined ? {} : { split }),
    ...(fill === undefined ? {} : { fill }),
    dim: slide.style.dim ?? 0,
    ...(slide.style.color === undefined ? {} : { color: slide.style.color }),
    align: slide.style.align ?? (slide.layout === 'title' || slide.layout === 'big-number' ? 'center' : 'left'),
    sizes, unused,
  };
}

/** A fill read from a slide's background directive, when it is a colour or gradient. */
export function slideFill(slide: Slide): Fill | undefined {
  return slide.style.background === undefined ? undefined : readFill(slide.style.background);
}

/**
 * A slide's look: its own background and text colour over the deck's. A darkened backdrop picture (dim 0.3 or more)
 * gets white text unless the slide names a colour.
 */
export function designLook(look: Look, design: SlideDesign): Look {
  const color = design.color ?? (design.backdrop !== undefined && design.dim >= 0.3 ? '#ffffff' : undefined);
  return slideLook(look, { fill: design.fill, color });
}
