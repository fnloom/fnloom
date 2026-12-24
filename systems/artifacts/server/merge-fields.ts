/**
 * Word's mail-merge fields and our slots, each as the other: `MERGEFIELD due \@ "d MMMM yyyy"` is `{{date due "D MMMM
 * YYYY"}}`. A field stands for one value, so repeats and conditions have none; a group's slot (`client.name`) is a
 * field with an underscore, the way Word reads a column of its data with a point in its name.
 */
import { formatMoney, type SlotUse } from '../shared/slots.ts';

/** The name a slot gets from a field's (Word allows spaces, accents and a digit at the start). */
export function slotName(name: string): string {
  const plain = name.normalize('NFKD').replace(/\p{M}/gu, '').replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');
  const word = plain === '' ? 'field' : /^[A-Za-z_]/.test(plain) ? plain : `_${plain}`;
  return ['this', 'else', 'constructor', 'prototype'].includes(word) ? `${word}_` : word;
}

/** A date's pattern in Word's letters, and back: only days, years and the half of the day differ. */
const toWord = (pattern: string): string => pattern.replace(/YYYY|YY|DD|D|A/g, (part) => (part === 'A' ? 'am/pm' : part.toLowerCase()));
const fromWord = (pattern: string): string => pattern.replace(/am\/pm/gi, 'A').replace(/y{3,}/gi, 'YYYY').replace(/yy/gi, 'YY').replace(/d{1,4}/g, (part) => (part.length > 2 ? part : part.toUpperCase()));

/** The currencies a number's picture is told by, by the sign `money` writes. */
const CURRENCIES = ['USD', 'EUR', 'GBP', 'JPY', 'CAD', 'AUD', 'NZD', 'INR', 'CNY', 'KRW', 'MXN', 'BRL', 'ILS', 'VND', 'CHF', 'SEK', 'NOK', 'DKK', 'PLN', 'CZK', 'HUF', 'ZAR', 'SGD', 'HKD', 'TRY'] as const;
const signOf = (currency: string): string => formatMoney(0, currency).replace(/[\d.,]+/g, '').trim();
const SIGNS = [...CURRENCIES].map((currency) => ({ currency, sign: signOf(currency) })).sort((a, b) => b.sign.length - a.sign.length);

/** A number's picture (`$#,##0.00`) as how a slot writes it. */
function fromPicture(picture: string): string | undefined {
  if (!/[#0]/.test(picture)) { return undefined; }
  const money = SIGNS.find(({ sign, currency }) => picture.includes(sign) || picture.includes(currency))?.currency;
  if (money !== undefined) { return `money {} "${money}"`; }
  return `number {} ${String(/[#0][.,](0+)[^#0]*$/.exec(picture)?.[1]?.length ?? 0)}`;
}

/** A merge field's name and how it writes its value (`date {} "D MMM YYYY"`), or undefined for another field. */
export function readMergeField(instruction: string): { readonly name: string; readonly format?: string } | undefined {
  const field = /^\s*MERGEFIELD\s+(?:"([^"]+)"|(\S+))(.*)$/is.exec(instruction);
  const name = field?.[1] ?? field?.[2];
  if (name === undefined) { return undefined; }
  const switches = field?.[3] ?? '';
  const value = (letter: string) => { const found = new RegExp(`\\\\${letter}\\s+(?:"([^"]*)"|(\\S+))`).exec(switches); return found?.[1] ?? found?.[2]; };
  const [date, picture] = [value('@'), value('#')];
  const cased = /\\\*\s*(upper|lower)\b/i.exec(switches)?.[1]?.toLowerCase();
  const format = date !== undefined ? `date {} "${fromWord(date).replace(/["{}]/g, '')}"` : picture !== undefined ? fromPicture(picture) : cased === undefined ? undefined : `${cased} {}`;
  return { name, ...(format === undefined ? {} : { format }) };
}

/** A field's slot as a source writes it. */
export function tagOf(name: string, format: string | undefined): string {
  return `{{${format === undefined ? name : format.replace('{}', () => name)}}}`;
}

/** The instruction of a slot's field, without its name's quotes when it needs none. */
export function mergeInstruction(name: string, { format, arg, type }: Pick<SlotUse, 'format' | 'arg' | 'type'>): string {
  const base = `MERGEFIELD ${/^\w+$/.test(name) ? name : `"${name}"`}`;
  if (format === 'date') { return `${base} \\@ "${toWord(arg ?? 'D MMMM YYYY')}"`; }
  if (format === 'upper' || format === 'lower') { return `${base} \\* ${format === 'upper' ? 'Upper' : 'Lower'}`; }
  // `,0` parts the thousands; Word writes a space for every `#` a number doesn't fill
  if (format === 'number' && arg !== undefined) { return `${base} \\# ",0${Number(arg) === 0 ? '' : `.${'0'.repeat(Number(arg))}`}"`; }
  if (format === 'money' || (format === undefined && type.kind === 'money')) {
    const written = formatMoney(1234.5, arg ?? 'USD');
    const sign = written.replace(/[\d.,]+/g, '').trim();
    // letters in a picture stand for themselves only in quotes
    return `${base} \\# "${/[A-Za-z]/.test(sign) ? `'${sign} '` : sign},0${'0'.repeat(/\.(\d+)/.exec(written)?.[1]?.length ?? 0).replace(/^(?=0)/, '.')}"`;
  }
  return base;
}
