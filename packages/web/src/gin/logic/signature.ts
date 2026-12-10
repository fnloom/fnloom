/**
 * A fn's signature line as the hub writes it (`name(args) → returns`, the args and returns in gin's `toCode` form:
 * `obj{ /* doc *\/ path: text{minLength=1}, limit?: num{min=1, whole=true} }`), read into a structure the fn window
 * draws as a list of args, and laid out again as code: one arg per line with its doc comment on the line(s) above it,
 * each `type{options}` kept whole, nested objs foldable.
 *
 * - `tokenize` cuts the text into gin tokens (comments, strings, numbers, names, punctuation, the arrow).
 * - `parseSignature` reads the tokens into a `Signature`; text it can't read gives undefined, and the window falls back
 *   to `highlight` (the same tokens coloured by a guess at their role).
 * - `layoutSignature` lays a `Signature` out as `CodeBlock`s: lines and foldable blocks of coloured tokens.
 */

/** What a token is, for its colour. */
export type TokenKind = 'comment' | 'string' | 'number' | 'literal' | 'name' | 'fn' | 'optional' | 'type' | 'option' | 'word' | 'punct' | 'arrow' | 'space';

/** One coloured piece of a signature. */
export interface SigToken {
  readonly kind: TokenKind;
  readonly text: string;
}

/** A raw token, before its role is known. */
interface Raw {
  readonly kind: 'comment' | 'string' | 'number' | 'ident' | 'punct' | 'arrow' | 'space';
  readonly text: string;
}

/** An option in a type's braces: `min=1` (a key and its value), or a bare member (an enum's `file`). */
export interface SigOption {
  readonly key?: string;
  readonly value: string;
  readonly valueKind: 'string' | 'number' | 'literal' | 'word';
}

/** A type: its name (`text`, `hub/LongText`, `list`), its generics (`list<text>`), its fields (an obj) or its options. */
export interface SigType {
  readonly name: string;
  readonly generics: readonly SigType[];
  /** An obj's fields; undefined for a type without them. */
  readonly fields?: readonly SigField[];
  readonly options: readonly SigOption[];
}

/** An arg or a field of an obj. */
export interface SigField {
  readonly name: string;
  readonly optional: boolean;
  /** Its doc comment, without the `/* *\/`. */
  readonly doc?: string;
  readonly type: SigType;
}

/** A fn's signature, read. */
export interface Signature {
  /** The fn's name as written (`hub/subagent`). */
  readonly fn: string;
  /** Its args: the fields of its args obj (or of a bare `a: text, b?: num` list). */
  readonly args: readonly SigField[];
  /** Its args type when they aren't an obj (rare); undefined otherwise. */
  readonly argsType?: SigType;
  /** What it returns; undefined when the signature says nothing. */
  readonly returns?: SigType;
}

const LITERALS = new Set(['true', 'false', 'null', 'undefined']);

/** Cut a signature (or any gin text) into raw tokens. Never throws: what isn't understood is kept as a one-character word. */
function lex(text: string): Raw[] {
  const out: Raw[] = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i] ?? '';
    const rest = text.slice(i);
    if (rest.startsWith('/*')) {
      const end = text.indexOf('*/', i + 2);
      const stop = end < 0 ? text.length : end + 2;
      out.push({ kind: 'comment', text: text.slice(i, stop) });
      i = stop;
    } else if (/\s/.test(c)) {
      const m = /^\s+/.exec(rest)?.[0] ?? c;
      out.push({ kind: 'space', text: m });
      i += m.length;
    } else if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      while (j < text.length && text[j] !== c) { j += text[j] === '\\' ? 2 : 1; }
      const stop = Math.min(text.length, j + 1);
      out.push({ kind: 'string', text: text.slice(i, stop) });
      i = stop;
    } else if (rest.startsWith('→') || rest.startsWith('->') || rest.startsWith('=>')) {
      const len = c === '→' ? 1 : 2;
      out.push({ kind: 'arrow', text: text.slice(i, i + len) });
      i += len;
    } else if (/[-\d]/.test(c) && /^-?\d/.test(rest)) {
      const m = /^-?\d+(\.\d+)?([eE][-+]?\d+)?/.exec(rest)?.[0] ?? c;
      out.push({ kind: 'number', text: m });
      i += m.length;
    } else if (/[A-Za-z_$@]/.test(c)) {
      // a name, qualified (`hub/LongText`, `fs/Entry.reveal`) or dashed (`my-system/x`)
      const m = /^[A-Za-z_$@][\w$@\-./]*/.exec(rest)?.[0] ?? c;
      const trimmed = m.replace(/[-./]+$/, '');
      out.push({ kind: 'ident', text: trimmed });
      i += trimmed.length;
    } else {
      out.push({ kind: 'punct', text: c });
      i += 1;
    }
  }
  return out;
}

