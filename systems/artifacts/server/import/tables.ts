/**
 * A tree's tables and charts as our documents write them: a plain Markdown table when that says all of it, else one in
 * `:::table` for merged cells (`<`, `^`), column widths, a caption, or other than one header row. A cell is one line,
 * so its paragraphs and lists stand on it with a dot between them.
 */
import type { AlignType, PhrasingContent, RootContent, TableRow } from 'mdast';
import { cleanText, mathLine, phrasing, type InlineContext } from './inlines.ts';
import { raw } from './markdown.ts';
import { blockText, inlineText, type Block, type ChartBlock, type Inline, type Table, type TableCell } from './tree.ts';

/** A caption, and whether the file numbers it (we then do too). */
export interface Caption {
  readonly text: string;
  readonly numbered: boolean;
  /** The id the text refers to it by. */
  readonly id?: string | undefined;
}

/** How much wider than its narrowest column a table's widest must be for its widths to be worth saying. */
const WIDTHS_FROM = 1.35;
/** The most header rows a table may have. */
const MAX_HEADER = 5;

const text = (value: string): PhrasingContent => ({ type: 'text', value });

/** Lines as one, a dot between them. */
function joined(lines: ReadonlyArray<readonly PhrasingContent[]>): PhrasingContent[] {
  return lines.filter((line) => line.length > 0).flatMap((line, index) => (index === 0 ? [...line] : [text(' · '), ...line]));
}

/** Blocks as the lines a cell holds. */
function linesOf(blocks: readonly Block[], context: InlineContext): PhrasingContent[][] {
  return blocks.flatMap((block): PhrasingContent[][] => {
    switch (block.kind) {
      case 'heading': case 'paragraph': return [phrasing(block.inlines, context, 'cell')];
      case 'list': return block.items.map((item) => joined(linesOf(item.blocks, context)));
      case 'callout': case 'box': return linesOf(block.blocks, context);
      case 'code': return block.text.split('\n').filter((line) => line.trim() !== '').map((line) => [{ type: 'inlineCode', value: cleanText(line).trim() }]);
      case 'math': return [[{ type: 'inlineMath', value: mathLine(block.tex, 'cell') }]];
      case 'table':
        context.report.add('approximated', 'table', { how: 'inside a cell: its words are kept in it' });
        return block.rows.map((row) => row.flatMap((cell, index) => [...(index === 0 ? [] : [text(', ')]), ...joined(linesOf(cell.blocks, context))]));
      case 'chart': return block.title === undefined ? [] : [[text(cleanText(block.title))]];
      case 'rule': case 'page-break': case 'section': case 'scan': return [];
    }
  });
}

/** A run in bold, or blank. */
const isBold = (one: Inline) => one.kind !== 'text' || one.look?.bold === true || one.text.trim() === '';
/** A paragraph without the boldness its header row gives it anyway. */
function plainBold(block: Block): Block {
  if (block.kind !== 'paragraph') { return block; }
  return { ...block, inlines: block.inlines.map((one) => { if (one.kind !== 'text' || one.look?.bold === undefined) { return one; } const { bold: _bold, ...look } = one.look; return { ...one, look }; }) };
}

/** What stands at a place of the grid: a cell's first place, or one its span covers. */
type Place = TableCell | 'left' | 'up';

/** A table's cells by row and column. Spans that would leave the table, or cross from its header into its rows, are cut. */
function gridOf(table: Table, header: number): { places: Place[][]; cut: number } {
  const places = table.rows.map((): Array<Place | undefined> => Array.from({ length: table.columns }, () => undefined));
  let cut = 0;
  for (const [y, row] of table.rows.entries()) {
    let x = 0;
    for (const cell of row) {
      while (places[y]?.[x] !== undefined) { x += 1; }
      if (x >= table.columns) { break; }
      let wide = 1;
      while (wide < (cell.colSpan ?? 1) && x + wide < table.columns && places[y]?.[x + wide] === undefined) { wide += 1; }
      const end = y < header ? header : table.rows.length;
      const all = Math.min(cell.rowSpan ?? 1, table.rows.length - y);
      const tall = Math.min(all, end - y);
      if (tall < all) { cut += 1; }
      for (let down = 0; down < all; down += 1) {
        // under a cut the places are blank, still taken: the row's own cells go on after them
        for (let across = 0; across < wide; across += 1) { places[y + down]?.splice(x + across, 1, down >= tall ? { blocks: [] } : across > 0 ? 'left' : down > 0 ? 'up' : cell); }
      }
      x += wide;
    }
  }
  return { places: places.map((row) => Array.from({ length: table.columns }, (_unused, x) => row[x] ?? { blocks: [] })), cut };
}

