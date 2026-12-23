/**
 * Whether an imported document's letters can be drawn on the machine the hub runs on: found by the empty box Typst
 * sets for a letter no font has, whichever fonts this machine has.
 */
import { describe, expect, it } from 'vitest';
import { undrawable } from './letters.ts';

const page = (...glyphs: string[]) => glyphs.map((glyph) => `<use xlink:href="#${glyph}" x="0"/>`).join('');

describe('letters that can\'t be drawn', () => {
  it('names the scripts whose letters come out as empty boxes', async () => {
    let asked = '';
    const missing = await undrawable('Hi 港の記録 한국 שלום', (source) => { asked = source; return Promise.resolve({ svgs: [page('box'), page('box', 'box'), page('no'), page('han', 'box'), page('shalom')] }); });
    expect(missing).toEqual(['Chinese characters', 'Korean']);
    expect(asked).toContain('#page[港 記 録]\n#page[の]\n#page[한 국]');
  });

  it('sets nothing for a text our own fonts hold', async () => {
    expect(await undrawable('Ødegård, Αθήνα, Привет, Tiếng Việt © ™', () => Promise.reject(new Error('not asked')))).toEqual([]);
  });

  it('knows Typst\'s empty box from a letter it has', { timeout: 60_000 }, async () => {
    // Typst's own DejaVu Sans Mono has Georgian on every machine
    expect(await undrawable('ქართული')).toEqual([]);
  });
});
