/**
 * An import tree as a deck of ours (Markdown slides): the file's colours, fonts, logo and small print in the front
 * matter, and each slide in the layout of ours nearest to how it stands: its title found (or worked out from its size
 * and place), things side by side as columns, a large picture behind or beside the text, charts over a sheet of their
 * numbers. Everything a file says in words is escaped, so nothing in it is read as a directive, and what a slide of
 * ours can't show is in the report.
 */
import type { BlockContent, DefinitionContent, PhrasingContent, RootContent } from 'mdast';
import { stringify } from 'yaml';
import { contrast, contrastOn, fillText, luminance, MIN_CONTRAST, mix, readFill, readPictureAlt, resolveLook, type Fill } from '../../shared/deck-look.ts';
import { slideText } from '../deck/ops.ts';
import { MARK } from '../marks.ts';
import { slugOf, type DeckLayout, type SlideStyle } from '../deck/parse.ts';
import { SLIDE_SIZES } from '../deck/typst.ts';
import { cleanText, mathLine, phrasing, type InlineContext } from './inlines.ts';
import { markdownOf } from './markdown.ts';
import { pickedAccent } from './ooxml.ts';
import { ReportBuilder, reportComments } from './report.ts';
import { chartNodes, tableNodes } from './tables.ts';
import { blockText, inlineText, type Block, type ChartBlock, type Heading, type Inline, type List, type PicturePlace, type PlacedBlock, type Slide, type SlideBox, type TextBlock } from './tree.ts';
import type { DeckWriter, TreeOf, WriteOptions, WrittenImport } from './writer.ts';

export const deckWriter: DeckWriter = {
  makes: 'deck',
  write: (tree, options) => new Writer(tree, options).write(),
};

/** The blocks of one shape, where it stands. */
interface Shape {
  readonly box: SlideBox | undefined;
  readonly blocks: readonly Block[];
  readonly size: number;
  readonly color: string | undefined;
  readonly place: PlacedBlock['place'];
}

/** A slide taken apart: its title, the picture that has a side or the whole of it, and the rest. */
interface Parts {
  title?: { readonly inlines: readonly Inline[]; readonly shape: Shape };
  backdrop?: { readonly picture: string; readonly alt: string };
  side?: { readonly picture: PicturePlace; readonly at: 'left' | 'right'; readonly share: number; readonly fit: 'cover' | 'contain' };
  readonly content: Shape[];
}

/** What the deck's front matter puts on every slide, which some files put on each slide themselves. */
interface Brand {
  readonly words: ReadonlySet<string>;
  readonly logo: string | undefined;
}

/** The deck's own paint and text, which a slide's differ from. */
interface Ground {
  readonly fill: Fill;
  readonly text: string;
}

/** A title is no longer than this, and this much larger than the text under it. */
const TITLE_LENGTH = 160;
const TITLE_LARGER = 1.2;
/** Words below this part of a slide may be its small print. */
const SMALL_PRINT = 0.85;
/** The part of a slide a picture beside the text takes at least. */
const LARGE_PICTURE = 0.18;
/** A logo is no larger than this part of a slide. */
const LOGO_AREA = 0.08;
/** The longest line that heads a column. */
const COLUMN_HEAD = 60;

const bottomOf = (box: SlideBox) => box.y + box.height;
const rightOf = (box: SlideBox) => box.x + box.width;
const sameBox = (a: SlideBox | undefined, b: SlideBox | undefined) => a !== undefined && b !== undefined && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
const isText = (block: Block): block is Heading | TextBlock => block.kind === 'heading' || block.kind === 'paragraph';
const textOf = (blocks: readonly Block[]) => blockText(blocks).replace(/\s+/g, ' ').trim();
const isBlank = (one: Inline) => one.kind === 'text' && one.text.trim() === '';

/** A paragraph's picture, when it holds nothing else. */
function onlyPicture(blocks: readonly Block[]): PicturePlace | undefined {
  const [block] = blocks;
  if (blocks.length !== 1 || block?.kind !== 'paragraph') { return undefined; }
  const rest = block.inlines.filter((one) => one.kind !== 'comment' && !isBlank(one));
  return rest.length === 1 && rest[0]?.kind === 'picture' ? rest[0] : undefined;
}

