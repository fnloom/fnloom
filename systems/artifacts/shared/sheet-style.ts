/**
 * How a sheet looks beyond its cells, as kept in its source: cell formats (number formats and their presets, fonts,
 * alignment, indent, borders), conditional formatting rules, table looks, data validation (dropdowns and input
 * rules), notes and links, merged cells, hidden rows and columns, row heights, gridlines, the tab's colour and
 * protection. Only the shapes live here (no A1 helpers), so `sheet.ts` builds its sheet from them; `sheet-look.ts`
 * works out what each cell looks like from them.
 */
import { z } from 'zod';

/** A colour as #rgb or #rrggbb. */
export const Colour = z.string().regex(/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/, 'a colour is #rgb or #rrggbb');

/** Number formats by name, written as Excel's codes when a format is set. */
export const NUMBER_PRESETS: Readonly<Record<'currency' | 'percent' | 'date' | 'thousands' | 'accounting', string>> = {
  currency: '$#,##0.00',
  percent: '0.0%',
  date: 'yyyy-mm-dd',
  thousands: '#,##0',
  accounting: '_($* #,##0.00_);_($* (#,##0.00);_($* "-"??_);_(@_)',
};

/** A number format code from a code or a preset's name. */
export function numberFormat(format: string): string {
  const preset = Object.entries(NUMBER_PRESETS).find(([name]) => name === format);
  return preset === undefined ? format : preset[1];
}

/** Which sides of a range a border draws. */
export const BORDER_SIDES = ['all', 'outer', 'inner', 'top', 'bottom', 'left', 'right', 'none'] as const;
/** How a border line looks. */
export const BORDER_STYLES = ['thin', 'medium', 'thick', 'double', 'dotted', 'dashed'] as const;
export type BorderStyle = (typeof BORDER_STYLES)[number];

/** A border on a range: its sides (relative to the range: outer is its edge, inner the lines between its cells). */
export const CellBorder = z.object({
  sides: z.enum(BORDER_SIDES),
  style: z.enum(BORDER_STYLES).optional(),
  color: Colour.optional(),
}).strict();
export type CellBorder = z.infer<typeof CellBorder>;

/** The fonts a cell picks from (each drawn by a font every viewer has). */
export const CELL_FONTS = ['sans', 'serif', 'mono'] as const;

/** How cells look: a number format (Excel's codes), font, colours, alignment, wrapping, indent and borders. */
export const CellFormat = z.object({
  format: z.string().min(1).max(100).optional(),
  bold: z.boolean().optional(),
  italic: z.boolean().optional(),
  underline: z.boolean().optional(),
  strike: z.boolean().optional(),
  /** The font size in points. */
  size: z.number().min(6).max(48).optional(),
  font: z.enum(CELL_FONTS).optional(),
  color: Colour.optional(),
  fill: Colour.optional(),
  align: z.enum(['left', 'center', 'right']).optional(),
  valign: z.enum(['top', 'middle', 'bottom']).optional(),
  wrap: z.boolean().optional(),
  indent: z.number().int().min(0).max(10).optional(),
  /** One border, or several laid over each other in order (an outer thick line and thin inner lines). */
  border: z.union([CellBorder, z.array(CellBorder).max(8)]).optional(),
}).strict();
export type CellFormat = z.infer<typeof CellFormat>;

/** What a rule does to a cell it matches. */
export const RuleStyle = z.object({ fill: Colour.optional(), color: Colour.optional(), bold: z.boolean().optional() }).strict();
export type RuleStyle = z.infer<typeof RuleStyle>;

/** The icon sets a rule draws. */
export const ICON_SETS = ['arrows', 'traffic', 'stars', 'flags'] as const;
/** The comparisons a compare rule makes. */
export const COMPARE_OPS = ['>', '>=', '<', '<=', '=', '!=', 'between'] as const;
/** The rules that only take a style. */
export const PLAIN_RULES = ['duplicates', 'blanks', 'errors', 'above-average', 'below-average'] as const;

/** A conditional formatting rule. */
export const SheetRule = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('scale'), colors: z.union([z.tuple([Colour, Colour]), z.tuple([Colour, Colour, Colour])]) }).strict(),
  z.object({ kind: z.literal('bar'), color: Colour.optional() }).strict(),
  z.object({ kind: z.literal('icons'), set: z.enum(ICON_SETS) }).strict(),
  z.object({ kind: z.literal('compare'), op: z.enum(COMPARE_OPS), value: z.union([z.number(), z.string().max(200)]), value2: z.union([z.number(), z.string().max(200)]).optional(), style: RuleStyle }).strict(),
  z.object({ kind: z.literal('text'), contains: z.string().min(1).max(200), style: RuleStyle }).strict(),
  z.object({ kind: z.literal('top'), count: z.number().int().min(1).max(1000), percent: z.boolean().optional(), style: RuleStyle }).strict(),
  z.object({ kind: z.literal('bottom'), count: z.number().int().min(1).max(1000), percent: z.boolean().optional(), style: RuleStyle }).strict(),
  z.object({ kind: z.literal('duplicates'), style: RuleStyle }).strict(),
  z.object({ kind: z.literal('blanks'), style: RuleStyle }).strict(),
  z.object({ kind: z.literal('errors'), style: RuleStyle }).strict(),
  z.object({ kind: z.literal('above-average'), style: RuleStyle }).strict(),
  z.object({ kind: z.literal('below-average'), style: RuleStyle }).strict(),
  z.object({ kind: z.literal('formula'), formula: z.string().min(2).max(1000), style: RuleStyle }).strict(),
]);
export type SheetRule = z.infer<typeof SheetRule>;

/** A rule on a range of its sheet. */
export const SheetRuleEntry = z.object({ range: z.string().min(1), rule: SheetRule }).strict();
export type SheetRuleEntry = z.infer<typeof SheetRuleEntry>;

/** The looks a table takes. */
export const TABLE_LOOKS = ['plain', 'banded', 'header', 'ledger', 'accent', 'none'] as const;
export type TableLook = (typeof TABLE_LOOKS)[number];

/** A range shown as a table: kept once and laid out over the range (its first row the header) when the sheet is drawn. */
export const SheetTable = z.object({
  range: z.string().min(1),
  look: z.enum(TABLE_LOOKS),
  color: Colour.optional(),
  /** The last row is a totals row (bold, a line above it). */
  totals: z.boolean().optional(),
  /** Filter buttons on the header row (in the XLSX). */
  filter: z.boolean().optional(),
}).strict();
export type SheetTable = z.infer<typeof SheetTable>;

/** What a range accepts: a list (its items, or a range holding them), numbers between limits, or dates. */
export const SheetValidation = z.object({
  range: z.string().min(1),
  list: z.union([z.array(z.string().min(1).max(255)).min(1).max(200), z.string().min(1).max(200)]).optional(),
  number: z.object({ min: z.number().optional(), max: z.number().optional(), whole: z.boolean().optional() }).strict().optional(),
  date: z.object({ after: z.string().min(1).max(40).optional(), before: z.string().min(1).max(40).optional() }).strict().optional(),
  message: z.string().min(1).max(255).optional(),
}).strict();
export type SheetValidation = z.infer<typeof SheetValidation>;

/** A sheet's protection: every cell is locked but those in `editable`. */
export const SheetProtection = z.object({ editable: z.array(z.string().min(1)).max(100).optional() }).strict();
export type SheetProtection = z.infer<typeof SheetProtection>;
