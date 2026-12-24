/**
 * Office's own template files (.dotx, .potx, .xltx): the file its writer makes, said to be a template, so Office opens
 * a new unsaved copy of it. A template's slots go with it: in Word each one that stands for one value is a real merge
 * field, which Mailings fills; the rest (repeats and conditions, which a merge has no word for, and every slot in
 * PowerPoint and Excel) is its text, `{{name}}`. A picture's slot is a grey box with `{{logo}}` as its alt text. So a
 * file that is imported again has the slots it left with. Slots are held aside as marks (`marks.ts`) while the file is
 * written, and put in its parts after.
 */
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { fillText } from '../shared/slot-fill.ts';
import { readSlots, sampleOf, slotTypes, words, type SlotType, type SlotUse } from '../shared/slots.ts';
import type { OfficeTemplate, TemplateValue } from '../shared/types.ts';
import { MARK, Marks, TAG } from './marks.ts';
import { mergeInstruction, slotName } from './merge-fields.ts';

/** How a picture's slot is asked for while the file is written. */
const PICTURE = 'slot:';
/** Whether a picture's address is a slot's, and the mark in it. */
export function slotPicture(address: string): string | undefined {
  return address.startsWith(PICTURE) ? address.slice(PICTURE.length) : undefined;
}

/** A Word field: how it is written, and the name shown in it. */
interface Field { readonly instruction: string; readonly name: string }

const xml = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** A template's source with its slots held aside. */
export interface HeldSlots {
  readonly source: string;
  /** Other text of the file (its title) with its slots held aside. */
  text(text: string): string;
  /** The picture that holds a slot's place, for the address of one. */
  picture(address: string): { bytes: Uint8Array; mime: string } | undefined;
  /** A part of the file with its slots back: merge fields where a run of Word's text has one, else their text. */
  back(part: string, word: boolean): string;
}

