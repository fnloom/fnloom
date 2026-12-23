/**
 * A template's text filled with values, for the kinds written as text: documents and decks (Markdown), pages (HTML) and
 * diagrams (Mermaid). Each value is escaped for the exact place it lands, worked out from the template's own text
 * alone (values are put in after), so no value can change what is around it:
 *
 * - **Markdown**: as plain text, unless the slot's type is Markdown; front matter as a quoted YAML value; in a fence as a
 *   Mermaid label, a JSON value or code; in a link or picture as a safe address; in a directive's `{…}` as a quoted
 *   attribute; in an HTML comment (a deck's directives) with nothing that ends it. A picture slot on its own is a picture.
 * - **HTML**: as text, or an attribute's value (a script address is dropped); in a `<script>`, only JSON slots, only where
 *   a value may stand; in CSS, only plain words, numbers and colours; never in a tag's or attribute's name, an `on…`
 *   attribute or `srcdoc`.
 * - **Mermaid**: as a quoted label where a slot is the whole label, else with Mermaid's own `#…;` codes.
 */
import type { Json } from '@fnloom/core';
import type { ArtifactKind, Problem } from './types.ts';
import { expand, lineOf, readSlots, slotTypes, textOf, withDefaults, words, type ReadSlots, type Segment, type SlotType, type SlotUse } from './slots.ts';

/** The kinds written as text (a sheet is filled cell by cell, `server/sheet/slots.ts`). */
export type TextKind = Exclude<ArtifactKind, 'sheet'>;

/** A template filled: the new source, the slots still open, and what couldn't be put where it was asked. */
export interface Filled {
  readonly source: string;
  readonly unfilled: string[];
  readonly problems: Problem[];
}

/** A value waiting for its place in the text. */
interface Held {
  readonly use: SlotUse;
  readonly value: Json | undefined;
}

/** Marks a held value's place while the text around it is read; the two characters are Unicode's private ones. */
const MARK = /\uE000(\d+)\uE001/g;

/** What writes one held value, given the text before and after it on its line. */
type Write = (held: Held, before: string, after: string) => string;

/** A line (or any text) with each held value written. */
function put(text: string, held: readonly Held[], write: Write): string {
  return text.replace(MARK, (_mark, index: string, at: number) => {
    const one = held[Number(index)];
    return one === undefined ? '' : write(one, text.slice(0, at), text.slice(at + index.length + 2));
  });
}

const oneLine = (text: string): string => text.replace(/\s*[\r\n]+\s*/g, ' ');

// ─── Addresses ───

/** An address with control characters and spaces that hide a scheme taken out, or '' when it could run a script. */
export function safeUrl(text: string): string {
  // eslint-disable-next-line no-control-regex -- control characters are exactly what hides a scheme from a reader
  const url = text.replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u2028\u2029\uFEFF]/g, '').trim();
  const scheme = /^([a-z][a-z0-9+.-]*)\s*:/i.exec(url)?.[1]?.toLowerCase();
  if (scheme === undefined) { return url; }
  if (scheme === 'data') { return /^data:image\/(?:png|jpeg|gif|webp|svg\+xml)[;,]/i.test(url) ? url : ''; }
  if (scheme === 'mailto' || scheme === 'tel' || scheme === 'images') { return url; }
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(url) && !/script|^blob$|^filesystem$/.test(scheme) ? url : '';
}

/** A value further into an address: it can't give the address its scheme. */
function urlPart(text: string): string {
  return Array.from(text, (char) => (/[A-Za-z0-9/?&=._~-]/.test(char) ? char : /[\uD800-\uDFFF]/.test(char) && char.length === 1 ? '' : encodeURIComponent(char))).join('');
}

