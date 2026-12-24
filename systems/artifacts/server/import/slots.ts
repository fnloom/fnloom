/**
 * A file's slots, for one that becomes a template: its merge fields, the `{{…}}` written in its text, and pictures whose
 * alt text is a slot (`{{logo}}`). They are held aside as marks (`marks.ts`) while the tree is written, so nothing
 * escapes or parts them, and put back in the source; a repeat written in a table's row, the only place Word has for it,
 * goes on the lines around the row where our tables take it.
 */
import type { Json } from '@fnloom/core';
import { isJsonObject } from '@fnloom/core';
import { detectSlots } from '../../shared/slot-detect.ts';
import { own } from '../../shared/slots.ts';
import { Marks, TAG, unmarked } from '../marks.ts';
import { slotName, tagOf } from '../merge-fields.ts';
import type { Block, ImportContent, ImportTree, Inline, RunningLine } from './tree.ts';
import type { ImportedSlots, TreeOf, WriteOptions, WrittenImport } from './writer.ts';

/** Word types curly quotes and odd spaces; a slot is written with plain ones. */
const plainTag = (tag: string): string => tag.replace(/[“”„«»]/g, '"').replace(/[‘’]/g, '\'').replace(/\s+/g, ' ');
/** A tag as Word may have it. */
const LOOSE = /\{\{[^{}]{1,200}\}\}/g;

class SlotTaker {
  readonly marks = new Marks();
  readonly pictures = new Map<string, string>();
  readonly names: Record<string, string> = {};
  readonly #slots = new Map<string, string>();
  readonly #held = new Map<string, string>();

  /** A tag's mark, the same each time it is written, so what a deck repeats on every slide still reads as the same. */
  hold(tag: string): string {
    const known = this.#held.get(tag);
    if (known !== undefined) { return known; }
    const mark = this.marks.hold(tag);
    this.#held.set(tag, mark);
    return mark;
  }

