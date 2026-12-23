/**
 * Numbers as a workbook shows them: Excel's built-in formats by id and a workbook's own patterns, applied with
 * `numfmt` in US English (`1,234.50`, `50%`, `7/15/23`). A pattern that isn't one shows the plain number.
 */
import { format, isDateFormat } from 'numfmt';

const GENERAL = 'General';
const SHORT_DATE = 'm/d/yy';

/** The East Asian date formats, which show as a plain date in English. */
const EAST_ASIAN_DATES = [27, 28, 29, 30, 31, 36, 50, 51, 52, 53, 54, 57, 58];

/** Excel's built-in number formats, which a file names by id alone (ECMA-376 18.8.30). */
const BUILT_IN: ReadonlyMap<number, string> = new Map([
  [0, GENERAL], [1, '0'], [2, '0.00'], [3, '#,##0'], [4, '#,##0.00'],
  [5, '"$"#,##0_);\\("$"#,##0\\)'], [6, '"$"#,##0_);[Red]\\("$"#,##0\\)'], [7, '"$"#,##0.00_);\\("$"#,##0.00\\)'], [8, '"$"#,##0.00_);[Red]\\("$"#,##0.00\\)'],
  [9, '0%'], [10, '0.00%'], [11, '0.00E+00'], [12, '# ?/?'], [13, '# ??/??'],
  [14, SHORT_DATE], [15, 'd-mmm-yy'], [16, 'd-mmm'], [17, 'mmm-yy'], [18, 'h:mm AM/PM'], [19, 'h:mm:ss AM/PM'], [20, 'h:mm'], [21, 'h:mm:ss'], [22, 'm/d/yy h:mm'],
  [37, '#,##0 ;(#,##0)'], [38, '#,##0 ;[Red](#,##0)'], [39, '#,##0.00;(#,##0.00)'], [40, '#,##0.00;[Red](#,##0.00)'],
  [41, '_(* #,##0_);_(* \\(#,##0\\);_(* "-"_);_(@_)'], [42, '_("$"* #,##0_);_("$"* \\(#,##0\\);_("$"* "-"_);_(@_)'],
  [43, '_(* #,##0.00_);_(* \\(#,##0.00\\);_(* "-"??_);_(@_)'], [44, '_("$"* #,##0.00_);_("$"* \\(#,##0.00\\);_("$"* "-"??_);_(@_)'],
  [45, 'mm:ss'], [46, '[h]:mm:ss'], [47, 'mmss.0'], [48, '##0.0E+0'], [49, '@'],
  ...EAST_ASIAN_DATES.map((id): [number, string] => [id, SHORT_DATE]),
]);

/** The longest pattern applied (Excel's own limit); a longer one shows plain numbers. */
const MAX_PATTERN = 255;
/** Days between the 1900 and the 1904 date systems. */
const DAYS_1904 = 1_462;
/** Days from the 1900 date system's day 0 to 1970-01-01. */
const EPOCH_DAY = 25_569;
const DAY_MS = 86_400_000;

/** How one format shows numbers. */
interface Shown {
  readonly pattern: string;
  readonly date: boolean;
}

/** An ISO date, with or without a time (a `t="d"` cell), as a serial day number, or undefined when it isn't one. */
function serialOf(iso: string): number | undefined {
  // a time without a zone is the sheet's own, not this machine's
  const at = Date.parse(!iso.includes('T') || /(?:Z|[+-]\d\d:\d\d)$/i.test(iso) ? iso : `${iso}Z`);
  return Number.isNaN(at) ? undefined : at / DAY_MS + EPOCH_DAY;
}

/** A pattern as it can be applied, or `General` for one that can't be. */
function usable(pattern: string): Shown {
  if (pattern.length <= MAX_PATTERN) {
    try {
      format(pattern, 1);
      return { pattern, date: isDateFormat(pattern) };
    } catch {
      // not a pattern: plain numbers
    }
  }
  return { pattern: GENERAL, date: false };
}

/** A workbook's number formats: its own patterns by id, and each cell style's format id. */
export class NumberFormats {
  readonly #custom: ReadonlyMap<number, string>;
  readonly #styles: readonly number[];
  readonly #date1904: boolean;
  /** Each format id's pattern, worked out once. */
  readonly #shown = new Map<number, Shown>();

  constructor(custom: ReadonlyMap<number, string>, styles: readonly number[], date1904: boolean) {
    this.#custom = custom;
    this.#styles = styles;
    this.#date1904 = date1904;
  }

  /** A number as a cell of style `style` shows it. */
  number(value: number, style: number): string {
    const { pattern, date } = this.#of(style);
    return date ? this.#date(value + (this.#date1904 ? DAYS_1904 : 0), pattern) : format(pattern, value);
  }

  /** A date written as a date (not a number), shown by the cell's date format, else as a short date. */
  date(iso: string, style: number): string {
    const serial = serialOf(iso);
    if (serial === undefined) { return iso; }
    const { pattern, date } = this.#of(style);
    return this.#date(serial, date ? pattern : SHORT_DATE);
  }

  /** There are no dates before 1900: Excel shows `####`, this shows the number. */
  #date(serial: number, pattern: string): string {
    return format(serial < 0 ? GENERAL : pattern, serial);
  }

  #of(style: number): Shown {
    const id = this.#styles[style] ?? 0;
    const known = this.#shown.get(id);
    if (known !== undefined) { return known; }
    const shown = usable(this.#custom.get(id) ?? BUILT_IN.get(id) ?? GENERAL);
    this.#shown.set(id, shown);
    return shown;
  }
}