/** The raw tokens with a guess at each one's role, for text that isn't a signature the parser reads. */
export function highlight(text: string): SigToken[] {
  const raw = lex(text);
  const out: SigToken[] = [];
  /** The next token that isn't space, from `from`. */
  const next = (from: number): Raw | undefined => raw.slice(from).find((t) => t.kind !== 'space');
  let braces = 0;
  let first = true;
  raw.forEach((t, i) => {
    if (t.kind === 'punct') {
      if (t.text === '{') { braces += 1; } else if (t.text === '}') { braces = Math.max(0, braces - 1); }
      out.push({ kind: t.text === '?' ? 'optional' : 'punct', text: t.text });
      return;
    }
    if (t.kind !== 'ident') {
      out.push({ kind: t.kind === 'number' ? 'number' : t.kind === 'string' ? 'string' : t.kind === 'comment' ? 'comment' : t.kind === 'arrow' ? 'arrow' : 'space', text: t.text });
      return;
    }
    const after = next(i + 1);
    let kind: TokenKind;
    // anything else (a type, an enum's member) reads as a type
    if (LITERALS.has(t.text)) { kind = 'literal'; } else if (first && after?.text === '(') { kind = 'fn'; } else if (after?.text === '?' || after?.text === ':') { kind = 'name'; } else if (after?.text === '=' && braces > 0) { kind = 'option'; } else { kind = 'type'; }
    first = false;
    out.push({ kind, text: t.text });
  });
  return out;
}

/** Thrown inside the parser when the text isn't a signature it reads. */
class Unread extends Error {}

/** A recursive-descent reader over the tokens, spaces left out. */
class Reader {
  readonly #tokens: Raw[];
  #at = 0;

  constructor(text: string) {
    this.#tokens = lex(text).filter((t) => t.kind !== 'space');
  }

