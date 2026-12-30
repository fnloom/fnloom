/**
 * Block markdown: paragraphs, ATX headings, fenced code, block quotes, bullet, numbered and task lists (nested by
 * indent), GitHub tables and rules. Tolerant of text that is still streaming: a fence that hasn't closed yet is an
 * open code block holding everything after it.
 *
 * Text that streams in grows at its end, so `MarkdownParser` parses it again only from the last block that could
 * still change: the blocks before it are given back as the same objects, which lets the renderer skip them.
 */
import type { MdAlign, MdBlock, MdListItem } from './ast.ts';
import { parseInline } from './inline.ts';

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([^\s`]*)[^`]*$/;
const HEADING = /^ {0,3}(#{1,6})(?:\s+(.*?))?\s*#*\s*$/;
const RULE = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;
const QUOTE = /^ {0,3}> ?(.*)$/;
const LIST = /^( {0,3})([-*+]|\d{1,9}[.)])(\s+|$)(.*)$/;
const TABLE_DELIMITER = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
const TASK = /^\[([ xX])\]\s+/;
const LEVELS = [1, 2, 3, 4, 5, 6] as const;
/** A display formula's opening line: `$$`, maybe with the formula (and its closing `$$`) on the same line. */
const MATH = /^ {0,3}\$\$(.*)$/;
/** Where a display formula closes. */
const MATH_CLOSE = '$$';

const isBlank = (line: string): boolean => line.trim() === '';
const indentOf = (line: string): number => /^ */.exec(line)?.[0].length ?? 0;

/** Split a table row into its cells, honouring escaped pipes. */
function cells(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '');
  return trimmed.split(/(?<!\\)\|/).map((cell) => cell.trim().replace(/\\\|/g, '|'));
}

function alignOf(cell: string): MdAlign {
  const left = cell.startsWith(':');
  const right = cell.endsWith(':');
  return left && right ? 'center' : right ? 'right' : left ? 'left' : null;
}

/** Whether a line starts a block other than a paragraph (so it ends a paragraph above it). */
function startsBlock(line: string, next: string | undefined): boolean {
  return FENCE.test(line) || MATH.test(line) || HEADING.test(line) || RULE.test(line) || QUOTE.test(line) || LIST.test(line)
    || (line.includes('|') && next !== undefined && TABLE_DELIMITER.test(next) && next.includes('-'));
}

class BlockReader {
  #at = 0;
  readonly #lines: readonly string[];

  constructor(lines: readonly string[]) {
    this.#lines = lines;
  }