/** An address inside Markdown's `(…)` or `<…>`; only a value that `starts` it may choose its scheme. */
function markdownUrl(text: string, starts = true): string {
  return (starts ? safeUrl(text) : urlPart(text)).replace(/[\s()<>\\|[\]"'`{}]/g, (char) => (char === '\'' ? '%27' : char === '(' ? '%28' : char === ')' ? '%29' : encodeURIComponent(char)));
}

// ─── Markdown ───

/** One line of plain text as Markdown shows it, with nothing read as markup. */
export function escapeMarkdown(line: string): string {
  return line
    .replace(/[\\`*_[\]<>|~${}&]/g, '\\$&')
    // a directive's colon (`:ref`, `:::note`), not the one of an address or a time
    .replace(/:(?=[A-Za-z:])/g, '\\:')
    // what starts a block only at a line's start: a heading, a list, a rule, a setext underline
    .replace(/^(\s*)([#+=-])/, '$1\\$2')
    .replace(/^(\s*\d+)([.)])/, '$1\\$2');
}

/** Plain text over many lines as Markdown: each line escaped, line breaks kept, an empty line a new paragraph. */
function markdownBlock(text: string): string {
  const lines = text.replace(/\r\n?/g, '\n').trim().split('\n').map((line) => escapeMarkdown(line.trim()));
  return lines.map((line, index) => (line !== '' && (lines[index + 1] ?? '') !== '' ? `${line}\\` : line)).join('\n');
}

/** A Markdown value on its own lines; in a deck it can't start a slide or set a directive. */
function rawMarkdown(text: string, deck: boolean): string {
  const clean = text.replace(/\r\n?/g, '\n').trim();
  return deck ? clean.replace(/^\s*---+\s*$/gm, '***').replace(/<!--/g, '\\<!--') : clean;
}

/** A directive's attribute value: bare in quotes, else quoted when it needs to be. */
function attributeValue(text: string, quoted: boolean): string {
  const clean = oneLine(text).replace(/"/g, '\'').replace(/[{}]/g, '');
  return quoted || /^[\w.%#-]+$/.test(clean) ? clean : `"${clean}"`;
}

/** A line of front matter with its values: the whole value quoted when a slot is part of it. */
function yamlLine(line: string, held: readonly Held[]): string {
  const [, head = '', rest = ''] = /^(\s*(?:-\s+)?(?:[\w-]+\s*:\s*|-\s+)?)([\s\S]*)$/.exec(line) ?? [];
  const only = /^\uE000(\d+)\uE001\s*$/.exec(rest);
  const one = only === null ? undefined : held[Number(only[1])];
  if (one !== undefined && (one.value === undefined || ((typeof one.value === 'number' || typeof one.value === 'boolean') && one.use.format === undefined && one.use.type.kind !== 'money'))) {
    return `${head}${one.value === undefined ? '' : String(one.value)}`;
  }
  const whole = (write: Write): string => put(rest, held, write);
  if (rest.startsWith('"')) { return `${head}${whole((each) => JSON.stringify(oneLine(textOf(each.use, each.value))).slice(1, -1))}`; }
  if (rest.startsWith('\'')) { return `${head}${whole((each) => oneLine(textOf(each.use, each.value)).replace(/'/g, '\'\''))}`; }
  return `${put(head, held, () => '')}${JSON.stringify(whole((each) => oneLine(textOf(each.use, each.value))).trim())}`;
}

/** A value in a fence of JSON (a widget): bare JSON, or the inside of a string when it is already in quotes. */
function jsonValue(held: Held, before: string): string {
  const quoted = (before.replace(/\\./g, '').match(/"/g)?.length ?? 0) % 2 === 1;
  if (quoted) { return JSON.stringify(textOf(held.use, held.value)).slice(1, -1); }
  return JSON.stringify(held.use.format === undefined || held.use.format === 'json' ? held.value ?? null : textOf(held.use, held.value));
}

/** Where a value in a line of prose lands, and how it is written there. */
function proseValue(held: Held, before: string, after: string, alone: boolean, deck: boolean): string {
  const text = textOf(held.use, held.value);
  if (/\{[^{}]*=\s*"?[^"{}]*$/.test(before)) { return attributeValue(text, /="[^"]*$/.test(before)); }
  if ((before.match(/`/g)?.length ?? 0) % 2 === 1) { return oneLine(text).replace(/`/g, '\''); }
  const address = /\]\(\s*<?([^()\s]*)$/.exec(before)?.[1] ?? /^\s*\[[^\]]+\]:\s*<?(\S*)$/.exec(before)?.[1] ?? (before.endsWith('<') && after.startsWith('>') ? '' : undefined);
  if (address !== undefined) { return /^\s*:/.test(after) ? '' : markdownUrl(text, address === ''); }
  if (text === '') { return ''; }
  if (held.use.type.kind === 'image') { return `![${escapeMarkdown(words(held.use.names.at(-1) ?? 'picture'))}](${markdownUrl(text)})`; }
  if (held.use.type.kind === 'markdown') { return alone ? rawMarkdown(text, deck) : rawMarkdown(oneLine(text), deck).replace(/\|/g, '\\|'); }
  return alone ? markdownBlock(text) : escapeMarkdown(oneLine(text).trim());
}

/** A document or deck with its values put in. */
function writeMarkdown(text: string, held: readonly Held[], deck: boolean): string {
  const lines = text.split('\n');
  const out: string[] = [];
  let front = /^---\s*$/.test(lines[0] ?? '');
  let fence = '';
  let lang = '';
  let comment = false;
  for (const [index, line] of lines.entries()) {
    if (front) {
      if (index > 0 && /^(?:---|\.\.\.)\s*$/.test(line)) { front = false; }
      out.push(line.includes('\uE000') ? yamlLine(line, held) : line);
      continue;
    }
    const mark = /^[\s>]*(?:[-*+]\s+|\d+[.)]\s+)?(`{3,}|~{3,})\s*([\w-]*)/.exec(line);
    if (mark !== null && !comment) {
      const marker = mark[1] ?? '';
      if (fence === '') {
        fence = marker;
        lang = (mark[2] ?? '').toLowerCase();
        out.push(put(line, held, (each) => textOf(each.use, each.value).replace(/[^\w-]/g, '')));
        continue;
      }
      if (marker.startsWith(fence) && line.replace(/[\s>]*/, '').slice(marker.length).trim() === '') { fence = ''; out.push(line); continue; }
    }
    if (fence !== '') {
      out.push(lang === 'mermaid' ? diagramLine(line, held)
        : put(line, held, (each, before) => (lang === 'widget' || lang === 'json' ? jsonValue(each, before) : textOf(each.use, each.value).replace(/(`|~)(?=\1\1)/g, '$1 '))));
      continue;
    }
    const alone = /^\s*\uE000\d+\uE001\s*$/.test(line);
    const start = comment;
    out.push(put(line, held, (each, before, after) => {
      const open = before.lastIndexOf('<!--');
      const close = before.lastIndexOf('-->');
      // a comment's text ends at the first -->, so a value can't hold one
      if (open > close || (start && close < 0)) { return oneLine(textOf(each.use, each.value)).replace(/--+/g, '-').replace(/[<>]/g, ''); }
      return proseValue(each, before, after, alone, deck);
    }));
    const opened = line.lastIndexOf('<!--');
    const closed = line.lastIndexOf('-->');
    comment = opened > closed || (comment && closed < 0);
  }
  // a repeat that ends on a --- line leaves an empty slide at the end
  return deck ? ownSlideIds(out.join('\n').replace(/\n---\s*(?:<!--\s*slide\s*:[^>]*-->\s*)?$/, '\n')) : out.join('\n');
}

/** A repeated slide keeps the id its template slide has on the first one only; the others get -2, -3… */
function ownSlideIds(source: string): string {
  const seen = new Set<string>();
  return source.replace(/(<!--\s*slide\s*:\s*)([a-z0-9-]+)(\s*-->)/g, (_whole, head: string, id: string, tail: string) => {
    let next = id;
    for (let n = 2; seen.has(next); n += 1) { next = `${id}-${String(n)}`; }
    seen.add(next);
    return `${head}${next}${tail}`;
  });
}

// ─── Mermaid ───

/** Mermaid's code for a character. */
const code = (char: string): string => `#${String(char.codePointAt(0) ?? 32)};`;

/** A line of a diagram with its values: quoted labels, or codes for what Mermaid would read. */
function diagramLine(line: string, held: readonly Held[]): string {
  const setup = line.trimStart().startsWith('%%{');
  return put(line, held, (each, before, after) => {
    const text = oneLine(textOf(each.use, each.value)).trim();
    // the theme line is JSON-like: only plain words, numbers and colours
    if (setup) { return text.replace(/[^\w #.,%-]/g, ''); }
    if (typeof each.value === 'number' && each.use.format === undefined && each.use.type.kind !== 'money') { return text; }
    const breaks = (): string => textOf(each.use, each.value).trim().replace(/[#"`<>%;[\]{}()|]/g, code).replace(/\s*[\r\n]+\s*/g, '<br/>');
    if ((before.match(/"/g)?.length ?? 0) % 2 === 1) { return breaks(); }
    const opens = /[[({|]$/.exec(before)?.[0];
    if (opens !== undefined && new RegExp(`^${{ '[': '\\]', '(': '\\)', '{': '\\}', '|': '\\|' }[opens] ?? '$'}`).test(after) && !/^\s*%%/.test(line)) { return `"${breaks()}"`; }
    return text.replace(/["#<>;:%[\]{}()|`\\]/g, code).replace(/\bend\b/gi, (word) => `${code(word.charAt(0))}${word.slice(1)}`);
  });
}

// ─── HTML ───

/** Text as HTML shows it, safe in an element and in a quoted attribute. */
export function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** JSON safe in a script: nothing ends the element, opens a comment or breaks a line. */
export function scriptJson(value: Json | undefined): string {
  return JSON.stringify(value ?? null, (key, each: Json) => (key === '__proto__' ? undefined : each)).replace(/[<>&\u2028\u2029]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/** Attributes whose value is an address. */
const URL_ATTRS: ReadonlySet<string> = new Set(['src', 'href', 'poster', 'action', 'formaction', 'data', 'background', 'xlink:href', 'cite', 'ping', 'manifest', 'srcset', 'imagesrcset']);
/** A value CSS takes: words, numbers and colours, nothing that ends a declaration or loads anything. */
const CSS_VALUE = /^[\w #.,%-]{0,200}$/;

/** Whether a `/` after this code starts a regular expression rather than divides. */
function startsRegex(code: string): boolean {
  const before = code.trimEnd();
  return before === '' || /[=(,:;[!&|?{}+\-*%~^<>]$/.test(before) || /\b(?:return|typeof|case|in|of|delete|void|throw|new|else|do)$/.test(before);
}

/** Whether a place in a script is code (where a JSON value may stand), not inside a string, a comment or a regular expression. */
export function inCode(script: string): boolean {
  let at = 0;
  // a template string's ${…} parts: how deep the braces are in each
  const parts: number[] = [];
  let inTemplate = false;
  while (at < script.length) {
    const char = script.charAt(at);
    if (inTemplate) {
      if (char === '\\') { at += 2; continue; }
      if (char === '`') { inTemplate = false; } else if (char === '$' && script[at + 1] === '{') { parts.push(0); inTemplate = false; at += 1; }
      at += 1;
      continue;
    }
    if (char === '"' || char === '\'') {
      let end = at + 1;
      while (end < script.length && script[end] !== char && script[end] !== '\n') { end += script[end] === '\\' ? 2 : 1; }
      if (end >= script.length) { return false; }
      at = end + 1;
    } else if (char === '`') {
      inTemplate = true;
      at += 1;
    } else if (script.startsWith('//', at) || script.startsWith('<!--', at)) {
      const end = script.indexOf('\n', at);
      if (end < 0) { return false; }
      at = end + 1;
    } else if (script.startsWith('/*', at)) {
      const end = script.indexOf('*/', at + 2);
      if (end < 0) { return false; }
      at = end + 2;
    } else if (char === '/' && startsRegex(script.slice(0, at))) {
      let end = at + 1;
      let set = false;
      while (end < script.length && script[end] !== '\n' && (set || script[end] !== '/')) {
        if (script[end] === '\\') { end += 1; } else if (script[end] === '[') { set = true; } else if (script[end] === ']') { set = false; }
        end += 1;
      }
      if (end >= script.length) { return false; }
      at = end + 1;
    } else {
      const depth = parts.at(-1);
      if (depth !== undefined && char === '{') { parts[parts.length - 1] = depth + 1; }
      if (depth !== undefined && char === '}') {
        if (depth === 0) { parts.pop(); inTemplate = true; } else { parts[parts.length - 1] = depth - 1; }
      }
      at += 1;
    }
  }
  return !inTemplate;
}

/** A page with its values put in; a slot where no value is safe is left out, with an error. */
function writePage(text: string, held: readonly Held[], refuse: (use: SlotUse, message: string) => void): string {
  let out = '';
  let at = 0;
  const holder = /\uE000(\d+)\uE001/y;
  /** Copy up to `end`, each value written by `write`. */
  const copy = (end: number, write: (each: Held, offset: number) => string): void => {
    while (at < end) {
      holder.lastIndex = at;
      const mark = holder.exec(text);
      if (mark === null) { const next = text.indexOf('\uE000', at + 1); const stop = next < 0 || next > end ? end : next; out += text.slice(at, stop); at = stop; continue; }
      const one = held[Number(mark[1])];
      out += one === undefined ? '' : write(one, at);
      at += mark[0].length;
    }
  };
  const css = (each: Held): string => {
    const value = textOf(each.use, each.value);
    if (CSS_VALUE.test(value)) { return value; }
    refuse(each.use, 'its value can\'t go in CSS: only words, numbers and colours (#0f766e) can.');
    return '';
  };
  const shown = (each: Held): string => escapeHtml(textOf(each.use, each.value));
  const refused = (why: string) => (each: Held): string => { refuse(each.use, why); return ''; };
  while (at < text.length) {
    const lt = text.indexOf('<', at);
    if (lt < 0) { copy(text.length, shown); break; }
    copy(lt, shown);
    if (text.startsWith('<!--', at)) {
      const end = text.indexOf('-->', at + 4);
      copy(end < 0 ? text.length : end + 3, (each) => shown(each).replace(/--+/g, '-'));
      continue;
    }
    const tag = /^<(\/?)([A-Za-z][^\s/>\uE000]*)/.exec(text.slice(at, at + 200));
    if (tag === null) { out += '<'; at += 1; continue; }
    const name = (tag[2] ?? '').toLowerCase();
    copy(at + tag[0].length, shown);
    // the tag's attributes, up to its >
    while (at < text.length && text[at] !== '>') {
      const attr = /^[\s/]*([^\s=>/\uE000]+)\s*=\s*(["'])/.exec(text.slice(at, at + 500));
      if (attr === null) {
        const step = /^(?:\s+|[^\s>\uE000]+)/.exec(text.slice(at, at + 500))?.[0].length ?? /^\uE000\d+\uE001/.exec(text.slice(at, at + 20))?.[0].length ?? 1;
        copy(at + step, refused('it is in a tag outside a quoted attribute: put quotes around the attribute\'s value.'));
        continue;
      }
      const key = (attr[1] ?? '').toLowerCase();
      copy(at + attr[0].length, shown);
      const close = text.indexOf(attr[2] ?? '"', at);
      const end = close < 0 ? text.length : close;
      const from = at;
      copy(end, key.startsWith('on') || key === 'srcdoc' ? refused(`it is in a ${key} attribute, which runs as code: read a {{json …}} slot in a <script> instead.`)
        : key === 'style' ? css
          : URL_ATTRS.has(key) ? (each, offset) => {
            const value = textOf(each.use, each.value);
            if (value === '') { return ''; }
            // only a value that starts the address can choose its scheme, and not with the template's own colon
            if (text.slice(from, offset).trim() !== '') { return escapeHtml(urlPart(value)); }
            return /^\uE000\d+\uE001\s*:/.test(text.slice(offset, offset + 20)) ? '#' : escapeHtml(safeUrl(value) || '#');
          } : shown);
    }
    if (at < text.length) { out += '>'; at += 1; }
    if (tag[1] === '/' || (name !== 'script' && name !== 'style')) { continue; }
    const rest = new RegExp(`</${name}(?=[\\s/>])`, 'i').exec(text.slice(at));
    const start = at;
    copy(rest === null ? text.length : at + rest.index, name === 'style' ? css : (each, offset) => {
      if (each.use.format !== 'json' && each.use.type.kind !== 'json') { return refused('only JSON goes in a <script>: write {{json …}}, where a value stands (const data = {{json data}};).')(each); }
      if (!inCode(text.slice(start, offset).replace(MARK, '0'))) { return refused('it is inside a string or a comment of the script: {{json …}} writes its own quotes, so put it where a value stands (const name = {{json name}};).')(each); }
      return scriptJson(each.value);
    });
  }
  return out;
}

// ─── Filling ───

/** A text source with the values in order written for its kind. */
export function writeText(kind: TextKind, segments: readonly Segment[], refuse: (use: SlotUse, message: string) => void): string {
  const held: Held[] = [];
  const text = segments.map((segment) => {
    // a template's own text never holds the marks, so only values have them
    if ('text' in segment) { return segment.text.replace(/[\uE000\uE001]/g, ''); }
    held.push(segment);
    return `\uE000${String(held.length - 1)}\uE001`;
  }).join('');
  if (held.length === 0) { return text; }
  switch (kind) {
    case 'page': return writePage(text, held, refuse);
    case 'diagram': return text.split('\n').map((line) => diagramLine(line, held)).join('\n');
    case 'document': return writeMarkdown(text, held, false);
    case 'deck': return writeMarkdown(text, held, true);
  }
}

/** Fill a text source read against its slots. With `partial`, slots with no value stay as written and are listed. */
export function fillRead(kind: TextKind, source: string, read: ReadSlots, values: Json, partial: boolean): Filled {
  const unfilled = new Set<string>();
  const problems: Problem[] = [];
  const told = new Set<number>();
  const written = writeText(kind, expand(read.nodes, [{ value: values, index: 0 }], partial, unfilled), (use, message) => {
    if (told.has(use.at)) { return; }
    told.add(use.at);
    problems.push({ severity: 'error', message: `${use.raw}: ${message}`, line: lineOf(source, use.at) });
  });
  return { source: written, unfilled: [...unfilled], problems };
}

/** Fill a text source from its slots' definition: defaults in, then every slot with a value. */
export function fillText(kind: TextKind, source: string, root: SlotType, values: Json, partial = false): Filled {
  return fillRead(kind, source, readSlots(source, [{ type: root, path: '' }]), withDefaults(root, values) ?? {}, partial);
}

/** `fillText` from the stored definition. */
export function fillTemplate(kind: TextKind, source: string, slots: Json | undefined, values: Json, partial = false): Filled {
  return fillText(kind, source, slotTypes(slots).root, values, partial);
}