/** A slide's blocks gathered by the shapes they stand in. */
function shapesOf(slide: Slide): Shape[] {
  const shapes: Array<Shape & { readonly blocks: Block[] }> = [];
  for (const { block, box, size, color, place } of slide.blocks) {
    const last = shapes.at(-1);
    if (last !== undefined && sameBox(last.box, box) && last.place === place) { last.blocks.push(block); } else { shapes.push({ box, blocks: [block], size: size ?? 0, color, place }); }
  }
  return shapes;
}

/** Lines of a title as one, without the size, weight and colour that are the deck's to give. */
function titleLine(blocks: readonly Block[]): Inline[] {
  const plain = (one: Inline): Inline => {
    if (one.kind === 'break') { return { kind: 'text', text: ' ' }; }
    if (one.kind !== 'text') { return one; }
    const look = { ...(one.look?.italic === true ? { italic: true as const } : {}), ...(one.look?.code === true ? { code: true as const } : {}) };
    return { kind: 'text', text: one.text, ...(one.link === undefined ? {} : { link: one.link }), ...(Object.keys(look).length === 0 ? {} : { look }) };
  };
  return blocks.filter(isText).flatMap((block, index): Inline[] => [...(index === 0 ? [] : [{ kind: 'text' as const, text: ' ' }]), ...block.inlines.map(plain)]);
}

/** Inlines without the slant all of them have. */
function upright(inlines: readonly Inline[]): Inline[] {
  return inlines.map((one) => { if (one.kind !== 'text' || one.look === undefined) { return one; } const { italic: _italic, ...look } = one.look; return { ...one, look }; });
}

/** The shape that reads as a title when none is marked as one: short words, larger than the rest, nothing over them. */
function largestOf(shapes: readonly Shape[]): Shape | undefined {
  const words = shapes.filter((shape) => shape.box !== undefined && shape.blocks.every(isText) && textOf(shape.blocks) !== '');
  const [first] = [...words].sort((a, b) => b.size - a.size);
  const box = first?.box;
  if (first === undefined || box === undefined || first.size < 20 || first.blocks.length > 2 || textOf(first.blocks).length > TITLE_LENGTH) { return undefined; }
  const others = words.filter((shape) => shape !== first);
  const above = others.some((shape) => shape.box !== undefined && bottomOf(shape.box) <= box.y && shape.size > 14);
  return !above && others.every((shape) => first.size >= shape.size * TITLE_LARGER) ? first : undefined;
}

/** How much two stretches share, as a part of the shorter. */
function overlap(from: number, to: number, start: number, end: number): number {
  return (Math.min(to, end) - Math.max(from, start)) / Math.max(1e-6, Math.min(to - from, end - start));
}

/** Shapes from top to bottom; those on one line from left to right. */
function readingOrder(shapes: readonly Shape[]): Shape[] {
  const rows: Shape[][] = [];
  const beside = (a: SlideBox | undefined, b: SlideBox | undefined) => a !== undefined && b !== undefined && overlap(a.y, bottomOf(a), b.y, bottomOf(b)) > 0.6 && overlap(a.x, rightOf(a), b.x, rightOf(b)) < 0.2;
  for (const shape of [...shapes].sort((a, b) => (a.box?.y ?? 0) - (b.box?.y ?? 0))) {
    const row = rows.find((one) => one.some((other) => beside(shape.box, other.box)));
    if (row === undefined) { rows.push([shape]); } else { row.push(shape); }
  }
  return rows.flatMap((row) => row.sort((a, b) => (a.box?.x ?? 0) - (b.box?.x ?? 0)));
}

