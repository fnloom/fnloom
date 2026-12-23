/**
 * What every import is read into before it becomes one of our formats: one typed tree for Word, OpenDocument, RTF, EPUB,
 * HTML, PDF and PowerPoint files. A parser's own tree never leaves its adapter (`officeparser.ts`), so a format can
 * change parsers without the writers noticing. The tree is plain data (it crosses from the process it is read in as JSON
 * and bytes): pictures are bytes, lengths are points, and what a file says about its look is in `look`, in our own terms.
 */
import type { DeckFont, Fill, LogoCorner, TableLook } from '../../shared/deck-look.ts';
import type { SheetChart, Workbook } from '../../shared/sheet.ts';
import type { Source } from '../../shared/sources.ts';
import type { ImportReport } from './report.ts';

/** The formats read into a tree (their template and macro kinds are read as these). */
export const IMPORT_FORMATS = ['docx', 'odt', 'rtf', 'epub', 'html', 'pdf', 'pptx', 'odp', 'xlsx', 'ods'] as const;
export type ImportFormat = (typeof IMPORT_FORMATS)[number];

export type Align = 'left' | 'center' | 'right' | 'justify';
/** Which side a picture or box stands on, with the text beside it. */
export type Float = 'left' | 'right';

/** How a run of text looks, where it isn't the block's own look. */
export interface RunLook {
  readonly bold?: true;
  readonly italic?: true;
  readonly underline?: true;
  readonly strike?: true;
  readonly sub?: true;
  readonly sup?: true;
  readonly code?: true;
  /** #rrggbb; only a colour the author gave the run, not its style's. */
  readonly color?: string;
  /** #rrggbb behind the text. */
  readonly highlight?: string;
}

/** A picture where it stands; its bytes are in `ImportTree.pictures`. */
export interface PicturePlace {
  readonly kind: 'picture';
  /** `Picture.id`. */
  readonly picture: string;
  readonly alt?: string;
  readonly caption?: string;
  readonly link?: string;
  /** The size it is shown at, in points. */
  readonly width?: number;
  readonly height?: number;
  readonly float?: Float;
}

/** What a paragraph is made of. */
export type Inline =
  | { readonly kind: 'text'; readonly text: string; readonly look?: RunLook; readonly link?: string }
  | { readonly kind: 'break' }
  | PicturePlace
  /** Where a footnote or endnote is referred to (`Note.id`). */
  | { readonly kind: 'note'; readonly note: string }
  /** Where a comment's text ends (`Comment.id`). */
  | { readonly kind: 'comment'; readonly comment: string }
  | { readonly kind: 'math'; readonly tex: string }
  /** A page number, or a mail-merge field by its name (a template's slot). */
  | { readonly kind: 'field'; readonly field: 'page' | 'pages' }
  | { readonly kind: 'field'; readonly field: 'merge'; readonly name: string; /** How it writes its value, as a slot does (`date {} "D MMM YYYY"`). */ readonly format?: string; readonly look?: RunLook };

export interface Heading {
  readonly kind: 'heading';
  /** 1 to 6. A document's title is its own (`role`), whatever level it has. */
  readonly level: number;
  readonly role?: 'title' | 'subtitle';
  readonly inlines: readonly Inline[];
  readonly align?: Align;
  /** The names links inside the file use for it. */
  readonly anchors?: readonly string[];
  /** Left out of the headings' numbers, in a file that numbers them. */
  readonly unnumbered?: true;
}

export interface TextBlock {
  readonly kind: 'paragraph';
  readonly inlines: readonly Inline[];
  readonly align?: Align;
  /** `source`: an entry of the list of what the text cites. */
  readonly role?: 'quote' | 'caption' | 'source';
  readonly anchors?: readonly string[];
}

export interface ListItem {
  readonly blocks: readonly Block[];
  /** Ticked or not, for a task. */
  readonly checked?: boolean;
}

export interface List {
  readonly kind: 'list';
  readonly ordered: boolean;
  /** An ordered list's first number, when it isn't 1 (it goes on from one before). */
  readonly start?: number;
  readonly items: readonly ListItem[];
}

/** A cell; the places its spans cover have no cell of their own, as in HTML. */
export interface TableCell {
  readonly blocks: readonly Block[];
  readonly colSpan?: number;
  readonly rowSpan?: number;
  /** Its text's alignment, when all its paragraphs share one. */
  readonly align?: Align;
  /** #rrggbb */
  readonly fill?: string;
}