  /** The blocks, and the line each starts on (`starts`, when given). */
  read(starts?: number[]): MdBlock[] {
    const blocks: MdBlock[] = [];
    while (this.#at < this.#lines.length) {
      const line = this.#lines[this.#at] ?? '';
      if (isBlank(line)) { this.#at++; continue; }
      starts?.push(this.#at);
      blocks.push(this.#block(line));
    }
    return blocks;
  }

  #block(line: string): MdBlock {
    const fence = FENCE.exec(line);
    if (fence) {
      const code = this.#code(fence[1] ?? '```', fence[2] ?? '');
      return code.type === 'code' && code.lang === 'math' && !code.open ? { type: 'math', tex: code.text } : code;
    }
    const math = MATH.exec(line);
    if (math) { return this.#math(math[1] ?? ''); }
    const heading = HEADING.exec(line);
    if (heading) {
      this.#at++;
      return { type: 'heading', level: LEVELS[(heading[1]?.length ?? 1) - 1] ?? 6, children: parseInline(heading[2] ?? '') };
    }
    if (RULE.test(line)) { this.#at++; return { type: 'rule' }; }
    if (QUOTE.test(line)) { return this.#quote(); }
    if (LIST.test(line)) { return this.#list(); }
    const next = this.#lines[this.#at + 1];
    if (line.includes('|') && next !== undefined && TABLE_DELIMITER.test(next) && next.includes('-')) { return this.#table(); }
    return this.#paragraph();
  }

  #code(marker: string, lang: string): MdBlock {
    const fenceChar = marker[0] ?? '`';
    this.#at++;
    const body: string[] = [];
    while (this.#at < this.#lines.length) {
      const line = this.#lines[this.#at] ?? '';
      const close = new RegExp(`^ {0,3}\\${fenceChar}{${marker.length},}\\s*$`).test(line);
      this.#at++;
      if (close) { return { type: 'code', lang, text: body.join('\n'), open: false }; }
      body.push(line);
    }
    return { type: 'code', lang, text: body.join('\n'), open: true };
  }

  /** A display formula, to the closing `$$` (to the end while it hasn't closed yet, as text streams in). */
  #math(first: string): MdBlock {
    this.#at++;
    const closed = first.indexOf(MATH_CLOSE);
    if (closed >= 0) { return { type: 'math', tex: first.slice(0, closed).trim() }; }
    const body = [first];
    while (this.#at < this.#lines.length) {
      const line = this.#lines[this.#at] ?? '';
      this.#at++;
      const end = line.indexOf(MATH_CLOSE);
      if (end >= 0) { body.push(line.slice(0, end)); break; }
      body.push(line);
    }
    return { type: 'math', tex: body.join('\n').trim() };
  }

  #quote(): MdBlock {
    const inner: string[] = [];
    while (this.#at < this.#lines.length) {
      const line = this.#lines[this.#at] ?? '';
      const quoted = QUOTE.exec(line);
      if (quoted) { inner.push(quoted[1] ?? ''); this.#at++; continue; }
      // a lazy continuation line of a quoted paragraph
      if (!isBlank(line) && inner.length > 0 && !isBlank(inner.at(-1) ?? '') && !startsBlock(line, this.#lines[this.#at + 1])) { inner.push(line); this.#at++; continue; }
      break;
    }
    return { type: 'quote', children: new BlockReader(inner).read() };
  }

  #list(): MdBlock {
    const first = LIST.exec(this.#lines[this.#at] ?? '');
    const ordered = /\d/.test(first?.[2] ?? '');
    const start = ordered ? Number.parseInt(first?.[2] ?? '1', 10) : 1;
    const items: MdListItem[] = [];
    while (this.#at < this.#lines.length) {
      const line = this.#lines[this.#at] ?? '';
      const marker = LIST.exec(line);
      if (!marker || /\d/.test(marker[2] ?? '') !== ordered) { break; }
      const width = (marker[1] ?? '').length + (marker[2] ?? '').length + Math.min((marker[3] ?? ' ').length || 1, 4);
      const body = [marker[4] ?? ''];
      this.#at++;
      while (this.#at < this.#lines.length) {
        const next = this.#lines[this.#at] ?? '';
        if (isBlank(next)) {
          const after = this.#lines[this.#at + 1];
          if (after !== undefined && indentOf(after) >= width) { body.push(''); this.#at++; continue; }
          break;
        }
        if (indentOf(next) >= width) { body.push(next.slice(width)); this.#at++; continue; }
        if (LIST.test(next) || startsBlock(next, this.#lines[this.#at + 1])) { break; }
        body.push(next.trimStart());
        this.#at++;
      }
      const task = TASK.exec(body[0] ?? '');
      if (task) { body[0] = (body[0] ?? '').slice(task[0].length); }
      items.push({ checked: task ? task[1] !== ' ' : undefined, children: new BlockReader(body).read() });
      // a blank line between items keeps the list going
      if (isBlank(this.#lines[this.#at] ?? 'x') && LIST.test(this.#lines[this.#at + 1] ?? '')) { this.#at++; }
    }
    return { type: 'list', ordered, start, items };
  }

  #table(): MdBlock {
    const head = cells(this.#lines[this.#at] ?? '');
    const align = cells(this.#lines[this.#at + 1] ?? '').map(alignOf);
    this.#at += 2;
    const rows: string[][] = [];
    while (this.#at < this.#lines.length) {
      const line = this.#lines[this.#at] ?? '';
      if (isBlank(line) || !line.includes('|')) { break; }
      rows.push(cells(line));
      this.#at++;
    }
    const width = head.length;
    const fit = (row: readonly string[]): string[] => Array.from({ length: width }, (_, i) => row[i] ?? '');
    return { type: 'table', align: Array.from({ length: width }, (_, i) => align[i] ?? null), head: head.map(parseInline), rows: rows.map((row) => fit(row).map(parseInline)) };
  }

  #paragraph(): MdBlock {
    const text: string[] = [];
    while (this.#at < this.#lines.length) {
      const line = this.#lines[this.#at] ?? '';
      if (isBlank(line) || (text.length > 0 && startsBlock(line, this.#lines[this.#at + 1]))) { break; }
      text.push(text.length === 0 ? line.trimStart() : line);
      this.#at++;
    }
    return { type: 'paragraph', children: parseInline(text.join('\n').trimEnd()) };
  }
}

/** Line ends as `\n` and tabs as four spaces, as the parser reads text. */
const normalized = (source: string): string => source.replace(/\r\n?/g, '\n').replace(/\t/g, '    ');

/** Parse a markdown document into blocks. */
export function parseMarkdown(source: string): MdBlock[] {
  return new BlockReader(normalized(source).split('\n')).read();
}

/**
 * Parses text that grows at its end (an answer streaming in) without parsing it all again each time. A block is
 * settled once the lines that decide where it ends are whole and can't change: every rule that ends a block looks at
 * most at the line after the next block's first, so blocks before a block whose first line and the line after it are
 * whole (ended by a line break) end where they did. Those are kept, and the text is read again from that block on.
 * Text that doesn't start with what was settled (an edit, another message) is parsed from the start.
 */
export class MarkdownParser {
  /** The text the settled blocks came from, to its last settled line break. */
  #settledText = '';
  #settled: readonly MdBlock[] = [];
  #last: { readonly source: string; readonly blocks: MdBlock[] } | undefined;

  /** The blocks of `source`; the settled ones are the same objects as the last time. */
  parse(source: string): MdBlock[] {
    if (this.#last?.source === source) { return this.#last.blocks; }
    const text = normalized(source);
    if (!text.startsWith(this.#settledText)) {
      this.#settledText = '';
      this.#settled = [];
    }
    const lines = text.slice(this.#settledText.length).split('\n');
    const starts: number[] = [];
    const fresh = new BlockReader(lines).read(starts);
    const blocks = [...this.#settled, ...fresh];
    // lines before the last are whole; settle the blocks before the last one whose first line and the next are whole
    const whole = lines.length - 1;
    let keep = 0;
    while (keep < starts.length && (starts[keep] ?? 0) + 1 < whole) { keep++; }
    keep = Math.max(0, keep - 1);
    if (keep > 0) {
      const line = starts[keep] ?? 0;
      let offset = 0;
      for (let i = 0; i < line; i++) { offset += (lines[i] ?? '').length + 1; }
      this.#settledText += text.slice(this.#settledText.length, this.#settledText.length + offset);
      this.#settled = blocks.slice(0, this.#settled.length + keep);
    }
    this.#last = { source, blocks };
    return blocks;
  }
}