/** Shapes that stand side by side, by column from left to right; undefined when they don't. */
function columnsOf(shapes: readonly Shape[]): Shape[][] | undefined {
  const placed = shapes.flatMap((shape) => shape.box === undefined ? [] : [{ shape, box: shape.box }]);
  if (placed.length < 2 || placed.length !== shapes.length) { return undefined; }
  const wide = placed.filter(({ box }) => box.width > 0.6);
  const columns: Array<{ left: number; right: number; readonly items: typeof placed }> = [];
  for (const one of placed.filter(({ box }) => box.width <= 0.6).sort((a, b) => a.box.x - b.box.x)) {
    const found = columns.find((column) => overlap(one.box.x, rightOf(one.box), column.left, column.right) > 0.35);
    if (found === undefined) { columns.push({ left: one.box.x, right: rightOf(one.box), items: [one] }); continue; }
    found.items.push(one);
    found.right = Math.max(found.right, rightOf(one.box));
  }
  if (columns.length < 2) { return undefined; }
  const tops = columns.map(({ items }) => Math.min(...items.map(({ box }) => box.y)));
  const ends = columns.map(({ items }) => Math.max(...items.map(({ box }) => bottomOf(box))));
  const top = Math.max(...tops);
  if (top >= Math.min(...ends) || wide.some(({ box }) => overlap(box.y, bottomOf(box), Math.min(...tops), Math.max(...ends)) > 0.3)) { return undefined; }
  const made = columns.map(({ items }) => items.sort((a, b) => a.box.y - b.box.y).map(({ shape }) => shape));
  // what stands across the slide goes with the first column when it is above them, else with the last
  const across = wide.sort((a, b) => a.box.y - b.box.y);
  made[0]?.unshift(...across.filter(({ box }) => box.y < top).map(({ shape }) => shape));
  made.at(-1)?.push(...across.filter(({ box }) => box.y >= top).map(({ shape }) => shape));
  return made;
}

class Writer {
  readonly #tree: TreeOf<'deck'>;
  readonly #options: WriteOptions;
  readonly #report: ReportBuilder;
  readonly #context: InlineContext;
  readonly #ids = new Set<string>();
  /** The title of the slide being written: a chart without one of its own takes it. */
  #title = '';

  constructor(tree: TreeOf<'deck'>, options: WriteOptions) {
    this.#tree = tree;
    this.#options = options;
    this.#report = new ReportBuilder(tree.report);
    this.#context = { report: this.#report, comments: options.comments, accent: undefined, textWidth: 1, pictureUri: options.pictureUri, target: () => undefined, refer: () => undefined, gather: (inlines) => inlines, note: () => undefined, slide: true };
  }