export interface Table {
  readonly kind: 'table';
  /** How many of the first rows are headers. */
  readonly header: number;
  readonly columns: number;
  /** Each column's part of the width (they add up to 1), where the file sets them. */
  readonly widths?: readonly number[];
  readonly rows: ReadonlyArray<readonly TableCell[]>;
  readonly align?: 'left' | 'center' | 'right';
  /** A slide's table: which of our looks its style is nearest to. */
  readonly look?: TableLook;
}

/** A chart as the numbers behind it. */
export interface ChartBlock {
  readonly kind: 'chart';
  readonly type?: string;
  readonly title?: string;
  readonly labels: readonly string[];
  readonly series: ReadonlyArray<{ readonly name?: string; readonly values: readonly string[] }>;
  /** Which of our charts it is, in its own look; absent when none of ours draws it. */
  readonly draw?: Pick<SheetChart, 'type' | 'colors' | 'legend' | 'axis' | 'labels'>;
}

export type Block =
  | Heading
  | TextBlock
  | List
  | Table
  | ChartBlock
  | { readonly kind: 'code'; readonly text: string; readonly language?: string }
  | { readonly kind: 'math'; readonly tex: string }
  | { readonly kind: 'callout'; readonly tone: 'note' | 'tip' | 'important' | 'warning' | 'caution'; readonly title?: string; readonly blocks: readonly Block[] }
  /** A text box or frame, where it stood beside the text. */
  | { readonly kind: 'box'; readonly blocks: readonly Block[]; readonly float?: Float; readonly width?: number }
  | { readonly kind: 'rule' }
  /** A page of a PDF that is only pictures (`Picture.id`), in order from its top: a model that sees may read its words. */
  | { readonly kind: 'scan'; readonly page: number; readonly pictures: readonly string[] }
  | { readonly kind: 'page-break' }
  /** A section with pages of its own starts here, on a new page. */
  | { readonly kind: 'section'; readonly page: PageSetup };

/** Paper sizes we have a name for. */
export const PAPERS = ['a4', 'letter', 'legal', 'a5'] as const;
export type Paper = (typeof PAPERS)[number];

/** A page's size and margins, in points. */
export interface PageSetup {
  readonly width: number;
  readonly height: number;
  readonly orientation: 'portrait' | 'landscape';
  /** The named paper it is, within a couple of points, either way up. */
  readonly paper?: Paper;
  readonly margins?: { readonly top: number; readonly right: number; readonly bottom: number; readonly left: number };
  /** Text columns, when more than one. */
  readonly columns?: number;
}

export interface Note {
  readonly id: string;
  readonly kind: 'footnote' | 'endnote';
  readonly blocks: readonly Block[];
}

export interface Comment {
  readonly id: string;
  readonly author?: string;
  readonly at?: string;
  readonly text: string;
  /** The words it is on, where the file says. */
  readonly on?: string;
  /** Where in the file it is, in words (`under "Sales"`). */
  readonly where?: string;
}

/** A picture's bytes, once however often it is shown. */
export interface Picture {
  /** Its name in this import (`picture-1.png`), unique, safe as a file name. */
  readonly id: string;
  readonly mime: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' | 'image/svg+xml';
  readonly bytes: Uint8Array;
}

/** A line of a header or footer by its place; `{page}`, `{pages}` and `{title}` stand for what they name. */
export interface RunningLine {
  readonly left?: string;
  readonly center?: string;
  readonly right?: string;
}