/** Column widths as small whole numbers (3,1,1), or undefined when the columns are about as wide as each other. */
function widthsOf(table: Table): string | undefined {
  const { widths } = table;
  if (widths?.length !== table.columns || widths.length < 2 || Math.min(...widths) <= 0 || Math.max(...widths) / Math.min(...widths) < WIDTHS_FROM) { return undefined; }
  const total = widths.reduce((sum, width) => sum + width, 0);
  const parts = widths.map((width) => Math.max(1, Math.round((width / total) * 20)));
  const divides = (a: number, b: number): number => (b === 0 ? a : divides(b, a % b));
  const by = parts.reduce(divides);
  return parts.map((part) => part / by).join(',');
}

/** Each column's alignment: the one most of its filled cells under the header have. */
function alignsOf(places: ReadonlyArray<readonly Place[]>, header: number, columns: number): AlignType[] {
  const body = places.length > header ? places.slice(header) : places;
  return Array.from({ length: columns }, (_unused, x): AlignType => {
    const cells = body.flatMap((row) => { const place = row[x]; return typeof place === 'object' && place.blocks.length > 0 ? [place] : []; });
    return (['center', 'right'] as const).find((side) => cells.filter((cell) => cell.align === side).length * 2 > cells.length) ?? null;
  });
}

/** Whether a cell holds more than words. */
const isComplex = (cell: TableCell) => cell.blocks.some((block) => block.kind !== 'paragraph') || cell.blocks.length > 3;

/** What a table without a header is for when it isn't a grid of cells: a box around something, or things side by side. */
export function layoutOf(table: Table): 'box' | 'columns' | undefined {
  const [row = []] = table.rows;
  if (table.rows.length !== 1) { return undefined; }
  if (row.length === 1) { return 'box'; }
  return row.length <= 4 && row.some(isComplex) ? 'columns' : undefined;
}

/** A caption as a directive's attributes. */
function captionAttributes(caption: Caption | undefined): Record<string, string> {
  return caption === undefined ? {} : { caption: caption.text, ...(caption.numbered ? {} : { class: 'unnumbered' }), ...(caption.id === undefined ? {} : { id: caption.id }) };
}

/** Whether a table's first row reads as its header though the file doesn't say so: all of it in bold, over rows that aren't. */
function namesColumns(table: Table): boolean {
  const bold = (row: readonly TableCell[]) => row.every((cell) => blockText(cell.blocks) !== '' && cell.blocks.every((block) => block.kind === 'paragraph' && block.inlines.every(isBold)));
  const [first = [], ...rest] = table.rows;
  return rest.length > 0 && first.length > 1 && first.every((cell) => (cell.rowSpan ?? 1) === 1) && bold(first) && !rest.some(bold);
}

