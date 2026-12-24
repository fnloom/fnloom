/**
 * How much room text takes in PowerPoint, which lays it out itself: how wide the fonts a deck's PowerPoint file names
 * set it, and so how many lines it wraps to in a box. The widths are the fonts' own advance widths (thousandths of the
 * text size, for the characters from a space to `~`), as Windows reads them out of the font files.
 */

/** A piece of text in one font. */
export interface SetText {
  readonly text: string;
  /** The font, by PowerPoint's name. */
  readonly font: string;
  readonly bold?: boolean;
}

/** The distance between lines, in text sizes: a little over the fonts' own (Times New Roman 1.11 to Consolas 1.17). */
export const LINE = 1.2;

/** What a line keeps free: a renderer rounds its widths, and kerning and italics move them a little. */
const SLACK = 0.985;

/** The first character the tables hold. */
const FIRST = 32;
const WIDTHS: Readonly<Record<string, { readonly regular: readonly number[]; readonly bold: readonly number[] }>> = {
  Arial: { regular: [
    278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015,
    667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556,
    556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
  ], bold: [
    278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611, 975,
    722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556, 333, 556,
    611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611, 611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584,
  ] },
  Georgia: { regular: [
    241, 331, 412, 643, 610, 817, 710, 215, 375, 375, 472, 643, 270, 374, 270, 469, 614, 430, 559, 552, 565, 528, 566, 502, 596, 566, 312, 312, 643, 643, 643, 479, 929,
    671, 654, 642, 749, 653, 599, 725, 815, 390, 518, 694, 604, 927, 767, 744, 610, 744, 702, 561, 619, 756, 667, 976, 710, 615, 602, 375, 469, 375, 643, 643, 500, 504,
    560, 454, 574, 483, 325, 509, 582, 293, 292, 536, 286, 881, 591, 539, 571, 560, 410, 432, 345, 575, 497, 737, 505, 492, 444, 430, 375, 430, 643,
  ], bold: [
    254, 376, 510, 703, 641, 879, 799, 269, 447, 447, 482, 703, 328, 379, 328, 472, 701, 490, 626, 625, 649, 599, 648, 554, 676, 648, 367, 367, 703, 703, 703, 548, 967,
    758, 757, 715, 834, 721, 671, 807, 913, 446, 595, 817, 686, 1023, 839, 820, 701, 820, 797, 649, 684, 833, 762, 1126, 809, 732, 689, 447, 472, 447, 703, 703, 500, 596,
    646, 531, 663, 572, 393, 577, 680, 354, 346, 632, 344, 1016, 690, 636, 658, 648, 520, 513, 397, 677, 567, 863, 588, 562, 525, 500, 388, 500, 703,
  ] },
  'Times New Roman': { regular: [
    250, 333, 408, 500, 500, 833, 778, 180, 333, 333, 500, 564, 250, 333, 250, 278, 500, 500, 500, 500, 500, 500, 500, 500, 500, 500, 278, 278, 564, 564, 564, 444, 921,
    722, 667, 667, 722, 611, 556, 722, 722, 333, 389, 722, 611, 889, 722, 722, 556, 722, 667, 556, 611, 722, 722, 944, 722, 722, 611, 333, 278, 333, 469, 500, 333, 444, 500,
    444, 500, 444, 333, 500, 500, 278, 278, 500, 278, 778, 500, 500, 500, 500, 333, 389, 278, 500, 500, 722, 500, 500, 444, 480, 200, 480, 541,
  ], bold: [
    250, 333, 555, 500, 500, 1000, 833, 278, 333, 333, 500, 570, 250, 333, 250, 278, 500, 500, 500, 500, 500, 500, 500, 500, 500, 500, 333, 333, 570, 570, 570, 500, 930,
    722, 667, 722, 722, 667, 611, 778, 778, 389, 500, 778, 667, 944, 722, 778, 611, 778, 722, 556, 667, 722, 722, 1000, 722, 722, 667, 333, 278, 333, 581, 500, 333, 500, 556,
    444, 556, 444, 333, 500, 556, 278, 333, 556, 278, 833, 556, 500, 556, 556, 444, 389, 333, 556, 500, 722, 500, 500, 444, 394, 220, 394, 520,
  ] },
  'Trebuchet MS': { regular: [
    301, 367, 325, 524, 524, 600, 706, 160, 367, 367, 367, 524, 367, 367, 367, 524, 524, 524, 524, 524, 524, 524, 524, 524, 524, 524, 367, 367, 524, 524, 524, 367, 771,
    590, 566, 598, 613, 536, 525, 676, 654, 278, 477, 576, 506, 709, 638, 674, 558, 676, 582, 481, 581, 648, 587, 852, 557, 570, 550, 367, 355, 367, 524, 524, 524, 525,
    557, 495, 557, 545, 370, 502, 546, 285, 367, 504, 295, 830, 546, 537, 557, 557, 389, 405, 396, 546, 490, 744, 501, 493, 475, 367, 524, 367, 524,
  ], bold: [
    301, 367, 367, 586, 586, 684, 706, 229, 367, 367, 432, 586, 367, 367, 367, 390, 586, 586, 586, 586, 586, 586, 586, 586, 586, 586, 367, 367, 586, 586, 586, 438, 771,
    633, 595, 612, 643, 569, 583, 671, 684, 278, 533, 617, 553, 745, 667, 703, 587, 709, 611, 511, 612, 678, 622, 884, 601, 613, 560, 402, 355, 402, 586, 586, 586, 533,
    582, 512, 581, 575, 370, 502, 593, 298, 367, 548, 295, 859, 590, 566, 583, 584, 427, 431, 396, 591, 527, 784, 552, 534, 528, 434, 586, 434, 586,
  ] },
  'Arial Narrow': { regular: [
    228, 228, 291, 456, 456, 729, 547, 157, 273, 273, 319, 479, 228, 273, 228, 228, 456, 456, 456, 456, 456, 456, 456, 456, 456, 456, 228, 228, 479, 479, 479, 456, 832,
    547, 547, 592, 592, 547, 501, 638, 592, 228, 410, 547, 456, 683, 592, 638, 547, 638, 592, 547, 501, 592, 547, 774, 547, 547, 501, 228, 228, 228, 385, 456, 273, 456,
    456, 410, 456, 456, 228, 456, 456, 182, 182, 410, 182, 683, 456, 456, 456, 456, 273, 410, 228, 456, 410, 592, 410, 410, 410, 274, 213, 274, 479,
  ], bold: [
    228, 273, 389, 456, 456, 729, 592, 195, 273, 273, 319, 479, 228, 273, 228, 228, 456, 456, 456, 456, 456, 456, 456, 456, 456, 456, 273, 273, 479, 479, 479, 501, 800,
    592, 592, 592, 592, 547, 501, 638, 592, 228, 456, 592, 501, 683, 592, 638, 547, 638, 592, 547, 501, 592, 547, 774, 547, 547, 501, 273, 228, 273, 479, 456, 273, 456,
    501, 456, 501, 456, 273, 501, 501, 228, 228, 456, 228, 729, 501, 501, 501, 501, 319, 456, 273, 501, 456, 638, 456, 456, 410, 319, 230, 319, 479,
  ] },
};
/** Consolas gives every character the same width. */
const MONOSPACED: Readonly<Record<string, number>> = { Consolas: 550 };