  /** The slot a merge field is, one name each. */
  field(name: string): string {
    const known = this.#slots.get(name);
    if (known !== undefined) { return known; }
    const base = slotName(name);
    let slot = base;
    const taken = new Set(this.#slots.values());
    for (let count = 2; taken.has(slot); count += 1) { slot = `${base}_${String(count)}`; }
    this.#slots.set(name, slot);
    if (slot !== name) { this.names[slot] = name; }
    return slot;
  }

  /** Text with its tags held aside. */
  text(text: string): string {
    return unmarked(text).replace(LOOSE, (found) => {
      const tag = plainTag(found);
      return tag.replace(TAG, '') === '' ? this.hold(tag) : found;
    });
  }

  inlines(inlines: readonly Inline[]): Inline[] {
    return whole(inlines).map((one): Inline => {
      if (one.kind === 'text') { return { ...one, text: this.text(one.text) }; }
      if (one.kind === 'field' && one.field === 'merge') { return { kind: 'text', text: this.hold(tagOf(this.field(one.name), one.format)), ...(one.look === undefined ? {} : { look: one.look }) }; }
      const slot = one.kind === 'picture' ? pictureSlot(one.alt) : undefined;
      if (one.kind !== 'picture' || slot === undefined) { return one; }
      // the picture there is only holds the slot's place
      this.pictures.set(one.picture, slot);
      const { alt: _alt, ...rest } = one;
      return rest;
    });
  }

  blocks(blocks: readonly Block[]): Block[] {
    return blocks.map((block): Block => {
      switch (block.kind) {
        case 'heading': case 'paragraph': return { ...block, inlines: this.inlines(block.inlines) };
        case 'list': return { ...block, items: block.items.map((item) => ({ ...item, blocks: this.blocks(item.blocks) })) };
        case 'table': return { ...block, rows: block.rows.map((row) => row.map((cell) => ({ ...cell, blocks: this.blocks(cell.blocks) }))) };
        case 'callout': case 'box': return { ...block, blocks: this.blocks(block.blocks) };
        case 'chart': case 'code': case 'math': case 'rule': case 'scan': case 'page-break': case 'section': return block;
      }
    });
  }

  content(content: ImportContent): ImportContent {
    if (content.kind === 'sheet') { return content; }
    return content.kind === 'document' ? { kind: 'document', blocks: this.blocks(content.blocks) }
      : { kind: 'deck', slides: content.slides.map((slide) => ({ ...slide, blocks: slide.blocks.map((one) => ({ ...one, block: this.blocks([one.block])[0] ?? one.block })), notes: this.blocks(slide.notes) })) };
  }

  /** A header or footer, whose merge fields are still their names in «». */
  running(line: RunningLine, fields: Readonly<Record<string, string>>): RunningLine {
    const side = (text: string | undefined) => text === undefined ? undefined : this.text(text).replace(/«\s*([^«»]+?)\s*»/g, (found, name: string) => {
      const format = Object.hasOwn(fields, name) ? fields[name] : undefined;
      return format === undefined ? found : this.hold(tagOf(this.field(name), format === '' ? undefined : format));
    });
    const [left, center, right] = [side(line.left), side(line.center), side(line.right)];
    return { ...(left === undefined ? {} : { left }), ...(center === undefined ? {} : { center }), ...(right === undefined ? {} : { right }) };
  }
}

/** The slot a picture's alt text is. */
function pictureSlot(alt: string | undefined): string | undefined {
  return /^\s*\{\{\s*([A-Za-z_][\w-]*)\s*\}\}\s*$/.exec(alt ?? '')?.[1];
}

/** Runs with a tag that is parted over several of them, joined: the tag looks as it starts. */
function whole(inlines: readonly Inline[]): Inline[] {
  const out: Inline[] = [];
  for (const one of inlines) {
    const last = out.at(-1);
    // a brace may be parted from its twin too
    if (one.kind === 'text' && last?.kind === 'text' && /(?:\{\{[^{}]*\}?|(?<!\{)\{)$/.test(last.text) && last.text.length < 5_000) {
      const end = /^[^{}]*\}\}|^[^{}]*\}$|^\}|^\{/.exec(one.text)?.[0] ?? (/^[^{}]*$/.test(one.text) ? one.text : undefined);
      if (end !== undefined) {
        out[out.length - 1] = { ...last, text: `${last.text}${end}` };
        if (end.length < one.text.length) { out.push({ ...one, text: one.text.slice(end.length) }); }
        continue;
      }
    }
    out.push(one);
  }
  return out;
}

/** Repeats and conditions written in a table's cells, on lines of their own around their rows. */
export function blocksAroundRows(source: string): string {
  const OPENS = /^\|\s*(\{\{#(?:each|if)\s[^{}]*\}\})\s*(?=[^\s|])/;
  const CLOSES = /(?<=[^\s|])\s*(\{\{\/(?:each|if)\}\})\s*\|$/;
  /** A row with nothing but one tag. */
  const ALONE = /^\|\s*(\{\{(?:#(?:each|if)\s[^{}]*|\/(?:each|if)|else)\}\})[\s|]*\|$/;
  return source.split('\n').flatMap((line) => {
    if (!line.startsWith('|') || !line.includes('{{')) { return [line]; }
    const alone = ALONE.exec(line)?.[1];
    if (alone !== undefined) { return [alone]; }
    const [open, close] = [OPENS.exec(line), CLOSES.exec(line)];
    // a tag whose pair is in the same cell row, but not at its ends, belongs in the cell
    const opens = open !== null && (close !== null || !/\{\{\/(?:each|if)\}\}/.test(line)) ? open[1] : undefined;
    const closes = close !== null && (open !== null || !/\{\{#(?:each|if)\s/.test(line)) ? close[1] : undefined;
    const row = line.replace(opens === undefined ? /^$/ : OPENS, '| ').replace(closes === undefined ? /^$/ : CLOSES, ' |');
    return [...(opens === undefined ? [] : [opens]), row, ...(closes === undefined ? [] : [closes])];
  }).join('\n');
}

/** Write a tree as a template's source: its slots in it, and what the file said of them. */
export function writeWithSlots<Kind extends ImportContent['kind']>(tree: TreeOf<Kind>, options: WriteOptions, write: (tree: TreeOf<Kind>, options: WriteOptions) => WrittenImport): WrittenImport {
  const taker = new SlotTaker();
  const { header, footer, mergeFields = {} } = tree.look;
  const taken: ImportTree = {
    ...tree, content: taker.content(tree.content), notes: tree.notes.map((note) => ({ ...note, blocks: taker.blocks(note.blocks) })),
    ...(tree.title === undefined ? {} : { title: taker.text(tree.title) }),
    look: { ...tree.look, ...(header === undefined ? {} : { header: taker.running(header, mergeFields) }), ...(footer === undefined ? {} : { footer: taker.running(footer, mergeFields) }) },
  };
  const { marks, pictures } = taker;
  const logo = pictureSlot(tree.look.logo?.slot);
  if (logo !== undefined && tree.look.logo !== undefined) { pictures.set(tree.look.logo.picture, logo); }
  const picture = new Map([...pictures].map(([id, slot]) => [id, marks.hold(`{{${slot}}}`)]));
  if (!isContent(taken, tree.content.kind)) { throw new Error('A tree keeps its kind.'); }
  const written = write(taken, { ...options, pictureUri: (id) => picture.get(id) ?? options.pictureUri(id) });
  // a picture's own Markdown goes, since filling the slot writes it; on a slide it may say where the picture stands
  const source = marks.backInSource(written.source.replace(tree.content.kind === 'deck' ? /!\[\s*\]\((\uE010\d+\uE011)(?:\s"[^"]*")?\)/g : /!\[[^\]]*\]\((\uE010\d+\uE011)(?:\s"[^"]*")?\)/g, '$1'));
  return {
    ...written, source: blocksAroundRows(source), slots: { pictures: [...new Set(pictures.values())], names: taker.names },
    ...(written.title === undefined ? {} : { title: marks.back(written.title) }),
  };
}

function isContent<Kind extends ImportContent['kind']>(tree: ImportTree, kind: Kind): tree is TreeOf<Kind> {
  return tree.content.kind === kind;
}

/** The slots a template from a file declares: found in its source, with what the file said of them. */
export function importedSlots(texts: string, said: ImportedSlots | undefined): Json | undefined {
  const found = detectSlots(texts, undefined);
  const props = own(found, 'props');
  if (said === undefined || !isJsonObject(props)) { return found; }
  return { name: 'obj', props: Object.fromEntries(Object.entries(props).map(([name, prop]): [string, Json] => {
    const label = Object.hasOwn(said.names, name) ? said.names[name] : undefined;
    return [name, { ...(label === undefined ? {} : { docs: label }), type: said.pictures.includes(name) ? { name: 'artifacts/Picture' } : own(prop, 'type') ?? { name: 'text' } }];
  })) };
}