/** Hold a document's or deck's slots aside. */
export function heldSlots(source: string, template: TemplateValue): HeldSlots {
  const { root } = slotTypes(template.slots);
  const marks = new Marks();
  const fields = new Map<string, Field>();
  const names = new Map<string, string>();
  /** A field's name, one for each slot. */
  const nameOf = (path: string): string => {
    const known = names.get(path);
    if (known !== undefined) { return known; }
    const base = slotName(path.replaceAll('.', '_'));
    const taken = new Set(names.values());
    let name = base;
    for (let count = 2; taken.has(name); count += 1) { name = `${base}_${String(count)}`; }
    names.set(path, name);
    return name;
  };
  const useOf = (tag: string): SlotUse | undefined => {
    const [node] = readSlots(tag, [{ type: root, path: '' }]).nodes;
    return node?.kind === 'slot' ? node.use : undefined;
  };
  /** Tags as marks, each a field where it stands for one value. */
  const hold = (text: string): string => {
    let depth = 0;
    return text.replace(TAG, (tag: string) => {
      const mark = marks.hold(tag);
      if (/^\{\{\s*#each/.test(tag)) { depth += 1; }
      if (/^\{\{\s*\/each/.test(tag)) { depth -= 1; }
      const use = depth > 0 ? undefined : useOf(tag);
      if (use === undefined || use.type.kind === 'obj' || (use.type.kind === 'list' && use.type.item?.kind === 'obj')) { return mark; }
      if (use.type.kind === 'image') { return `![${mark}](${PICTURE}${mark})`; }
      const name = nameOf(use.path);
      fields.set(String(marks.tags.length - 1), { instruction: mergeInstruction(name, use), name });
      return mark;
    });
  };
  const written = fencesApart(source, (text) => aside(hold(text)), (text) => sampledFence(text, root, template));
  return {
    // in an address or a line of front matter a picture's slot is only its address
    source: written.replace(/(!\[)[^\]\uE010]*(\]\(\s*)!\[(\uE010\d+\uE011)\]\((slot:\uE010\d+\uE011)\)/g, '$1$3$2$4').replace(/^(logo:\s*)["']?!\[\uE010\d+\uE011\]\((slot:\uE010\d+\uE011)\)["']?/m, '$1"$2"'),
    text: hold,
    picture(address) {
      const mark = slotPicture(address);
      return mark === undefined ? undefined : { bytes: strToU8(placeholder(words(/([\w-]+)\s*\}\}/.exec(marks.back(mark))?.[1] ?? 'Picture'))), mime: 'image/svg+xml' };
    },
    back(part, word) {
      const run = /<w:r>(<w:rPr>(?:(?!<\/w:rPr>)[\s\S])*<\/w:rPr>)?<w:t(?:\s[^>]*)?>([^<]*\uE010\d+\uE011[^<]*)<\/w:t><\/w:r>/g;
      const fielded = !word ? part : part.replace(run, (_run, look: string | undefined, text: string) => runs(look ?? '', text));
      return fielded.replace(MARK, (_mark, index: string) => xml(marks.tag(index)));
    },
  };
  /** A run of Word's text parted at its fields. */
  function runs(look: string, text: string): string {
    const plain = (piece: string) => (piece === '' ? '' : `<w:r>${look}<w:t xml:space="preserve">${piece}</w:t></w:r>`);
    let out = '';
    let at = 0;
    for (const match of text.matchAll(MARK)) {
      const field = fields.get(match[1] ?? '');
      if (field === undefined) { continue; }
      const char = (type: string) => `<w:r>${look}<w:fldChar w:fldCharType="${type}"/></w:r>`;
      out += `${plain(text.slice(at, match.index))}${char('begin')}<w:r>${look}<w:instrText xml:space="preserve"> ${xml(field.instruction)} </w:instrText></w:r>${char('separate')}<w:r>${look}<w:t xml:space="preserve">«${xml(field.name)}»</w:t></w:r>${char('end')}`;
      at = match.index + match[0].length;
    }
    return `${out}${plain(text.slice(at))}`;
  }
}

/** A repeat's or condition's tag that stands alone on its line is a paragraph of its own, but between a table's rows. */
function aside(text: string): string {
  const lines = text.split('\n');
  const front = lines[0] === '---' ? lines.indexOf('---', 1) : -1;
  return lines.flatMap((line, index) => {
    const alone = index > front && /^\s*\uE010\d+\uE011\s*$/.test(line) && !(lines[index - 1] ?? '').startsWith('|') && !(lines[index + 1] ?? '').startsWith('|');
    return alone ? ['', line, ''] : [line];
  }).join('\n');
}

/** A source with what is in its fences written one way, and the rest another. */
function fencesApart(source: string, prose: (text: string) => string, fence: (text: string) => string): string {
  const parts: Array<{ fenced: boolean; lines: string[] }> = [{ fenced: false, lines: [] }];
  let open = '';
  for (const line of source.split('\n')) {
    const mark = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    const starts = open === '' && mark !== undefined;
    if (starts) { open = mark; parts.push({ fenced: true, lines: [] }); }
    parts.at(-1)?.lines.push(line);
    if (!starts && open !== '' && mark?.startsWith(open) === true && line.trim() === mark) { open = ''; parts.push({ fenced: false, lines: [] }); }
  }
  return parts.map(({ fenced, lines }) => (fenced ? fence(lines.join('\n')) : prose(lines.join('\n')))).join('\n').replace(/\n$/, (end) => (source.endsWith('\n') ? end : ''));
}

/** A diagram or widget can't be drawn with slots in it: it is drawn with the template's sample values. */
function sampledFence(text: string, root: SlotType, template: TemplateValue): string {
  return text.includes('{{') ? fillText('document', text, root, sampleOf(root, '', template.preview)).source : text;
}

/** The box that holds a picture's place. */
export function placeholder(name: string): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180" viewBox="0 0 320 180"><rect width="320" height="180" fill="#f1f5f9"/><rect x="7" y="7" width="306" height="166" rx="6" fill="none" stroke="#94a3b8" stroke-width="2" stroke-dasharray="8 6"/><text x="160" y="98" font-family="Inter" font-size="22" text-anchor="middle" fill="#475569">${xml(name.slice(0, 24))}</text></svg>`;
}

/** What the main part of each file is said to be. */
const MAIN: Readonly<Record<OfficeTemplate, readonly [string, string]>> = {
  dotx: ['wordprocessingml.document.main+xml', 'wordprocessingml.template.main+xml'],
  potx: ['presentationml.presentation.main+xml', 'presentationml.template.main+xml'],
  xltx: ['spreadsheetml.sheet.main+xml', 'spreadsheetml.template.main+xml'],
};

/** A Word, PowerPoint or Excel file as a template of its program, with the slots held aside put back. */
export function templateFile(bytes: Uint8Array, format: OfficeTemplate, held: HeldSlots | undefined): Uint8Array {
  const files = unzipSync(bytes);
  for (const [name, part] of Object.entries(files)) {
    if (!/\.(?:xml|rels)$/.test(name)) { continue; }
    const before = strFromU8(part);
    let after = held?.back(before, /^word\/(?:document|header\d*|footer\d*|footnotes)\.xml$/.test(name)) ?? before;
    if (name === '[Content_Types].xml') { after = after.replace(MAIN[format][0], MAIN[format][1]); }
    if (after !== before) { files[name] = strToU8(after); }
  }
  return zipSync(files, { level: 6 });
}
