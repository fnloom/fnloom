/**
 * Whether the letters of an imported file can be drawn here. Our own fonts hold Latin, Greek and Cyrillic; for any
 * other script Typst takes a font of the machine the hub runs on, which a desktop has and a bare server or container
 * hasn't: its letters are then empty boxes in the pages, the PDF and the pictures. So the letters are set once and
 * looked at. The View and a Word file use the fonts of whoever opens them.
 */
import { compileTypst } from '../render/offload.ts';
import { ReportBuilder, type ImportReport } from './report.ts';

/** The scripts our fonts may lack, by the name people know them by. */
const SCRIPTS: ReadonlyArray<readonly [string, RegExp]> = [
  ['Chinese characters', /\p{Script=Han}/gu], ['Japanese', /[\p{Script=Hiragana}\p{Script=Katakana}]/gu], ['Korean', /\p{Script=Hangul}/gu],
  ['Arabic', /\p{Script=Arabic}/gu], ['Hebrew', /\p{Script=Hebrew}/gu], ['Thai', /\p{Script=Thai}/gu], ['Lao', /\p{Script=Lao}/gu], ['Khmer', /\p{Script=Khmer}/gu], ['Burmese', /\p{Script=Myanmar}/gu],
  ['Hindi', /\p{Script=Devanagari}/gu], ['Bengali', /\p{Script=Bengali}/gu], ['Punjabi', /\p{Script=Gurmukhi}/gu], ['Gujarati', /\p{Script=Gujarati}/gu], ['Tamil', /\p{Script=Tamil}/gu], ['Telugu', /\p{Script=Telugu}/gu],
  ['Kannada', /\p{Script=Kannada}/gu], ['Malayalam', /\p{Script=Malayalam}/gu], ['Sinhala', /\p{Script=Sinhala}/gu], ['Tibetan', /\p{Script=Tibetan}/gu], ['Ethiopic', /\p{Script=Ethiopic}/gu],
  ['Armenian', /\p{Script=Armenian}/gu], ['Georgian', /\p{Script=Georgian}/gu], ['emoji', /\p{Emoji_Presentation}/gu],
];
/** How many different letters of a script are looked at. */
const LOOKED_AT = 12;
/** A place in Unicode with no letter, which every font draws as its empty box. */
const NO_LETTER = '͸';

/** The glyphs a page of Typst's SVG draws, by their name in it. */
function glyphsOf(svg: string): Set<string> {
  return new Set([...svg.matchAll(/<use xlink:href="#([^"]+)"/g)].map(([, name]) => name ?? ''));
}

/** The scripts in a text whose letters can't be drawn here. */
export async function undrawable(text: string, compile: (source: string) => Promise<{ readonly svgs: readonly string[] }> = compileTypst): Promise<string[]> {
  const found = SCRIPTS.flatMap(([name, letters]) => {
    const some = new Set<string>();
    for (const [letter] of text.matchAll(letters)) { if (some.add(letter).size >= LOOKED_AT) { break; } }
    return some.size === 0 ? [] : [{ name, letters: [...some] }];
  });
  if (found.length === 0) { return []; }
  const { svgs: [empty, ...pages] } = await compile(['#set text(font: "Inter")', ...[NO_LETTER, ...found.map(({ letters }) => letters.join(' '))].map((line) => `#page[${line}]`)].join('\n'));
  const boxes = glyphsOf(empty ?? '');
  return found.filter((_one, index) => [...glyphsOf(pages[index] ?? '')].some((glyph) => boxes.has(glyph))).map(({ name }) => name);
}

/** Where an artifact's letters are drawn with the machine's fonts, and where with those of whoever opens it. */
const DRAWN = {
  document: 'in Pages, the PDF and pictures (View and Word use your own fonts)',
  deck: 'in the PDF and pictures (the slides here and PowerPoint use your own fonts)',
  sheet: 'in its pictures (the grid and Excel use your own fonts)',
} as const;

/** What an import's report says of letters that can't be drawn here. */
export async function lettersReport(text: string, kind: keyof typeof DRAWN = 'document'): Promise<ImportReport> {
  const report = new ReportBuilder();
  const missing = await undrawable(text);
  report.add('approximated', 'letters', { count: missing.length, how: `the machine the hub runs on has no font for it, so its letters are empty boxes ${DRAWN[kind]}`, where: missing });
  return report.done();
}