/** A table. */
export function tableNodes(table: Table, context: InlineContext, caption: Caption | undefined): RootContent[] {
  const { report } = context;
  const all = table.rows.length;
  // a slide has only Markdown's own table, whose first row is its header
  const header = context.slide === true || (table.header === 0 && namesColumns(table)) ? 1 : table.header >= all ? Math.min(1, all - 1) : table.header > MAX_HEADER ? 1 : table.header;
  const { places, cut } = gridOf(table, header);
  report.add('approximated', 'table', { count: Math.min(1, cut), how: 'a cell merged from the header into the rows was parted' });
  let lined = false;
  let filled = false;
  const rows = places.map((row, y): TableRow => {
    const cells = row.filter((place): place is TableCell => typeof place === 'object');
    const bold = y < header && cells.every((cell) => cell.blocks.every((block) => block.kind === 'paragraph' && block.inlines.every(isBold)));
    return { type: 'tableRow', children: row.map((place) => {
      if (context.slide === true && typeof place === 'string') { return { type: 'tableCell', children: [] }; }
      if (place === 'left') { return { type: 'tableCell', children: [raw('<')] }; }
      if (place === 'up') { return { type: 'tableCell', children: [raw('^')] }; }
      filled ||= place.fill !== undefined && y >= header;
      const lines = linesOf(bold ? place.blocks.map(plainBold) : place.blocks, context).filter((line) => line.length > 0);
      lined ||= lines.length > 1;
      return { type: 'tableCell', children: marker(joined(lines)) };
    }) };
  });
  report.add('approximated', 'table', { count: Number(lined), how: 'cells with several lines are on one' });
  report.add('dropped', 'style', { count: Number(filled), how: 'the colours of a table\'s cells' });
  const merged = places.some((row) => row.some((place) => typeof place === 'string'));
  const widths = widthsOf(table);
  const node: RootContent = {
    type: 'table', align: alignsOf(places, header, table.columns),
    // Markdown's own header row stays empty when the table has none
    children: header === 0 ? [{ type: 'tableRow', children: Array.from({ length: table.columns }, () => ({ type: 'tableCell', children: [] })) }, ...rows] : rows,
  };
  if (context.slide === true) {
    report.add('approximated', 'table', { count: Number(merged), how: 'merged cells are parted, their words in the first' });
    return [...(caption === undefined ? [] : [{ type: 'paragraph' as const, children: [{ type: 'strong' as const, children: [text(caption.text)] }] }]), node];
  }
  if (!merged && widths === undefined && caption === undefined && header === 1) { return [node]; }
  return [{ type: 'containerDirective', name: 'table', attributes: { ...captionAttributes(caption), ...(widths === undefined ? {} : { widths }), ...(header === 1 ? {} : { header: String(header) }) }, children: [node] }];
}

/** A cell's words, where they are only a sign that would merge it: written as the sign itself. */
function marker(nodes: PhrasingContent[]): PhrasingContent[] {
  const [only] = nodes;
  return nodes.length === 1 && only?.type === 'text' && (only.value === '<' || only.value === '^') ? [raw(`\\${only.value}`)] : nodes;
}

/** A chart as the table of its numbers, named after it. */
export function chartNodes(chart: ChartBlock, context: InlineContext, caption: Caption | undefined): RootContent[] {
  const cell = (value: string): TableCell => ({ blocks: value === '' ? [] : [{ kind: 'paragraph', inlines: [{ kind: 'text', text: value }] }] });
  const rows = [
    [cell(''), ...chart.series.map((set, index) => cell(set.name ?? `Series ${String(index + 1)}`))],
    ...chart.labels.map((label, y) => [cell(label), ...chart.series.map((set) => ({ ...cell(set.values[y] ?? ''), align: 'right' as const }))]),
  ];
  const title = cleanText(chart.title ?? '').trim();
  return tableNodes({ kind: 'table', header: 1, columns: chart.series.length + 1, rows }, context, caption ?? (title === '' ? undefined : { text: title, numbered: false }));
}

/** What a caption says without the number the file gives it (`Figure 2: Costs`): ours are counted anew. */
const LABEL = /^\s*(?:figure|fig\.?|table|chart|picture|illustration|abbildung|abb\.|tabelle|tab\.|bild|tableau|figura|tabla|tabella|figuur|tabel)\s*\d+(?:[.-]\d+)*\s*[:.)–—-]?\s*/i;
export function captionOf(inlines: readonly Inline[]): Caption {
  const words = cleanText(inlineText(inlines)).trim();
  const rest = words.replace(LABEL, '');
  return rest === '' || rest === words ? { text: words, numbered: false } : { text: rest, numbered: true };
}
/** Whether a caption says it is a table's. */
export function namesTable(inlines: readonly Inline[]): boolean {
  return /^\s*(?:tab(?:le|elle|leau|la|ella|el|\.)?)\s*\d/i.test(inlineText(inlines));
}
