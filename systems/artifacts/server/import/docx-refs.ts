/**
 * What a Word file refers to, read from its own parts since the parser says nothing of it: its equations as LaTeX, the
 * words its REF and CITATION fields show with what they lead to, and the sources its citations are of (Word keeps
 * those in a part of `customXml`). A REF becomes a link to its bookmark, a citation a link of our own (`cite:key, p. 3`)
 * that only the document writer reads.
 */
import type { Document, Element } from 'domhandler';
import { textContent } from 'domutils';
import { strFromU8, type Unzipped } from 'fflate';
import type { Author, Source } from '../../shared/sources.ts';
import { readXml, type Budget } from './limits.ts';
import { texOf } from './omml.ts';
import { kids, walk } from './ooxml.ts';

/** What a citation's link starts with. */
export const CITE = 'cite:';

/** Words of a paragraph that lead somewhere; places count letters, not spaces (`squeezed`). */
export interface FieldLink {
  readonly from: number;
  readonly to: number;
  readonly link: string;
}

/** What a file's body refers to. */
export interface References {
  /** Every equation as LaTeX, in order. */
  readonly equations: readonly string[];
  /** The fields of each paragraph that has any, by its words (`squeezed`). */
  readonly fields: ReadonlyMap<string, readonly FieldLink[]>;
}

/** Text without its spaces: how two readers of one paragraph find they mean the same one. */
export const squeezed = (text: string) => text.replace(/[\s\u200b]+/g, '');

/** Read the body's equations and fields. */
export function readReferences(doc: Document | undefined): References {
  const equations: string[] = [];
  const fields = new Map<string, FieldLink[]>();
  /** Equations in what a tracked change took out are not the document's. */
  const gone = new Set<Element>();
  for (const one of walk(doc)) {
    if (one.name === 'w:p') { const { text, links } = fieldsIn(one); if (links.length > 0) { fields.set(text, links); } }
    if (one.name === 'w:del' || one.name === 'w:moveFrom') { for (const inner of walk(one)) { gone.add(inner); } }
    const within = one.parent !== null && 'name' in one.parent && one.parent.name === 'm:oMathPara';
    if ((one.name === 'm:oMathPara' || (one.name === 'm:oMath' && !within)) && !gone.has(one)) { equations.push(texOf(one)); }
  }
  return { equations, fields };
}

/** A paragraph's words and the fields in them. */
function fieldsIn(paragraph: Element): { text: string; links: FieldLink[] } {
  let text = '';
  const links: FieldLink[] = [];
  /** The fields open, the innermost last; `from` once its instruction is whole. */
  const open: Array<{ instruction: string; from: number | undefined }> = [];
  const close = (instruction: string, from: number) => {
    const link = linkOf(instruction);
    if (link !== undefined && text.length > from) { links.push({ from, to: text.length, link }); }
  };
  const visit = (node: Element): void => {
    for (const one of kids(node)) {
      const field = open.at(-1);
      switch (one.name) {
        case 'w:pPr': case 'w:rPr': case 'w:del': case 'w:moveFrom': case 'mc:Fallback': case 'w:drawing': case 'w:pict': case 'm:oMath': case 'm:oMathPara': break;
        case 'w:t': if (field === undefined || field.from !== undefined) { text += squeezed(textContent(one)); } break;
        case 'w:instrText': if (field !== undefined && field.from === undefined) { field.instruction += textContent(one); } break;
        case 'w:fldSimple': { const from = text.length; visit(one); close(one.attribs['w:instr'] ?? '', from); break; }
        case 'w:fldChar': {
          const type = one.attribs['w:fldCharType'];
          if (type === 'begin') { open.push({ instruction: '', from: undefined }); }
          if (type === 'separate' && field !== undefined) { field.from = text.length; }
          if (type === 'end' && field !== undefined) { open.pop(); close(field.instruction, field.from ?? text.length); }
          break;
        }
        default: visit(one);
      }
    }
  };
  visit(paragraph);
  return { text, links };
}