/** What a file says about its look, in our terms: what `doc_style`, `deck_style` and `deck_brand` can be set from. */
export interface LookHints {
  /** #rrggbb: the headings' own colour, else the theme's first accent. Unset when it is Office's default. */
  readonly accent?: string;
  /** The colour a presentation's titles have where a slide doesn't say. */
  readonly titleColor?: string;
  /** The text's colour and a deck's background. */
  readonly text?: string;
  readonly background?: Fill;
  /** The fonts by the names the file uses, and the nearest of ours. */
  readonly fontName?: string;
  readonly headingFontName?: string;
  readonly font?: DeckFont;
  readonly headingFont?: DeckFont;
  /** The text's size in points. */
  readonly size?: number;
  /** A document's first section's page. */
  readonly page?: PageSetup;
  readonly header?: RunningLine;
  readonly footer?: RunningLine;
  /** The merge fields in them, each `«name»` there, with how it writes its value ('' for as it is). */
  readonly mergeFields?: Readonly<Record<string, string>>;
  /** The first page has a header and footer of its own (often none). */
  readonly differentFirstPage?: true;
  /** The text's own style has both edges straight. */
  readonly justify?: true;
  /** Headings are numbered (1, 1.1). */
  readonly numbered?: true;
  /** The file has a table of contents, left out of the blocks (we make our own). */
  readonly toc?: true;
  /** A deck's slide size in points. */
  readonly slide?: { readonly width: number; readonly height: number };
  /** Slides show their numbers. */
  readonly slideNumbers?: true;
  /** A picture on every page or slide (`Picture.id`). */
  readonly logo?: { readonly picture: string; readonly corner: LogoCorner; /** Its alt text, when that is a slot (`{{logo}}`). */ readonly slot?: string };
}

/** Where something sits on a slide, as parts (0 to 1) of its width and height. */
export interface SlideBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** The part a block has on its slide, where the file says. */
export type SlidePlace = 'title' | 'subtitle' | 'body' | 'footer' | 'number' | 'date';
/** The kinds of slide a file's own layouts name that ours follow. */
export type SlideKind = 'title' | 'section' | 'comparison' | 'quote';

/** A block where it stands on a slide. */
export interface PlacedBlock {
  readonly block: Block;
  readonly box?: SlideBox;
  readonly place?: SlidePlace;
  /** The size of its largest words, in points, and the colour of most of them. */
  readonly size?: number;
  readonly color?: string;
}

export interface Slide {
  /** From 1, hidden slides counted. */
  readonly number: number;
  readonly hidden?: true;
  /** The slide's own background, where it isn't the deck's. */
  readonly background?: string;
  /** The picture behind it (`Picture.id`). */
  readonly backdrop?: string;
  readonly kind?: SlideKind;
  /** The title is its first heading. */
  readonly blocks: readonly PlacedBlock[];
  readonly notes: readonly Block[];
}

/** A file's content: a document's blocks in reading order, or a deck's slides. */
export type ImportContent = { readonly kind: 'document'; readonly blocks: readonly Block[] } | { readonly kind: 'deck'; readonly slides: readonly Slide[] }
  /** A spreadsheet, read as our workbook at once: there is nothing between the two. */
  | { readonly kind: 'sheet'; readonly book: Workbook };

/** A file read for import. */
export interface ImportTree {
  readonly format: ImportFormat;
  readonly title?: string;
  readonly author?: string;
  /** A BCP 47 tag (`en-GB`). */
  readonly language?: string;
  readonly content: ImportContent;
  readonly notes: readonly Note[];
  readonly comments: readonly Comment[];
  readonly pictures: readonly Picture[];
  /** How many pages the file has, for a format that has pages. */
  readonly pages?: number;
  /** Its structure was worked out from where words stand, not said by the file (a PDF without tags). */
  readonly guessed?: true;
  /** What the text cites, as the file keeps it. */
  readonly sources?: readonly Source[];
  readonly look: LookHints;
  /** What reading the file kept, approximated and dropped; a writer adds what its format can't say. */
  readonly report: ImportReport;
}

/** The plain text of inlines (a merge field as `«name»`). */
export function inlineText(inlines: readonly Inline[]): string {
  return inlines.map((one) => {
    switch (one.kind) {
      case 'text': return one.text;
      case 'break': return '\n';
      case 'math': return one.tex;
      case 'field': return one.field === 'merge' ? `«${one.name}»` : `{${one.field}}`;
      case 'picture': case 'note': case 'comment': return '';
    }
  }).join('');
}

/** The plain text of blocks, a line each. */
export function blockText(blocks: readonly Block[]): string {
  return blocks.map((block): string => {
    switch (block.kind) {
      case 'heading': case 'paragraph': return inlineText(block.inlines);
      case 'list': return block.items.map((item) => blockText(item.blocks)).join('\n');
      case 'table': return block.rows.map((row) => row.map((cell) => blockText(cell.blocks)).join('\t')).join('\n');
      case 'callout': case 'box': return blockText(block.blocks);
      case 'code': return block.text;
      case 'math': return block.tex;
      case 'chart': return block.title ?? '';
      case 'rule': case 'page-break': case 'section': case 'scan': return '';
    }
  }).filter((line) => line !== '').join('\n');
}