  write(): WrittenImport {
    const { slides } = this.#tree.content;
    const { footer, logo } = this.#tree.look;
    const said = [footer?.left, footer?.center, footer?.right].filter((one) => one !== undefined);
    const repeated = smallPrint(slides);
    const brand = { words: new Set([...said, ...(repeated === undefined ? [] : [repeated])]), logo: logo?.picture };
    const taken = slides.map((slide) => ({ slide, parts: takeApart(slide, brand) }));
    const [first] = taken;
    const title = cleanText(first?.parts.title === undefined ? this.#tree.title ?? '' : inlineText(first.parts.title.inlines)).trim().slice(0, 200);
    const front = this.#front(title, taken.map(({ parts }) => parts), repeated);
    const written = taken.map(({ slide, parts }) => this.#slide(slide, parts, front.ground));
    const hidden = slides.filter((slide) => slide.hidden === true).map((slide) => `slide ${String(slide.number)}`);
    this.#report.add('approximated', 'hidden-slide', { count: hidden.length, how: 'shown like the others', where: hidden });
    reportComments(this.#report, this.#tree.comments, this.#options.comments);
    return { source: `${front.yaml}${written.join('\n---\n\n')}`, ...(title === '' ? {} : { title }), report: this.#report.done() };
  }

  /** The front matter: the file's look where it can be read, and what is on every slide. */
  #front(title: string, slides: readonly Parts[], repeated: string | undefined): { yaml: string; ground: Ground } {
    const { look } = this.#tree;
    const ratio = look.slide === undefined ? 16 / 9 : look.slide.width / look.slide.height;
    const size = ratio < 1.5 ? '4:3' : '16:9';
    if (Math.min(Math.abs(ratio - 4 / 3), Math.abs(ratio - 16 / 9)) > 0.05) { this.#report.add('approximated', 'page-size', { how: `slides are ${size}, the nearest we have` }); }
    const fill: Fill = look.background ?? { kind: 'solid', color: '#ffffff' };
    const theme = luminance(fill.kind === 'solid' ? fill.color : fill.from) < 0.25 ? 'dark' as const : 'light' as const;
    const titled = titleColour(slides) ?? look.titleColor;
    const picked = look.accent ?? pickedAccent(titled);
    const accent = picked === undefined ? undefined : readable(picked, fill);
    if (accent !== picked) { this.#report.add('approximated', 'style', { how: `the accent colour is made ${theme === 'dark' ? 'lighter' : 'darker'}, to be read on the background` }); }
    const plain = resolveLook({ theme, background: fillText(fill) });
    const text = look.text !== undefined && contrastOn(look.text, fill) >= MIN_CONTRAST && contrast(look.text, plain.text) >= 1.3 ? look.text : undefined;
    // titles are in the accent unless the file's are another colour that reads here
    const titleColor = titled !== undefined && titled !== accent && contrastOn(titled, fill) >= MIN_CONTRAST ? titled : undefined;
    const said = [look.footer?.left, look.footer?.center, look.footer?.right].filter((one) => one !== undefined).join(' · ');
    const footer = cleanText(said === '' ? repeated ?? '' : said).replace(/\{\w+\}/g, '').trim().slice(0, 200);
    const logo = look.logo === undefined ? undefined : this.#options.pictureUri(look.logo.picture);
    if (look.logo !== undefined) { this.#report.add(logo === undefined ? 'dropped' : 'kept', 'logo', logo === undefined ? { how: 'could not be kept' } : {}); }
    const sizes = slides.flatMap(({ content }) => content.filter((shape) => shape.size > 0).map((shape) => shape.size * (SLIDE_SIZES[size].height / (look.slide?.height ?? SLIDE_SIZES[size].height)))).sort((a, b) => a - b);
    const font = look.font ?? 'sans';
    const fields = {
      ...(title === '' ? {} : { title }), theme, size, ...(accent === undefined ? {} : { accent }), ...(fillText(fill).toLowerCase() === '#ffffff' ? {} : { background: fillText(fill) }), ...(text === undefined ? {} : { text }), ...(titleColor === undefined ? {} : { titleColor }),
      ...(font === 'sans' ? {} : { font }), ...(look.headingFont === undefined || look.headingFont === font ? {} : { headingFont: look.headingFont }), ...((sizes[Math.floor(sizes.length / 2)] ?? 20) < 17 ? { scale: 'small' } : {}),
      ...(footer === '' ? {} : { footer }), numbers: look.slideNumbers === true, ...(logo === undefined ? {} : { logo, logoAt: look.logo?.corner ?? 'top-right' }),
    };
    return { yaml: `---\n${stringify(fields, { lineWidth: 0 })}---\n\n`, ground: { fill, text: text ?? plain.text } };
  }

  /** One slide as its text. */
  #slide(slide: Slide, parts: Parts, ground: Ground): string {
    const words = parts.title === undefined ? '' : cleanText(inlineText(parts.title.inlines)).trim();
    this.#title = words;
    const heading: RootContent[] = parts.title === undefined || words === '' ? [] : [{ type: 'heading', depth: 1, children: phrasing(parts.title.inlines, this.#context, 'heading') }];
    const { layout, body } = this.#body(slide, parts, words);
    const comments = this.#options.comments === 'notes' ? this.#comments(slide.number) : [];
    const nodes = [...(layout === 'quote' ? [] : heading), ...this.#placed(parts), ...body, ...comments];
    return slideText(this.#id(words, slide.number), layout, markdownOf(nodes).trim(), notesText(slide.notes), styleOf(slide, parts, ground));
  }

  /** A slide's id: from its title, once in the deck. */
  #id(title: string, number: number): string {
    // a slot in the title names nothing yet
    const slug = slugOf(title.replace(MARK, ''));
    const base = slug === '' ? `s${String(number)}` : slug;
    let id = base;
    for (let count = 2; this.#ids.has(id); count += 1) { id = `${base}-${String(count)}`; }
    this.#ids.add(id);
    return id;
  }

  /** The uri a picture is kept at; one that isn't is reported. */
  #uri(picture: string): string | undefined {
    const uri = this.#options.pictureUri(picture);
    if (uri === undefined) { this.#report.add('dropped', 'picture', { how: 'could not be kept' }); }
    return uri;
  }

  /** The pictures that have a place of their own: behind the slide, or one side of it. */
  #placed({ backdrop, side }: Parts): RootContent[] {
    const made = (picture: string, alt: string, place: string): RootContent[] => { const uri = this.#uri(picture); return uri === undefined ? [] : [pictureNode(uri, `${place} ${altWords(alt)}`)]; };
    return [
      ...(backdrop === undefined ? [] : made(backdrop.picture, backdrop.alt, 'bg')),
      ...(side === undefined ? [] : made(side.picture.picture, side.picture.alt ?? '', `bg ${side.at}:${String(Math.round(side.share * 100))}%${side.fit === 'contain' ? ' contain' : ''}`)),
    ];
  }

  /** Which of our layouts a slide has, and its content in it. */
  #body(slide: Slide, { title, content, side, backdrop }: Parts, words: string): { layout: DeckLayout; body: RootContent[] } {
    const flat = () => readingOrder(content).flatMap((shape) => this.#shape(shape));
    const lines = readingOrder(content).flatMap((shape) => shape.blocks);
    const plain = lines.every(isText) && textOf(lines).length <= 240;
    if (plain && slide.kind === 'quote' && title !== undefined) { return { layout: 'quote', body: [this.#quote([title.inlines]), ...flat()] }; }
    const slanted = lines.length > 0 && lines.every((block) => isText(block) && block.inlines.every((one) => isBlank(one) || (one.kind === 'text' && one.look?.italic === true)));
    if (plain && slanted && title === undefined) { return { layout: 'quote', body: [this.#quote(lines.filter(isText).map((block) => upright(block.inlines)))] }; }
    if (plain && title !== undefined) {
      const { box } = title.shape;
      const middle = box === undefined ? 0 : box.y + box.height / 2;
      const central = middle > 0.26 && middle < 0.72 && !content.some((shape) => shape.box !== undefined && box !== undefined && bottomOf(shape.box) < box.y);
      if (central && words.length <= 12 && /^[^\p{L}\d]{0,3}\d[\d.,\s]*\s*(?:%|\p{L}{1,3})?$/u.test(words)) { return { layout: 'big-number', body: flat() }; }
      if (slide.kind === 'section') { return { layout: 'section', body: flat() }; }
      if (slide.kind === 'title' || central) {
        const opens = slide.kind === 'title' || title.shape.blocks.find(isText)?.align === 'center' || slide.number === 1 || slide.number === this.#tree.content.slides.length || backdrop !== undefined;
        return { layout: opens ? 'title' : 'section', body: flat() };
      }
    }
    // a picture on a side leaves the rest one column
    const columns = side === undefined ? columnsOf(content) : undefined;
    if (columns !== undefined && columns.length <= 3) {
      const layout = slide.kind === 'comparison' && columns.length === 2 ? 'comparison' : columns.length === 2 ? 'two-column' : 'three-column';
      return { layout, body: columns.flatMap((column, index): RootContent[] => [...(index === 0 ? [] : [{ type: 'html' as const, value: '<!-- column -->' }]), ...this.#column(column, layout === 'comparison' ? 2 : 3)]) };
    }
    if (columns?.every((column) => column.every((shape) => shape.blocks.every(isText))) === true) {
      // more side by side than we have columns for
      this.#report.add('approximated', 'text-box', { count: columns.length, how: 'side by side: put in a list', where: `slide ${String(slide.number)}` });
      return { layout: 'content', body: [{ type: 'list', ordered: false, spread: false, children: columns.map((column) => ({ type: 'listItem', spread: false, children: [{ type: 'paragraph', children: this.#oneLine(column.flatMap((shape) => shape.blocks).filter(isText)) }] })) }] };
    }
    return { layout: content.length === 1 && content.some((shape) => onlyPicture(shape.blocks) !== undefined) ? 'image' : 'content', body: flat() };
  }

  #quote(lines: ReadonlyArray<readonly Inline[]>): RootContent {
    return { type: 'blockquote', children: lines.map((line) => ({ type: 'paragraph', children: phrasing(line, this.#context) })) };
  }

  /** Paragraphs on one line, the first in bold when more follow. */
  #oneLine(blocks: ReadonlyArray<Heading | TextBlock>): PhrasingContent[] {
    return blocks.flatMap((block, index): PhrasingContent[] => {
      const words = phrasing(block.inlines, this.#context, 'heading');
      if (index > 0) { return [{ type: 'text', value: index === 1 ? ': ' : ' ' }, ...words]; }
      return blocks.length > 1 ? [{ type: 'strong', children: words.flatMap((one) => one.type === 'strong' ? one.children : [one]) }] : words;
    });
  }

  /** A column's shapes, one under another; a short line over others heads it. */
  #column(shapes: readonly Shape[], depth: 2 | 3): RootContent[] {
    const [first, ...others] = shapes;
    const [head, ...under] = first?.blocks ?? [];
    if (first === undefined || head === undefined || !isText(head) || under.length + others.length === 0) { return shapes.flatMap((shape) => this.#shape(shape)); }
    const words = textOf([head]);
    const heads = words !== '' && words.length <= COLUMN_HEAD && !/[.;,]$/.test(words) && (under.length === 0 || head.kind === 'heading' || head.inlines.every((one) => isBlank(one) || (one.kind === 'text' && one.look?.bold === true)));
    if (!heads) { return shapes.flatMap((shape) => this.#shape(shape)); }
    return [{ type: 'heading', depth, children: phrasing(titleLine([head]), this.#context, 'heading') }, ...under.flatMap((block) => this.#block(block)), ...others.flatMap((shape) => this.#shape(shape))];
  }

  /** What a shape holds. */
  #shape(shape: Shape): RootContent[] {
    const picture = onlyPicture(shape.blocks);
    return picture === undefined ? shape.blocks.flatMap((block) => this.#block(block)) : this.#picture(picture, shape.box);
  }

  /** A picture in the text, as wide as it was. */
  #picture(picture: PicturePlace, box: SlideBox | undefined): RootContent[] {
    const uri = this.#uri(picture.picture);
    if (uri === undefined) { return []; }
    if (picture.link !== undefined) { this.#report.add('dropped', 'link', { how: 'on a picture, which stays' }); }
    const slide = this.#tree.look.slide ?? SLIDE_SIZES['16:9'];
    const points = box === undefined ? picture.width : box.width * slide.width;
    // ours are 540 points high, whatever the file's are
    const width = points === undefined ? 0 : Math.round((points * (SLIDE_SIZES['16:9'].height / slide.height)) / 0.75);
    return [pictureNode(uri, `${width < 8 ? '' : `w:${String(width)} `}${altWords(picture.alt ?? '')}`)];
  }

  #block(block: Block): RootContent[] {
    switch (block.kind) {
      case 'heading': return [{ type: 'heading', depth: 2, children: phrasing(titleLine([block]), this.#context, 'heading') }];
      case 'paragraph': {
        const line = phrasing(block.inlines.filter((one) => one.kind !== 'picture'), this.#context);
        const pictures = block.inlines.flatMap((one) => one.kind === 'picture' ? this.#picture(one, undefined) : []);
        if (line.length === 0) { return pictures; }
        return [block.role === 'quote' ? { type: 'blockquote', children: [{ type: 'paragraph', children: line }] } : { type: 'paragraph', children: line }, ...pictures];
      }
      case 'list': return this.#list(block);
      case 'table': return [...(block.look === undefined ? [] : [{ type: 'html' as const, value: `<!-- table: ${block.look} -->` }]), ...tableNodes(block, this.#context, undefined)];
      case 'chart': return this.#chart(block);
      case 'code': return [{ type: 'code', value: block.text }];
      case 'math': return [{ type: 'math', value: mathLine(block.tex, 'text') }];
      case 'callout': case 'box': return block.blocks.flatMap((one) => this.#block(one));
      case 'rule': case 'page-break': case 'section': case 'scan': return [];
    }
  }

  #list(list: List): RootContent[] {
    const items = list.items.map((item) => ({ checked: item.checked, nodes: item.blocks.flatMap((block) => this.#block(block)).filter(isFlow) })).filter((item) => item.nodes.length > 0);
    return items.length === 0 ? [] : [{
      type: 'list', ordered: list.ordered, spread: false, ...(list.ordered ? { start: list.start ?? 1 } : {}),
      children: items.map((item) => ({ type: 'listItem', spread: false, ...(item.checked === undefined ? {} : { checked: item.checked }), children: item.nodes })),
    }];
  }

  /** A chart over the sheet its numbers are in, else the table of them. */
  #chart(chart: ChartBlock): RootContent[] {
    const at = chart.draw === undefined ? undefined : this.#options.chartRange?.(chart, chartTitle(chart, this.#title));
    if (at === undefined || chart.draw === undefined) {
      this.#report.add('approximated', 'chart', { how: 'kept as a table of its numbers' });
      return chartNodes(chart, this.#context, undefined);
    }
    const { type, ...style } = chart.draw;
    this.#report.add('kept', 'chart', { how: 'drawn from a sheet artifact with the numbers' });
    return [{ type: 'code', lang: 'widget', value: JSON.stringify({ ...at, chart: type, title: chartTitle(chart, this.#title), ...style, asOf: false }) }];
  }

  /** A slide's comments, as notes on it. */
  #comments(number: number): RootContent[] {
    return this.#tree.comments.filter((comment) => comment.where === `slide ${String(number)}`).map((comment): RootContent => ({
      type: 'blockquote', children: [{ type: 'paragraph', children: [{ type: 'html', value: '[!note]' }, { type: 'text', value: ` ${cleanText(comment.author ?? 'Comment')}` }] }, { type: 'paragraph', children: [{ type: 'text', value: cleanText(comment.text).trim() }] }],
    }));
  }
}

/** What a chart is called: its own title, else its slide's. */
function chartTitle(chart: ChartBlock, slide: string): string {
  const own = cleanText(chart.title ?? '').trim();
  return (own === '' ? slide === '' ? 'Chart' : slide : own).slice(0, 120);
}

/** Words along the bottom that most slides repeat: the deck's footer, though each slide has its own copy. */
function smallPrint(slides: readonly Slide[]): string | undefined {
  const counts = new Map<string, number>();
  for (const slide of slides) {
    const low = shapesOf(slide).filter((shape) => (shape.box?.y ?? 0) > SMALL_PRINT && shape.blocks.every(isText)).map((shape) => textOf(shape.blocks));
    for (const words of new Set(low)) { if (words !== '') { counts.set(words, (counts.get(words) ?? 0) + 1); } }
  }
  const [most] = [...counts].sort((a, b) => b[1] - a[1]);
  return most !== undefined && most[1] >= 2 && most[1] >= slides.length * 0.4 ? most[0] : undefined;
}

/** Take a slide apart. */
function takeApart(slide: Slide, brand: Brand): Parts {
  const isBrand = ({ box, blocks }: Shape) => {
    if (box === undefined) { return false; }
    const picture = onlyPicture(blocks)?.picture;
    return picture === undefined ? box.y > SMALL_PRINT && brand.words.has(textOf(blocks)) : picture === brand.logo && (box.y < 1 - SMALL_PRINT || bottomOf(box) > SMALL_PRINT) && box.width * box.height < LOGO_AREA;
  };
  const shapes = shapesOf(slide).filter((shape) => !isBrand(shape));
  const titled = shapes.find((shape) => shape.place === 'title' && textOf(shape.blocks) !== '') ?? shapes.find((shape) => shape.blocks[0]?.kind === 'heading') ?? largestOf(shapes);
  const parts: Parts = {
    ...(titled === undefined ? {} : { title: { inlines: titleLine(titled.blocks), shape: titled } }),
    ...(slide.backdrop === undefined ? {} : { backdrop: { picture: slide.backdrop, alt: '' } }), content: [],
  };
  const words = shapes.filter((shape) => onlyPicture(shape.blocks) === undefined);
  for (const shape of shapes) {
    if (shape === titled) { continue; }
    const picture = onlyPicture(shape.blocks);
    const { box } = shape;
    if (picture === undefined || box === undefined) { parts.content.push(shape); continue; }
    // the part of it that is on the slide
    const [left, right] = [Math.max(0, box.x), Math.min(1, rightOf(box))];
    const shown = (right - left) * (Math.min(1, bottomOf(box)) - Math.max(0, box.y));
    if (shown >= 0.8 && parts.backdrop === undefined) { parts.backdrop = { picture: picture.picture, alt: picture.alt ?? '' }; continue; }
    const onRight = (left + right) / 2 > 0.5;
    const clear = words.every((other) => other.box === undefined || (onRight ? rightOf(other.box) <= left + 0.03 : other.box.x >= right - 0.03));
    if (parts.side === undefined && words.length > 0 && shown >= LARGE_PICTURE && right - left <= 0.7 && clear) {
      const whole = box.y <= 0.03 && bottomOf(box) >= 0.97;
      parts.side = { picture, at: onRight ? 'right' : 'left', share: Math.min(0.7, Math.max(0.2, onRight ? 1 - left : right)), fit: whole ? 'cover' : 'contain' };
      continue;
    }
    parts.content.push(shape);
  }
  return parts;
}

/** The colour most of a deck's titles have, when the slides say. */
function titleColour(slides: readonly Parts[]): string | undefined {
  const counts = new Map<string, number>();
  for (const { title } of slides) { const own = title?.shape.color; if (own !== undefined) { counts.set(own, (counts.get(own) ?? 0) + 1); } }
  const [most] = [...counts].sort((a, b) => b[1] - a[1]);
  return most !== undefined && most[1] * 2 >= slides.length ? most[0] : undefined;
}

/** What a slide has of its own over the deck: its background, and the colour of its words on it. */
function styleOf(slide: Slide, parts: Parts, ground: Ground): SlideStyle {
  const fill = readFill(slide.background);
  const colour = parts.title?.shape.color ?? parts.content.find((shape) => shape.color !== undefined)?.color;
  const own = fill !== undefined || parts.backdrop !== undefined;
  const reads = colour !== undefined && (parts.backdrop !== undefined || contrastOn(colour, fill ?? ground.fill) >= MIN_CONTRAST);
  return { ...(fill === undefined ? {} : { background: fillText(fill) }), ...(own && reads && contrast(colour, ground.text) >= 1.5 ? { color: colour } : {}) };
}

/** A colour that can be read on a background: moved toward white or black no more than it must be. */
function readable(colour: string, background: Fill): string {
  if (contrastOn(colour, background) >= MIN_CONTRAST) { return colour; }
  const toward = contrastOn('#ffffff', background) > contrastOn('#000000', background) ? '#ffffff' : '#000000';
  for (let part = 0.1; part < 1; part += 0.1) { const moved = mix(colour, toward, part); if (contrastOn(moved, background) >= MIN_CONTRAST) { return moved; } }
  return toward;
}

/** A picture on a line of its own, its place in its alt text. */
function pictureNode(url: string, alt: string): RootContent {
  return { type: 'paragraph', children: [{ type: 'image', url, alt: alt.trim() }] };
}

/** Alt text without the words our slides read as where a picture goes: those stand in quotes. */
function altWords(alt: string): string {
  const words = cleanText(alt).replace(/\s*(?:preencoded\.png|Description automatically generated.*|AI-generated content may be incorrect\.?)$/i, '').trim().slice(0, 300);
  return words.split(' ').map((word) => readPictureAlt(`bg ${word}`).alt === word ? word : `“${word}”`).join(' ').trim();
}

/** Speaker notes as plain lines that can't end the comment they are in or their slide, or start a listing. */
function notesText(notes: readonly Block[]): string {
  return blockText(notes).split('\n').map((line) => cleanText(line).trim()).map((line) => /^-{3,}$/.test(line) ? '—' : line.replace(/^(?:`{3,}|~{3,})/, '\'\'\'')).join('\n').trim();
}

/** Whether a node may stand in a list item. */
function isFlow(node: RootContent): node is BlockContent | DefinitionContent {
  return node.type === 'paragraph' || node.type === 'heading' || node.type === 'list' || node.type === 'blockquote' || node.type === 'code' || node.type === 'math' || node.type === 'table';
}
