/**
 * A small reader of the XML inside office files: start tags, end tags and text, in order. It goes through the text once
 * from start to end (no backtracking expressions over it), knows no DTDs and no entities but XML's own five (so
 * nothing expands), and hands names and values over as strings: nothing in the file ever becomes an object's key.
 */

/** Told of each piece of a document, in order. Names come without their namespace prefix. */
export interface XmlHandler {
  /** A start tag; `attributes` is their source text, read with `attribute`. An empty element (`<c/>`) is closed right after. */
  open(name: string, attributes: string): void;
  close(name: string): void;
  /** Text between tags, decoded. */
  text(value: string): void;
}

const NAMED: ReadonlyMap<string, string> = new Map([['amp', '&'], ['lt', '<'], ['gt', '>'], ['quot', '"'], ['apos', '\'']]);

/** The character of a code point, or nothing for one that isn't a character. */
function character(code: number): string {
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
}

/** Text with XML's character references decoded; an unknown one stays as written. */
export function decodeXml(text: string): string {
  if (!text.includes('&')) { return text; }
  return text.replace(/&(?:#x([0-9a-f]{1,6})|#([0-9]{1,7})|([a-z]{2,4}));/gi, (whole, hex: string | undefined, decimal: string | undefined, name: string | undefined) => {
    if (hex !== undefined) { return character(Number.parseInt(hex, 16)); }
    if (decimal !== undefined) { return character(Number.parseInt(decimal, 10)); }
    return NAMED.get(name ?? '') ?? whole;
  });
}

/** A name without its namespace prefix. */
function localName(name: string): string {
  return name.slice(name.indexOf(':') + 1);
}

/** The value of one attribute (its name without a prefix) in a start tag's attributes, decoded. */
export function attribute(attributes: string, name: string): string | undefined {
  let at = 0;
  for (;;) {
    const equals = attributes.indexOf('=', at);
    if (equals === -1) { return undefined; }
    let start = equals + 1;
    while (attributes.charCodeAt(start) <= 0x20) { start += 1; }
    const quote = attributes[start];
    if (quote !== '"' && quote !== '\'') { return undefined; }
    const end = attributes.indexOf(quote, start + 1);
    if (end === -1) { return undefined; }
    if (localName(attributes.slice(at, equals).trim()) === name) { return decodeXml(attributes.slice(start + 1, end)); }
    at = end + 1;
  }
}

/** Where the tag being read at `at` ends (its `>`), looking past any `>` inside a quoted value; -1 when it never does. */
function tagEnd(xml: string, at: number): number {
  for (let i = at; i < xml.length; i += 1) {
    const c = xml.charCodeAt(i);
    if (c === 0x3e) { return i; }
    if (c === 0x22 || c === 0x27) {
      i = xml.indexOf(c === 0x22 ? '"' : '\'', i + 1);
      if (i === -1) { return -1; }
    }
  }
  return -1;
}

/** Where the comment, CDATA section or tag at `at` ends, and any text it is; `undefined` when it is cut short. */
function pieceAt(xml: string, at: number): { readonly end: number; readonly kind: 'tag' | 'skip' | 'cdata' } | undefined {
  const [kind, mark, size] = xml.startsWith('<![CDATA[', at) ? ['cdata', ']]>', 3] as const : xml.startsWith('<!--', at) ? ['skip', '-->', 3] as const : ['tag', undefined, 1] as const;
  const end = mark === undefined ? tagEnd(xml, at + 1) : xml.indexOf(mark, at + 4);
  if (end === -1) { return undefined; }
  // declarations (`<?xml …?>`, `<!DOCTYPE …>`) say nothing this reads
  const next = xml[at + 1];
  return { end: end + size, kind: kind === 'tag' && (next === '?' || next === '!') ? 'skip' : kind };
}

/** Go through a document, telling `handler` what is in it. One cut short ends where it is cut. */
export function readXml(xml: string, handler: XmlHandler): void {
  let at = 0;
  while (at < xml.length) {
    const start = xml.indexOf('<', at);
    const until = start === -1 ? xml.length : start;
    if (until > at) { handler.text(decodeXml(xml.slice(at, until))); }
    if (start === -1) { return; }
    const piece = pieceAt(xml, start);
    if (piece === undefined) { return; }
    at = piece.end;
    if (piece.kind === 'cdata') { handler.text(xml.slice(start + 9, piece.end - 3)); }
    if (piece.kind !== 'tag') { continue; }
    if (xml[start + 1] === '/') { handler.close(localName(xml.slice(start + 2, at - 1).trim())); continue; }
    const empty = xml[at - 2] === '/';
    const stop = empty ? at - 2 : at - 1;
    let nameEnd = start + 1;
    while (nameEnd < stop && xml.charCodeAt(nameEnd) > 0x20) { nameEnd += 1; }
    const name = localName(xml.slice(start + 1, nameEnd));
    handler.open(name, xml.slice(nameEnd, stop));
    if (empty) { handler.close(name); }
  }
}
