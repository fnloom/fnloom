/** How wide a deck's PowerPoint fonts set text, and how many lines it wraps to. */
import { describe, expect, it } from 'vitest';
import { FONT_FACES } from '../../shared/deck-look.ts';
import { widthOf, wrapped } from './fit.ts';

/** A text's width, in points. */
const textWidth = (text: string, size: number, font: string, bold = false) => Array.from(text).reduce((sum, char) => sum + widthOf(char, font, bold), 0) * size / 1_000;
const lines = (text: string, width: number, font = 'Arial', bold = false) => wrapped([{ text, font, bold }], 10, width);

describe('text in PowerPoint\'s fonts', () => {
  it('is as wide as each font sets it', () => {
    expect(textWidth('Hi', 10, 'Arial')).toBeCloseTo(9.44);
    const sentence = 'The quick brown fox jumps over the lazy dog';
    const widths = [FONT_FACES.condensed, FONT_FACES.sans, FONT_FACES.mono].map((face) => textWidth(sentence, 10, face.ppt));
    expect(widths).toEqual([...widths].sort((a, b) => a - b));
    for (const { ppt } of Object.values(FONT_FACES)) { expect(textWidth(sentence, 10, ppt, true)).toBeGreaterThanOrEqual(textWidth(sentence, 10, ppt)); }
    // an accented letter is as wide as the letter; ideographs and emoji are wider than any
    expect(textWidth('é', 10, 'Georgia')).toBe(textWidth('e', 10, 'Georgia'));
    expect(textWidth('漢', 10, 'Consolas')).toBe(10);
    expect(textWidth('🚀', 10, 'Arial')).toBeGreaterThan(10);
    expect(textWidth('Ж', 10, 'Arial')).toBe(7);
  });

  it('wraps at its spaces, and says when a word had to be cut', () => {
    expect(lines('', 100)).toEqual({ lines: 1, cut: false });
    expect(lines('one two', 100)).toEqual({ lines: 1, cut: false });
    expect(lines('one two', 20)).toEqual({ lines: 2, cut: false });
    expect(lines('one\ntwo\n\nthree', 100)).toEqual({ lines: 4, cut: false });
    expect(lines('one-two', 22)).toEqual({ lines: 2, cut: false });
    expect(lines('incomprehensible', 45)).toEqual({ lines: 2, cut: true });
    // spaces at the end of a line hang over it
    expect(lines('one     two', 20)).toEqual({ lines: 2, cut: false });
    // a word runs on through a change of font
    expect(wrapped([{ text: 'one tw', font: 'Arial' }, { text: 'o', font: 'Arial', bold: true }], 10, 30)).toEqual({ lines: 2, cut: false });
  });
});
