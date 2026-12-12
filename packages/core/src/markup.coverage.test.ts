/**
 * Markup beyond the main tests: the words for every kind of mark in the notes, a mark with no points (a bug the
 * drawing refuses, the mask draws as nothing), and the white mask when nothing is painted.
 */
import { describe, expect, it } from 'vitest';
import { markPoint, markupNotes, markWords, markupSvg, maskSvg, maskSvgWhite, type MarkupShape } from './markup.ts';

describe('markupNotes for every kind', () => {
  it('says where each noted mark is in its own words', () => {
    const shapes: MarkupShape[] = [
      { id: 'b', kind: 'box', points: [[0.1, 0.1], [0.2, 0.2]], note: 'this box' },
      { id: 'a', kind: 'area', points: [[0.5, 0.5]], note: 'paint here' },
      { id: 'p', kind: 'pen', points: [[0.9, 0.9], [0.95, 0.95]], note: 'this line' },
      { id: 'e', kind: 'erase', points: [[0.9, 0.1]], note: 'not here' },
      { id: 'c', kind: 'crop', points: [[0, 0], [1, 1]], note: 'keep this' },
      { id: 't', kind: 'text', points: [[0.1, 0.9]], text: 'door', note: '  ' },
    ];
    expect(markupNotes({ shapes })).toEqual([
      '1 (the box, top left): this box',
      '2 (the painted area, middle): paint here',
      '3 (the drawn line, bottom right): this line',
      'Label (the label "door", bottom left): door',
    ]);
  });

  it('names erase and crop marks, which the notes never number', () => {
    expect(markWords({ id: 'e', kind: 'erase', points: [[0.9, 0.1]] })).toBe('an erased area, top right');
    expect(markWords({ id: 'c', kind: 'crop', points: [[0, 0], [1, 1]] })).toBe('the crop box, middle');
  });
});

describe('a mark with no points', () => {
  const empty = (kind: MarkupShape['kind']): MarkupShape => ({ id: 'x', kind, points: [] });

  it('is a bug the drawing refuses', () => {
    expect(() => markPoint({ points: [] }, 0)).toThrow('mark has no point 0');
    expect(() => markupSvg({ shapes: [empty('pen')] }, 10, 10)).toThrow('mark has no point 0');
  });

  it('paints nothing into a mask', () => {
    expect(maskSvg({ shapes: [empty('area')] }, 10, 10)).toContain('<path d="" fill="none" stroke="#000"');
  });
});

describe('maskSvgWhite', () => {
  it('is undefined when nothing is painted', () => {
    expect(maskSvgWhite({ shapes: [{ id: 'p', kind: 'pin', points: [[0.5, 0.5]] }] }, 10, 10)).toBeUndefined();
  });
});