  get done(): boolean { return this.#at >= this.#tokens.length; }

  peek(offset = 0): Raw | undefined { return this.#tokens[this.#at + offset]; }

  take(): Raw {
    const t = this.#tokens[this.#at];
    if (t === undefined) { throw new Unread('ran out'); }
    this.#at += 1;
    return t;
  }

  is(text: string, offset = 0): boolean { return this.peek(offset)?.text === text; }

  expect(text: string): void {
    if (!this.is(text)) { throw new Unread(`expected ${text}`); }
    this.#at += 1;
  }

  /** A type: `name`, `name<generics>`, `name{fields | options}`, `name<…>{…}`, or a bare `{ a: text }` obj. */
  type(): SigType {
    const head = this.peek();
    if (head?.text === '{') { return { name: 'obj', generics: [], fields: this.fieldsIn(), options: [] }; }
    if (head?.kind === 'string' || head?.kind === 'number') { this.take(); return { name: head.text, generics: [], options: [] }; }
    if (head?.kind !== 'ident') { throw new Unread('expected a type'); }
    const name = this.take().text;
    const generics: SigType[] = [];
    if (this.is('<')) {
      this.take();
      while (!this.is('>')) {
        generics.push(this.type());
        if (this.is(',')) { this.take(); } else if (!this.is('>')) { throw new Unread('expected , or >'); }
      }
      this.expect('>');
    }
    let type: SigType = { name, generics, options: [] };
    if (this.is('[') && this.is(']', 1)) { this.take(); this.take(); type = { name: 'list', generics: [type], options: [] }; }
    if (this.is('{')) {
      return this.looksLikeFields() ? { ...type, fields: this.fieldsIn() } : { ...type, options: this.optionsIn() };
    }
    return type;
  }

  /** Whether the braces just ahead hold fields (`{ /* doc *\/ a?: …`), not options (`{min=1}`) or members (`{a, b}`). */
  looksLikeFields(): boolean {
    let i = 1;
    while (this.peek(i)?.kind === 'comment') { i += 1; }
    if (this.is('}', i)) { return false; }
    const name = this.peek(i);
    if (name?.kind !== 'ident' && name?.kind !== 'string') { return false; }
    return this.is(':', i + 1) || (this.is('?', i + 1) && this.is(':', i + 2));
  }

  /** `{ field, field }`, braces included. */
  fieldsIn(): SigField[] {
    this.expect('{');
    const fields = this.fieldsUntil('}');
    this.expect('}');
    return fields;
  }

  /** Fields separated by commas, up to `end` (not taken). */
  fieldsUntil(end: string): SigField[] {
    const fields: SigField[] = [];
    while (!this.is(end)) {
      const docs: string[] = [];
      while (this.peek()?.kind === 'comment') { docs.push(commentText(this.take().text)); }
      if (this.is(end)) { break; }
      const nameToken = this.take();
      if (nameToken.kind !== 'ident' && nameToken.kind !== 'string') { throw new Unread('expected a field name'); }
      const optional = this.is('?');
      if (optional) { this.take(); }
      this.expect(':');
      const type = this.type();
      const doc = docs.join('\n').trim();
      fields.push({ name: nameToken.kind === 'string' ? nameToken.text.slice(1, -1) : nameToken.text, optional, ...(doc === '' ? {} : { doc }), type });
      if (this.is(',') || this.is(';')) { this.take(); } else if (!this.is(end)) { throw new Unread(`expected , or ${end}`); }
    }
    return fields;
  }

  /** `{min=1, whole=true}` or `{file, folder}`, braces included. */
  optionsIn(): SigOption[] {
    this.expect('{');
    const options: SigOption[] = [];
    while (!this.is('}')) {
      let key: string | undefined;
      if (this.peek()?.kind === 'ident' && this.is('=', 1)) { key = this.take().text; this.take(); }
      // the value runs to the next comma or closing brace at this depth
      const parts: Raw[] = [];
      let depth = 0;
      while (!this.done && !(depth === 0 && (this.is(',') || this.is('}')))) {
        const t = this.take();
        if (t.text === '{' || t.text === '[' || t.text === '(' || t.text === '<') { depth += 1; }
        if (t.text === '}' || t.text === ']' || t.text === ')' || t.text === '>') { depth -= 1; }
        parts.push(t);
      }
      if (parts.length === 0) { throw new Unread('empty option'); }
      const value = parts.map((p) => p.text).join(parts.length > 1 && parts.every((p) => p.kind !== 'punct') ? ' ' : '');
      const only = parts.length === 1 ? parts[0] : undefined;
      const valueKind = only?.kind === 'string' ? 'string' : only?.kind === 'number' ? 'number' : only !== undefined && LITERALS.has(only.text) ? 'literal' : 'word';
      options.push({ ...(key === undefined ? {} : { key }), value, valueKind });
      if (this.is(',')) { this.take(); }
    }
    this.expect('}');
    return options;
  }
}

/** A doc comment's words, without `/*`, `*\/` and leading `*`s. */
function commentText(comment: string): string {
  return comment.replace(/^\/\*+/, '').replace(/\*+\/$/, '').split('\n').map((line) => line.replace(/^\s*\*\s?/, '').trim()).join(' ').replace(/\s+/g, ' ').trim();
}

/** Read a signature line (`name(args) → returns`); undefined when it isn't one this reads. */
export function parseSignature(text: string): Signature | undefined {
  try {
    const reader = new Reader(text);
    const head = reader.take();
    if (head.kind !== 'ident') { return undefined; }
    reader.expect('(');
    let args: SigField[] = [];
    let argsType: SigType | undefined;
    if (!reader.is(')')) {
      const bare = reader.peek()?.kind === 'comment' || ((reader.peek()?.kind === 'ident' || reader.peek()?.kind === 'string') && (reader.is(':', 1) || (reader.is('?', 1) && reader.is(':', 2))));
      if (bare) {
        args = reader.fieldsUntil(')');
      } else {
        const type = reader.type();
        if (type.fields !== undefined && type.generics.length === 0) { args = [...type.fields]; } else { argsType = type; }
      }
    }
    reader.expect(')');
    let returns: SigType | undefined;
    if (reader.peek()?.kind === 'arrow' || reader.is(':')) {
      reader.take();
      returns = reader.type();
    }
    if (!reader.done) { return undefined; }
    return { fn: head.text, args, ...(argsType === undefined ? {} : { argsType }), ...(returns === undefined ? {} : { returns }) };
  } catch (error) {
    if (error instanceof Unread) { return undefined; }
    throw error;
  }
}

// ─── Layout ──────────────────────────────────────────────────────────────────

/** A run of tokens drawn without a break inside it (a whole `type{options}`). */
export interface SigAtom {
  readonly atom: readonly SigToken[];
}

/** A piece of a line: a token, or an atom kept whole. */
export type SigSegment = SigToken | SigAtom;

/** A line of code, at an indent depth (each depth is two characters). */
export interface SigLine {
  readonly kind: 'line';
  readonly depth: number;
  readonly segments: readonly SigSegment[];
}

/** A foldable block: its head line, the lines inside, and its closing line (`}` or `}>`). */
export interface SigFold {
  readonly kind: 'fold';
  /** Where it is (`limits`, `limits.inner`), so its open state is kept by it. */
  readonly id: string;
  readonly depth: number;
  readonly head: readonly SigSegment[];
  readonly body: readonly CodeBlock[];
  readonly tail: readonly SigSegment[];
  /** How many fields it folds away. */
  readonly count: number;
}

export type CodeBlock = SigLine | SigFold;

/** Types longer than this (laid out inline) go over several lines when they are objs with fields. */
const INLINE_MAX = 40;

const tok = (kind: TokenKind, text: string): SigToken => ({ kind, text });
const p = (text: string): SigToken => tok('punct', text);

/** A type's tokens on one line. */
export function typeTokens(type: SigType): SigToken[] {
  const out: SigToken[] = [tok(/^["'\d-]/.test(type.name) ? (/^\d|^-/.test(type.name) ? 'number' : 'string') : 'type', type.name)];
  if (type.generics.length > 0) {
    out.push(p('<'));
    type.generics.forEach((g, i) => { if (i > 0) { out.push(p(','), tok('space', ' ')); } out.push(...typeTokens(g)); });
    out.push(p('>'));
  }
  if (type.fields !== undefined) {
    out.push(p('{'));
    type.fields.forEach((f, i) => {
      if (i > 0) { out.push(p(','), tok('space', ' ')); }
      out.push(tok('name', f.name));
      if (f.optional) { out.push(tok('optional', '?')); }
      out.push(p(':'), tok('space', ' '), ...typeTokens(f.type));
    });
    out.push(p('}'));
  }
  if (type.options.length > 0) { out.push(...optionTokens(type.options)); }
  return out;
}

/** `{min=1, whole=true}` as tokens. */
function optionTokens(options: readonly SigOption[]): SigToken[] {
  const out: SigToken[] = [p('{')];
  options.forEach((o, i) => {
    if (i > 0) { out.push(p(','), tok('space', ' ')); }
    if (o.key !== undefined) { out.push(tok('option', o.key), p('=')); }
    out.push(tok(o.valueKind, o.value));
  });
  out.push(p('}'));
  return out;
}

/** A type as one line of plain text (`list<obj>` when `short`, its fields left out). */
export function typeText(type: SigType, short = false): string {
  if (short) {
    const generics = type.generics.length === 0 ? '' : `<${type.generics.map((g) => typeText(g, true)).join(', ')}>`;
    const options = type.fields === undefined && type.options.length > 0 ? optionTokens(type.options).map((t) => t.text).join('') : '';
    return `${type.name}${generics}${options}`;
  }
  return typeTokens(type).map((t) => t.text).join('');
}

/** The fields a type carries: its own (an obj), or those of the obj it wraps (`list<obj{…}>`, `nullable<obj{…}>`). */
export function fieldsOf(type: SigType): readonly SigField[] | undefined {
  if (type.fields !== undefined) { return type.fields; }
  const withFields = type.generics.filter((g) => fieldsOf(g) !== undefined);
  return withFields.length === 1 && withFields[0] !== undefined ? fieldsOf(withFields[0]) : undefined;
}

/** Whether a type goes over several lines: an obj with a doc comment on a field, or too long for one line. */
function multiline(type: SigType): boolean {
  const fields = fieldsOf(type);
  if (fields === undefined || fields.length === 0) { return false; }
  return fields.some((f) => f.doc !== undefined) || typeText(type).length > INLINE_MAX;
}

/** A type laid out: the tokens that open it, the blocks inside (none when it fits on its line) and the ones that close it. */
interface Laid {
  readonly head: SigSegment[];
  readonly body?: CodeBlock[];
  readonly tail: SigSegment[];
  readonly count: number;
}

function layType(type: SigType, depth: number, id: string): Laid {
  if (!multiline(type)) { return { head: [{ atom: typeTokens(type) }], tail: [], count: 0 }; }
  if (type.fields !== undefined) {
    const options = type.options.length > 0 ? [{ atom: optionTokens(type.options) }] : [];
    return { head: [tok('type', type.name), p('{')], body: layFields(type.fields, depth + 1, id), tail: [p('}'), ...options], count: type.fields.length };
  }
  // a generic that wraps the obj: `list<obj{` … `}>{maxLength=20}`
  const at = type.generics.findIndex((g) => fieldsOf(g) !== undefined);
  const wrapped = type.generics[at];
  if (wrapped === undefined) { return { head: [{ atom: typeTokens(type) }], tail: [], count: 0 }; }
  const inner = layType(wrapped, depth, id);
  const before = type.generics.slice(0, at).flatMap((g) => [...typeTokens(g), p(','), tok('space', ' ')]);
  const after = type.generics.slice(at + 1).flatMap((g) => [p(','), tok('space', ' '), ...typeTokens(g)]);
  const options = type.options.length > 0 ? [{ atom: optionTokens(type.options) }] : [];
  return { head: [tok('type', type.name), p('<'), ...before, ...inner.head], ...(inner.body === undefined ? {} : { body: inner.body }), tail: [...inner.tail, ...after, p('>'), ...options], count: inner.count };
}

/** Fields one per line, each doc comment on its own line above its field, commas between. */
function layFields(fields: readonly SigField[], depth: number, path: string): CodeBlock[] {
  return fields.flatMap((field, i): CodeBlock[] => {
    const out: CodeBlock[] = [];
    if (field.doc !== undefined) { out.push({ kind: 'line', depth, segments: [tok('comment', `/* ${field.doc} */`)] }); }
    const id = path === '' ? field.name : `${path}.${field.name}`;
    const name: SigSegment[] = [tok('name', field.name), ...(field.optional ? [tok('optional', '?')] : []), p(':'), tok('space', ' ')];
    const comma: SigSegment[] = i < fields.length - 1 ? [p(',')] : [];
    const laid = layType(field.type, depth, id);
    if (laid.body === undefined) {
      out.push({ kind: 'line', depth, segments: [...name, ...laid.head, ...comma] });
    } else {
      out.push({ kind: 'fold', id, depth, head: [...name, ...laid.head], body: laid.body, tail: [...laid.tail, ...comma], count: laid.count });
    }
    return out;
  });
}

/** A signature laid out as code: `fn(obj{`, its args one per line, `}) → returns` (the returns laid out the same way). */
export function layoutSignature(sig: Signature): CodeBlock[] {
  const out: CodeBlock[] = [];
  const fnHead: SigSegment[] = [tok('fn', sig.fn), p('(')];
  const returns = sig.returns === undefined ? undefined : layType(sig.returns, 0, '→');
  const arrow: SigSegment[] = sig.returns === undefined ? [] : [tok('space', ' '), tok('arrow', '→'), tok('space', ' ')];
  if (sig.argsType !== undefined) {
    out.push({ kind: 'line', depth: 0, segments: [...fnHead, { atom: typeTokens(sig.argsType) }, p(')'), ...arrow, ...(returns?.body === undefined ? returns?.head ?? [] : [])] });
  } else if (sig.args.length === 0) {
    out.push({ kind: 'line', depth: 0, segments: [...fnHead, p(')'), ...arrow, ...(returns?.body === undefined ? returns?.head ?? [] : [])] });
  } else {
    const argsType: SigType = { name: 'obj', generics: [], fields: sig.args, options: [] };
    const laid = layType(argsType, 0, '');
    if (laid.body === undefined) {
      out.push({ kind: 'line', depth: 0, segments: [...fnHead, ...laid.head, p(')'), ...arrow, ...(returns?.body === undefined ? returns?.head ?? [] : [])] });
    } else {
      out.push({ kind: 'line', depth: 0, segments: [...fnHead, ...laid.head] });
      out.push(...laid.body);
      out.push({ kind: 'line', depth: 0, segments: [...laid.tail, p(')'), ...arrow, ...(returns?.body === undefined ? returns?.head ?? [] : [])] });
    }
  }
  if (returns?.body !== undefined) {
    const last = out.pop();
    const lead = last?.kind === 'line' ? last.segments : [];
    out.push({ kind: 'fold', id: '→', depth: 0, head: [...lead, ...returns.head], body: returns.body, tail: returns.tail, count: returns.count });
  }
  return out;
}

/** The folds in some blocks, nested ones included, with their depth. */
export function foldsOf(blocks: readonly CodeBlock[]): SigFold[] {
  return blocks.flatMap((b) => (b.kind === 'fold' ? [b, ...foldsOf(b.body)] : []));
}

/** The plain text of laid-out blocks (each depth two spaces), every fold open: what "Copy" gives and what tests read. */
export function blocksText(blocks: readonly CodeBlock[]): string {
  const seg = (s: SigSegment): string => ('atom' in s ? s.atom.map((t) => t.text).join('') : s.text);
  const lines = (b: CodeBlock): string[] => (b.kind === 'line'
    ? [`${'  '.repeat(b.depth)}${b.segments.map(seg).join('')}`]
    : [`${'  '.repeat(b.depth)}${b.head.map(seg).join('')}`, ...b.body.flatMap(lines), `${'  '.repeat(b.depth)}${b.tail.map(seg).join('')}`]);
  return blocks.flatMap(lines).join('\n');
}