/** A character's width in thousandths of the text size. */
export function widthOf(char: string, font: string, bold: boolean): number {
  const code = char.codePointAt(0) ?? 0;
  const mono = MONOSPACED[font];
  if (code < 0x2e80 && mono !== undefined) { return mono; }
  const widths = WIDTHS[font] ?? WIDTHS['Arial'];
  const table = bold ? widths?.bold : widths?.regular;
  // an accented letter is as wide as the letter
  const plain = code < 127 ? code : char.normalize('NFD').codePointAt(0) ?? code;
  const known = table?.[plain - FIRST];
  if (known !== undefined) { return known; }
  // other scripts: ideographs and emoji by the square, the rest wider than a Latin letter
  return code >= 0x1f000 ? 1_350 : code >= 0x2e80 || code === 0x2014 ? 1_000 : 700;
}

/** Whether a line may break after this character. */
function breaksAfter(char: string): boolean {
  return char === ' ' || char === '-' || char === '\u2013' || char === '\u2014' || (char.codePointAt(0) ?? 0) >= 0x2e80;
}

/** How many lines pieces of text wrap to in a width (in points, as the size), and whether a word had to be cut to fit. */
export function wrapped(pieces: readonly SetText[], size: number, width: number): { readonly lines: number; readonly cut: boolean } {
  const room = Math.max(size, width * SLACK);
  let lines = 1;
  let cut = false;
  /** What is on the line, and how much of that is the word being read. */
  let [line, word] = [0, 0];
  for (const { text, font, bold = false } of pieces) {
    for (const char of text) {
      if (char === '\n') { lines += 1; [line, word] = [0, 0]; continue; }
      const wide = (widthOf(char, font, bold) * size) / 1_000;
      // spaces at the end of a line hang over it
      if (char !== ' ' && line + wide > room) {
        lines += 1;
        // the word goes down whole, or is cut when it is all there is
        if (word >= line) { cut = true; word = 0; }
        line = word;
      }
      line += wide;
      word = breaksAfter(char) ? 0 : word + wide;
    }
  }
  return { lines, cut };
}
