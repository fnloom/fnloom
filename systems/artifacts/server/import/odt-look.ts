/**
 * What an OpenDocument text's parser leaves out: the named style each paragraph's own is based on. The file gives a
 * paragraph changed by hand an automatic style (`P1`), whose parent says what it is (`Title`, `Caption`, `Contents_20_1`).
 */
import type { Unzipped } from 'fflate';
import { readXml, type Budget } from './limits.ts';
import { find, kids } from './ooxml.ts';

/** Named styles by the automatic ones based on them. */
export function readOdtStyles(parts: Unzipped, budget: Budget): ReadonlyMap<string, string> {
  const automatic = find(readXml(parts, 'content.xml', budget), 'office:automatic-styles');
  return new Map(kids(automatic, 'style:style').flatMap((style) => {
    const { 'style:name': name, 'style:parent-style-name': parent } = style.attribs;
    return name === undefined || parent === undefined || style.attribs['style:family'] !== 'paragraph' ? [] : [[name, parent]];
  }));
}
