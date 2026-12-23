/**
 * The fonts inside the Typst compiler are found and given back to it, so a font of the machine with the same name never
 * replaces one (checked by hand in a container with such fonts), and symbols our fonts lack are set in a carried one.
 */
import { describe, expect, it } from 'vitest';
import { carriedFonts, fontsIn, hasCharacter, pinned } from './carried.ts';
import { sansFonts } from './fonts.ts';
import { compileTypstHere } from './typst.ts';

const code = (character: string) => character.codePointAt(0) ?? 0;

describe('carried fonts', () => {
  it('are all found in the loaded compiler (an upgrade that keeps them elsewhere fails here)', () => {
    compileTypstHere('a');
    expect(carriedFonts().length).toBeGreaterThanOrEqual(17);
    expect(carriedFonts().some((font) => hasCharacter(font, code('☑')))).toBe(true);
  });

  it('are read out of a file whole, and nothing else is', () => {
    const [inter] = sansFonts();
    if (inter === undefined) { throw new Error('no Inter'); }
    const font = Buffer.from(inter);
    const found = fontsIn(Buffer.concat([Buffer.from('OTTO and then nothing of a font'), font, Buffer.from([0, 1, 0, 0, 0, 9])]));
    // a file may have some padding after its last table
    expect(found.map((one) => font.length - one.length < 4 && font.subarray(0, one.length).equals(one))).toEqual([true]);
    expect(['a', 'é', '★', '☑', '漢'].map((character) => hasCharacter(font, code(character)))).toEqual([true, true, true, false, false]);
    expect(hasCharacter(Buffer.from('not a font at all'), 65)).toBe(false);
  });

  it('set the symbols Inter lacks, on the first line, and leave letters and the rest alone', () => {
    const own = sansFonts().slice(0, 1);
    expect(pinned('Plain — “text” ★\nmore', own)).toBe('Plain — “text” ★\nmore');
    expect(pinned('漢字 ภาษา', own)).toBe('漢字 ภาษา');
    const set = pinned('☑ done\nmore', own);
    expect(set).toMatch(/^#show regex\("\[\\u\{2611\}\]"\): set text\(font: \("Libertinus Serif".*;☑ done\nmore$/);
    expect(compileTypstHere('☑ done').warnings).toEqual([]);
  });
});