/** Where a field's words lead. */
function linkOf(instruction: string): string | undefined {
  const [name = '', ...rest] = instruction.match(/"[^"]*"|\S+/g) ?? [];
  const bare = (word: string | undefined) => word?.replace(/^"|"$/g, '').trim() ?? '';
  if (name.toUpperCase() === 'REF') { const mark = bare(rest[0]); return mark === '' || mark.startsWith('\\') ? undefined : `#${mark}`; }
  if (name.toUpperCase() !== 'CITATION') { return undefined; }
  // CITATION smith04 \p 3 \l 1033 \m lee10
  const cited: Array<{ key: string; pages: string }> = [{ key: bare(rest[0]), pages: '' }];
  for (let index = 1; index < rest.length; index += 1) {
    const last = cited.at(-1);
    if (rest[index] === '\\m') { cited.push({ key: bare(rest[index += 1]), pages: '' }); } else if (rest[index] === '\\p' && last !== undefined) { last.pages = bare(rest[index += 1]); }
  }
  const place = (pages: string) => (pages === '' ? '' : `, ${/^\d+$/.test(pages) ? 'p. ' : /^\d/.test(pages) ? 'pp. ' : ''}${pages}`);
  return cited.some(({ key }) => key === '') ? undefined : `${CITE}${cited.map(({ key, pages }) => `${key}${place(pages)}`).join('; ')}`;
}

/** The parts Word may keep sources in. */
export const isSourcePart = (path: string) => /^customXml\/item\d+\.xml$/i.test(path);

/** The sources a file keeps. */
export function readWordSources(parts: Unzipped, budget: Budget): Source[] {
  const found = new Map<string, Source>();
  for (const path of Object.keys(parts).filter(isSourcePart)) {
    // any program may keep a part of its own there: only the head of it is looked at
    if (!strFromU8((parts[path] ?? new Uint8Array()).subarray(0, 2_000)).includes('/bibliography')) { continue; }
    const root = kids(readXml(parts, path, budget)).find((one) => local(one) === 'Sources');
    for (const one of kids(root).filter((child) => local(child) === 'Source')) { const source = sourceOf(one); if (source !== undefined) { found.set(source.key, source); } }
  }
  return [...found.values()];
}

/** An element's name without its prefix (Word writes `b:Source`, others none). */
const local = (node: Element) => node.name.slice(node.name.indexOf(':') + 1);

/** An address that is only a DOI's, as the DOI. */
function webOf(url: string | undefined, doi: string | undefined): { url?: string | undefined; doi?: string | undefined } {
  const inUrl = /^https?:\/\/(?:dx\.)?doi\.org\/(.+)$/i.exec(url ?? '')?.[1];
  return inUrl === undefined ? { url, doi } : { doi: doi ?? inUrl };
}

function sourceOf(node: Element): Source | undefined {
  const fields = new Map(kids(node).map((one) => [local(one), one]));
  const text = (...names: string[]) => names.map((name) => { const one = fields.get(name); return one === undefined ? '' : textContent(one).replace(/\s+/g, ' ').trim(); }).find((value) => value !== '');
  const key = text('Tag')?.replace(/[;,\s]+/g, '-');
  if (key === undefined) { return undefined; }
  const people = kids(kids(fields.get('Author')).find((one) => ['Author', 'Artist', 'Editor', 'Inventor', 'Director'].includes(local(one))));
  const authors = people.flatMap((list): Author[] => {
    if (local(list) === 'Corporate') { return [{ name: textContent(list).trim() }]; }
    return kids(list).map((person): Author => {
      const part = (name: string) => kids(person).filter((one) => local(one) === name).map((one) => textContent(one).trim()).join(' ');
      const given = [part('First'), part('Middle')].filter((one) => one !== '').join(' ');
      return given === '' ? { name: part('Last') } : { family: part('Last'), given };
    });
  });
  const given = {
    title: text('Title'), year: text('Year'), in: text('JournalName', 'PeriodicalTitle', 'BookTitle', 'ConferenceName', 'InternetSiteTitle', 'PublicationTitle'), volume: text('Volume'), issue: text('Issue'),
    pages: text('Pages'), publisher: text('Publisher', 'Institution'), ...webOf(text('URL'), text('DOI')), note: text('Comments'),
  };
  return { key, authors, unknown: [], ...Object.fromEntries(Object.entries(given).filter(([, value]) => value !== undefined)) };
}
