/**
 * A template's slots: the small Handlebars-like syntax every artifact kind shares, read and filled the same way on the
 * server (new artifacts, checks) and in the browser (the gallery's thumbnails).
 *
 * - `{{client.name}}` a value; `{{#each items}}…{{/each}}` a repeat; `{{#if discount}}…{{else}}…{{/if}}` a condition.
 * - Formatters, a fixed set: `{{money total "EUR"}}`, `{{date due "D MMM YYYY"}}`, `{{number qty 2}}`, `{{upper x}}`,
 *   `{{lower x}}`, `{{list tags ", "}}`, `{{json data}}`.
 * - In an `{{#each}}`, a name is looked for in the item first, then outside it; `{{this}}` is the item itself,
 *   `{{@index}}` its place from 0 and `{{@number}}` from 1.
 *
 * Only paths the template declares (its slots, a gin object type) are slots: anything else in `{{…}}` stays as it is
 * and is a warning, so Mermaid's `id{{text}}` and a page's own scripts are left alone. Nothing is compiled or run, and
 * a value is read only as an object's own field. This module gives the text and values in order (`expand`); how a value
 * is escaped where it lands is each kind's own business (`slot-fill.ts`, `server/sheet/slots.ts`).
 */
import { isJsonObject, type Json } from '@fnloom/core';
import type { Problem } from './types.ts';

/** What a slot holds. */
export type SlotKind = 'text' | 'markdown' | 'num' | 'money' | 'date' | 'timestamp' | 'bool' | 'enum' | 'image' | 'json' | 'list' | 'obj';

/** A slot's type, read from its gin definition. */
export interface SlotType {
  readonly kind: SlotKind;
  readonly docs: string;
  readonly required: boolean;
  /** Its default, used when no value is given. */
  readonly fallback?: Json;
  /** A list's item. */
  readonly item?: SlotType;
  /** An object's fields, in order. */
  readonly fields?: ReadonlyMap<string, SlotType>;
  /** An enum's values. */
  readonly choices?: readonly Json[];
}

/** The named types a slot may have beside gin's own, by the kind each one is. */
const NAMED: ReadonlyMap<string, SlotKind> = new Map([
  ['artifacts/Markdown', 'markdown'], ['artifacts/Money', 'money'], ['artifacts/Picture', 'image'], ['hub/LongText', 'text'],
]);
const BUILT_IN: ReadonlyMap<string, SlotKind> = new Map([
  ['text', 'text'], ['num', 'num'], ['bool', 'bool'], ['date', 'date'], ['timestamp', 'timestamp'], ['enum', 'enum'], ['any', 'json'],
]);
/** What a slot's type may be, in words for a problem. */
export const SLOT_TYPES = 'text, num, bool, date, timestamp, enum, any (JSON), list, obj, optional, hub/LongText, artifacts/Markdown, artifacts/Money or artifacts/Picture';
/** A slot's name: a word (it is written in `{{…}}`). */
const NAME = /^[A-Za-z_][A-Za-z0-9_-]*$/;
/** Names the syntax or JavaScript keeps for itself. */
const RESERVED: ReadonlySet<string> = new Set(['this', 'else', '__proto__', 'constructor', 'prototype']);

/** An own field of a JSON object, or undefined: never a prototype's. */
export function own(value: Json | undefined, name: string): Json | undefined {
  return isJsonObject(value) && Object.hasOwn(value, name) ? value[name] : undefined;
}

/** A slot type from its gin definition; problems (an unknown type, a bad name) go to `problems`. */
function typeOf(def: Json | undefined, path: string, docs: string, problems: string[], depth: number): SlotType {
  const name = own(def, 'name');
  const said = own(def, 'docs');
  const words = docs !== '' ? docs : typeof said === 'string' ? said : '';
  const base = { docs: words, required: true };
  if (typeof name !== 'string' || depth > 8) {
    problems.push(`The slot ${path} has no type: give one of ${SLOT_TYPES}.`);
    return { ...base, kind: 'text' };
  }
  const generic = own(def, 'generic');
  if (name === 'optional' || name === 'nullable') { return { ...typeOf(own(generic, 'T'), path, words, problems, depth + 1), required: false }; }
  if (name === 'list') { return { ...base, kind: 'list', item: typeOf(own(generic, 'V'), `${path}[]`, '', problems, depth + 1) }; }
  if (name === 'obj') { return { ...base, kind: 'obj', fields: fieldsOf(def, path, problems, depth) }; }
  if (name === 'enum') {
    const values = own(own(def, 'options'), 'values');
    return { ...base, kind: 'enum', choices: isJsonObject(values) ? Object.values(values) : [] };
  }
  const kind = NAMED.get(name) ?? BUILT_IN.get(name);
  if (kind === undefined) {
    problems.push(`The slot ${path} has the type "${name}", which a slot can't have: use ${SLOT_TYPES}.`);
    return { ...base, kind: 'text' };
  }
  return { ...base, kind };
}

/** An object definition's fields. */
function fieldsOf(def: Json | undefined, path: string, problems: string[], depth: number): Map<string, SlotType> {
  const fields = new Map<string, SlotType>();
  const props = own(def, 'props');
  if (!isJsonObject(props)) { return fields; }
  for (const [name, prop] of Object.entries(props)) {
    const at = path === '' ? name : `${path}.${name}`;
    if (!NAME.test(name) || RESERVED.has(name)) { problems.push(`"${at}" can't be a slot's name: use letters, digits, _ and -, starting with a letter.`); continue; }
    const docs = own(prop, 'docs');
    const type = typeOf(own(prop, 'type'), at, typeof docs === 'string' ? docs : '', problems, depth + 1);
    const start = own(own(prop, 'default'), 'value');
    fields.set(name, start === undefined ? type : { ...type, fallback: start });
  }
  return fields;
}

/** A template's slots as one object type, and what is wrong with their definition. No definition has no slots. */
export function slotTypes(def: Json | undefined): { root: SlotType; problems: string[] } {
  const problems: string[] = [];
  if (def !== undefined && own(def, 'name') !== 'obj') { problems.push('slots must be a gin object type: {"name": "obj", "props": {…}}.'); }
  return { root: { kind: 'obj', docs: '', required: true, fields: fieldsOf(def, '', problems, 0) }, problems };
}

/** One slot as fns and the app list it. A list's fields are listed under it (`items[].name`). */
export interface SlotRow {
  readonly path: string;
  readonly type: SlotKind;
  readonly docs: string;
  readonly required: boolean;
}

/** Every slot, a list's or group's own fields after it. */
export function slotRows(type: SlotType, path = ''): SlotRow[] {
  const inner = type.kind === 'list' ? type.item : type;
  const under = type.kind === 'list' ? `${path}[]` : path;
  const rows: SlotRow[] = [];
  for (const [name, field] of inner?.fields ?? []) {
    const at = under === '' ? name : `${under}.${name}`;
    rows.push({ path: at, type: field.kind, docs: field.docs, required: field.required && field.fallback === undefined }, ...slotRows(field, at));
  }
  return rows;
}

/** The slots a person must fill (required, with no default). */
export function requiredSlots(root: SlotType): string[] {
  return [...root.fields ?? []].filter(([, field]) => field.required && field.fallback === undefined).map(([name]) => name);
}

/** Values with each missing field's default put in, at every depth. */
export function withDefaults(type: SlotType, value: Json | undefined): Json | undefined {
  if (value === undefined || value === null) { return type.fallback; }
  if (type.kind === 'list' && type.item !== undefined && Array.isArray(value)) {
    const item = type.item;
    return value.map((each) => withDefaults(item, each) ?? null);
  }
  if (type.kind !== 'obj' || !isJsonObject(value)) { return value; }
  const out: Array<[string, Json]> = [];
  for (const [name, field] of type.fields ?? []) {
    const found = withDefaults(field, own(value, name));
    if (found !== undefined) { out.push([name, found]); }
  }
  return Object.fromEntries(out);
}

/** The picture a sample shows. */
export const SAMPLE_PICTURE = 'hub://resources/sample/picture.png';

/** A made-up value for a slot, so a template can be checked and drawn before anyone fills it; `preview` values come first. */
export function sampleOf(type: SlotType, name: string, preview?: Json): Json {
  if (type.kind === 'obj') {
    return Object.fromEntries([...type.fields ?? []].map(([field, inner]) => [field, sampleOf(inner, field, own(preview, field))]));
  }
  if (type.kind === 'list') {
    const item = type.item;
    if (item === undefined) { return []; }
    return Array.isArray(preview) && preview.length > 0 ? preview.map((each) => sampleOf(item, name, each)) : [sampleOf(item, name), sampleOf(item, name)];
  }
  if (preview !== undefined && preview !== null) { return preview; }
  if (type.fallback !== undefined) { return type.fallback; }
  switch (type.kind) {
    case 'num': return 1;
    case 'money': return 100;
    case 'date': return '2026-01-15';
    case 'timestamp': return '2026-01-15T09:00:00.000Z';
    case 'bool': return true;
    case 'enum': return type.choices?.[0] ?? '';
    case 'image': return SAMPLE_PICTURE;
    case 'json': return {};
    case 'text': case 'markdown': return words(name);
  }
}

/** A field's name as words (`clientName` → "Client name"). */
export function words(name: string): string {
  const text = name.replace(/[_-]+/g, ' ').replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().trim();
  return text === '' ? name : `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
}

// ─── Reading a source ───

/** The formatters. */
export const FORMATTERS = ['money', 'date', 'number', 'upper', 'lower', 'list', 'json'] as const;
export type Formatter = (typeof FORMATTERS)[number];

/** Which kinds each formatter takes. */
const TAKES: Readonly<Record<Formatter, readonly SlotKind[] | undefined>> = {
  money: ['num', 'money'], number: ['num', 'money'], date: ['date', 'timestamp'], upper: ['text', 'enum'], lower: ['text', 'enum'], list: ['list'], json: undefined,
};

/** One slot written in the source, its scope and type worked out. */
export interface SlotUse {
  /** As written, braces and all. */
  readonly raw: string;
  /** Where it is in the source. */
  readonly at: number;
  /** The declared path it stands for (`items[].name`), as `slotRows` writes it. */
  readonly path: string;
  /** How many scopes out its first name is found, and the names from there ([] is the item itself). */
  readonly up: number;
  readonly names: readonly string[];
  /** `@index` or `@number` of the nearest repeat. */
  readonly counter?: 'index' | 'number';
  readonly type: SlotType;
  readonly format?: Formatter;
  readonly arg?: string;
}

/** A source read into its text, slots and blocks. */
export type SlotNode =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'slot'; readonly use: SlotUse }
  | { readonly kind: 'each' | 'if'; readonly use: SlotUse; readonly body: readonly SlotNode[]; readonly other: readonly SlotNode[]; readonly raw: string };

/** A source read: its nodes, the declared paths it uses, the undeclared ones, and problems. */
export interface ReadSlots {
  readonly nodes: readonly SlotNode[];
  readonly used: ReadonlySet<string>;
  readonly undeclared: ReadonlySet<string>;
  readonly problems: Problem[];
}

/** One scope while reading: a type, and the declared path it is at. */
export interface Scope {
  readonly type: SlotType;
  readonly path: string;
}

const TAG = /\{\{([^{}]*)\}\}/g;
const PATH = /^(?:@index|@number|[A-Za-z_][A-Za-z0-9_-]*(?:\.[A-Za-z_][A-Za-z0-9_-]*)*)$/;
const CALL = /^([a-z]+)\s+([^\s"']+)(?:\s+(?:"([^"]*)"|'([^']*)'|(\d{1,2}|[A-Z]{3})))?$/;
const COUNT: SlotType = { kind: 'num', docs: '', required: true };

/** Where a path leads from the innermost scope out, or undefined when it isn't declared. */
function resolve(path: string, scopes: readonly Scope[]): Pick<SlotUse, 'path' | 'up' | 'names' | 'type' | 'counter'> | undefined {
  if (path === '@index' || path === '@number') { return scopes.length > 1 ? { path, up: 0, names: [], type: COUNT, counter: path === '@index' ? 'index' : 'number' } : undefined; }
  const [first = '', ...rest] = path.split('.');
  for (let up = 0; up < scopes.length; up += 1) {
    const scope = scopes[scopes.length - 1 - up];
    if (scope === undefined) { break; }
    const item = first === 'this' && scopes.length > 1 && up === 0;
    if (!item && scope.type.fields?.has(first) !== true) { continue; }
    let { type } = scope;
    let at = scope.path;
    const names = item ? rest : [first, ...rest];
    for (const name of names) {
      const next = type.fields?.get(name);
      if (next === undefined) { return undefined; }
      type = next;
      at = at === '' ? name : `${at}.${name}`;
    }
    return { path: at, up, names, type };
  }
  return undefined;
}

/** The line of an offset, from 1. */
export function lineOf(source: string, at: number): number {
  let line = 1;
  for (let index = source.indexOf('\n'); index >= 0 && index < at; index = source.indexOf('\n', index + 1)) { line += 1; }
  return line;
}

/** A block being read. `use` is undefined for one whose path isn't declared: its tags stay as text. */
interface Open {
  readonly kind: 'each' | 'if' | 'root';
  readonly use?: SlotUse;
  readonly at: number;
  readonly from: number;
  readonly scopes: readonly Scope[];
  readonly body: SlotNode[];
  other?: SlotNode[];
}

/** A tag alone on its line takes the line with it, so a repeat of table rows leaves no blank lines between them. */
function standalone(source: string, from: number, to: number): { from: number; to: number } {
  const lineStart = source.lastIndexOf('\n', from - 1) + 1;
  const newline = source.indexOf('\n', to);
  const lineEnd = newline < 0 ? source.length : newline;
  if (source.slice(lineStart, from).trim() !== '' || source.slice(to, lineEnd).trim() !== '') { return { from, to }; }
  return { from: lineStart, to: newline < 0 ? lineEnd : newline + 1 };
}

/**
 * Read a source's slots against the types in scope (the outermost first). Block tags that don't pair, a formatter that
 * doesn't fit its slot and a group written as a value are errors; a path that isn't declared is a warning and text.
 */
export function readSlots(source: string, scopes: readonly Scope[]): ReadSlots {
  const used = new Set<string>();
  const undeclared = new Set<string>();
  const problems: Problem[] = [];
  const root: Open = { kind: 'root', at: 0, from: 0, scopes, body: [] };
  const stack: Open[] = [root];
  let last = 0;
  const error = (at: number, message: string): void => { problems.push({ severity: 'error', message, line: lineOf(source, at) }); };
  const top = (): Open => stack[stack.length - 1] ?? root;
  const into = (): SlotNode[] => { const open = top(); return open.other ?? open.body; };
  const text = (to: number): void => { if (to > last) { into().push({ kind: 'text', text: source.slice(last, to) }); } last = Math.max(last, to); };
  const missing = (path: string, at: number, raw: string): void => {
    if (!undeclared.has(path)) { problems.push({ severity: 'warning', message: `${raw} is not one of the template's slots, so it stays as it is written: declare ${path} in slots, or leave it if it is meant.`, line: lineOf(source, at) }); }
    undeclared.add(path);
  };
  for (const match of source.matchAll(TAG)) {
    const at = match.index;
    const raw = match[0];
    const inner = (match[1] ?? '').trim();
    const end = at + raw.length;
    const open = top();
    const block = /^#(\w+)\s*(.*)$/.exec(inner);
    if (block !== null) {
      const [, kind = '', path = ''] = block;
      if (kind !== 'each' && kind !== 'if') { error(at, `${raw}: there is no {{#${kind}}}; blocks are {{#each path}} and {{#if path}}.`); continue; }
      const found = PATH.test(path) ? resolve(path, open.scopes) : undefined;
      if (found === undefined) {
        if (PATH.test(path)) { missing(path, at, raw); } else { error(at, `${raw} needs one path: {{#${kind} ${kind === 'each' ? 'items' : 'discount'}}}.`); }
        stack.push({ kind, at, from: at, scopes: open.scopes, body: into() });
        continue;
      }
      used.add(found.path);
      const use: SlotUse = { raw, at, ...found };
      const item = found.type.item;
      if (kind === 'each' && item === undefined) { error(at, `${raw}: ${path} is not a list, so it can't repeat; use {{#if ${path}}} for a condition.`); }
      const span = standalone(source, at, end);
      text(span.from);
      last = Math.max(last, span.to);
      stack.push({ kind, use, at, from: span.from, scopes: kind === 'each' && item !== undefined ? [...open.scopes, { type: item, path: `${found.path}[]` }] : open.scopes, body: [] });
      continue;
    }
    if (inner === 'else' || /^\/(?:each|if)$/.test(inner)) {
      if (open.kind === 'root') { error(at, `${raw} has no block open before it.`); continue; }
      if (inner === 'else') {
        if (open.kind === 'each' || open.other !== undefined) { error(at, `${raw} belongs once in an {{#if}}.`); continue; }
        if (open.use === undefined) { continue; }
        const span = standalone(source, at, end);
        text(span.from);
        last = Math.max(last, span.to);
        open.other = [];
        continue;
      }
      if (inner !== `/${open.kind}`) { error(at, `${raw} closes nothing: the block open is {{#${open.kind}}} from line ${String(lineOf(source, open.at))}, which ends with {{/${open.kind}}}.`); continue; }
      if (open.use === undefined) { stack.pop(); continue; }
      const span = standalone(source, at, end);
      text(span.from);
      last = Math.max(last, span.to);
      stack.pop();
      into().push({ kind: open.kind, use: open.use, body: open.body, other: open.other ?? [], raw: source.slice(open.from, last) });
      continue;
    }
    const call = CALL.exec(inner);
    const format = FORMATTERS.find((name) => name === call?.[1]);
    const path = call === null ? inner : call[2] ?? '';
    if (!PATH.test(path)) { continue; }
    const found = resolve(path, open.scopes);
    if (found === undefined) { if (call === null || format !== undefined) { missing(path, at, raw); } continue; }
    used.add(found.path);
    if (call !== null && format === undefined) { error(at, `${raw}: there is no formatter "${call[1] ?? ''}"; there are ${FORMATTERS.join(', ')}.`); continue; }
    const arg = call?.[3] ?? call?.[4] ?? call?.[5];
    const wrong = misuse(found.type, path, format, arg);
    if (wrong !== undefined) { error(at, `${raw}: ${wrong}`); continue; }
    text(at);
    last = end;
    into().push({ kind: 'slot', use: { raw, at, ...found, ...(format === undefined ? {} : { format }), ...(arg === undefined ? {} : { arg }) } });
  }
  text(source.length);
  // a block never closed keeps what it holds as text, so nothing of the source is lost
  while (stack.length > 1) {
    const open = stack.pop();
    if (open === undefined) { break; }
    error(open.at, `{{#${open.kind}}} is never closed: end it with {{/${open.kind}}}.`);
    if (open.use !== undefined) { into().push({ kind: 'text', text: source.slice(open.from) }); }
  }
  return { nodes: root.body, used, undeclared, problems };
}

/** Why a slot can't be written this way, or undefined. */
function misuse(type: SlotType, path: string, format: Formatter | undefined, arg: string | undefined): string | undefined {
  if (format === undefined) {
    if (type.kind === 'obj') { return `${path} is a group: write one of its fields ({{${path}.${[...type.fields?.keys() ?? []][0] ?? 'name'}}}).`; }
    if (type.kind === 'list' && (type.item?.kind === 'obj' || type.item?.kind === 'list')) { return `${path} is a list: repeat over it with {{#each ${path}}}…{{/each}}.`; }
    return undefined;
  }
  const takes = TAKES[format];
  if (takes?.includes(type.kind) === false) { return `${format} takes a ${takes.join(' or ')}, and ${path} is a ${type.kind}.`; }
  if (format === 'list' && (type.item?.kind === 'obj' || type.item?.kind === 'list')) { return `list joins plain values, and ${path} is a list of groups: use {{#each ${path}}}.`; }
  if (format === 'money' && arg !== undefined && !/^[A-Z]{3}$/.test(arg)) { return 'money takes a currency code like "USD" or "EUR".'; }
  if (format === 'number' && arg !== undefined && !/^(?:[0-9]|10)$/.test(arg)) { return 'number takes how many decimals, 0 to 10.'; }
  return undefined;
}

// ─── Values in order ───

/** The most items, across nested repeats, one fill writes. */
export const MAX_REPEATS = 5_000;

/** One value while filling: its scope's value and its place in the repeat. */
export interface Frame {
  readonly value: Json | undefined;
  readonly index: number;
}

/** What a source gives in order: text as written, or a slot with its value (undefined when it has none). */
export type Segment = { readonly text: string } | { readonly use: SlotUse; readonly value: Json | undefined };

/** The value a slot stands for. */
export function valueAt(use: Pick<SlotUse, 'up' | 'names' | 'counter'>, frames: readonly Frame[]): Json | undefined {
  const frame = frames[frames.length - 1 - use.up];
  if (frame === undefined) { return undefined; }
  if (use.counter !== undefined) { return use.counter === 'index' ? frame.index : frame.index + 1; }
  let value = frame.value;
  for (const name of use.names) { value = own(value, name); }
  return value === null ? undefined : value;
}

/** Whether a condition holds: false, 0, '', an empty list and no value don't. */
export function holds(value: Json | undefined): boolean {
  return Array.isArray(value) ? value.length > 0 : Boolean(value);
}

/**
 * A source's text and values in order, its repeats and conditions worked out. With `partial`, a slot with no value
 * stays as written (for the model to fill) and its path is added to `unfilled`; without, it gives no value.
 */
export function expand(nodes: readonly SlotNode[], frames: readonly Frame[], partial: boolean, unfilled: Set<string>): Segment[] {
  const out: Segment[] = [];
  let repeats = 0;
  const run = (list: readonly SlotNode[], at: readonly Frame[]): void => {
    for (const node of list) {
      if (node.kind === 'text') { out.push({ text: node.text }); continue; }
      const value = valueAt(node.use, at);
      if (partial && value === undefined) {
        unfilled.add(node.use.path);
        out.push({ text: node.kind === 'slot' ? node.use.raw : node.raw });
        continue;
      }
      if (node.kind === 'slot') { out.push({ use: node.use, value }); continue; }
      if (node.kind === 'if') { run(holds(value) ? node.body : node.other, at); continue; }
      for (const [index, item] of (Array.isArray(value) ? value : []).entries()) {
        repeats += 1;
        if (repeats > MAX_REPEATS) { throw new TooManyRepeats(); }
        run(node.body, [...at, { value: item, index }]);
      }
    }
  };
  run(nodes, frames);
  return out;
}

/** The values repeat a template more than `MAX_REPEATS` times. */
export class TooManyRepeats extends Error {
  constructor() {
    super(`The values repeat the template's blocks more than ${String(MAX_REPEATS)} times; give fewer items.`);
    this.name = 'TooManyRepeats';
  }
}

// ─── Values as text ───

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** A date written by a pattern: YYYY YY, MMMM MMM MM M, DD D, dddd ddd, HH H, hh h, mm, A (times in UTC). */
export function formatDate(value: string, pattern: string): string {
  const date = new Date(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00Z` : value);
  if (Number.isNaN(date.getTime())) { return value; }
  const two = (n: number): string => String(n).padStart(2, '0');
  const month = MONTHS[date.getUTCMonth()] ?? '';
  const day = DAYS[date.getUTCDay()] ?? '';
  const hour = date.getUTCHours();
  const parts: Readonly<Record<string, string>> = {
    YYYY: String(date.getUTCFullYear()), YY: String(date.getUTCFullYear()).slice(-2), MMMM: month, MMM: month.slice(0, 3), MM: two(date.getUTCMonth() + 1), M: String(date.getUTCMonth() + 1),
    DD: two(date.getUTCDate()), D: String(date.getUTCDate()), dddd: day, ddd: day.slice(0, 3),
    HH: two(hour), H: String(hour), hh: two(hour % 12 === 0 ? 12 : hour % 12), h: String(hour % 12 === 0 ? 12 : hour % 12), mm: two(date.getUTCMinutes()), A: hour < 12 ? 'AM' : 'PM',
  };
  return pattern.replace(/YYYY|YY|MMMM|MMM|MM|M|DD|D|dddd|ddd|HH|H|hh|h|mm|A/g, (token) => parts[token] ?? token);
}

/** An amount in a currency. */
export function formatMoney(value: number, currency: string): string {
  try {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(value);
  } catch {
    return `${currency} ${value.toFixed(2)}`;
  }
}

/** A plain JSON value as text. */
function plain(value: Json): string {
  if (typeof value === 'string') { return value; }
  return value === null ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value);
}

/** A slot's value as the text a reader sees, before it is escaped for where it lands. */
export function textOf(use: Pick<SlotUse, 'type' | 'format' | 'arg'>, value: Json | undefined): string {
  if (value === undefined || value === null) { return ''; }
  const { format, arg, type } = use;
  if (format === 'json' || type.kind === 'json') { return JSON.stringify(value); }
  if (Array.isArray(value)) { const item = type.item; return value.map((each) => (item === undefined ? plain(each) : textOf({ type: item }, each))).join(arg ?? ', '); }
  if (typeof value === 'number') {
    if (format === 'number') { return new Intl.NumberFormat('en-US', arg === undefined ? { maximumFractionDigits: 10 } : { minimumFractionDigits: Number(arg), maximumFractionDigits: Number(arg) }).format(value); }
    return format === 'money' || type.kind === 'money' ? formatMoney(value, arg ?? 'USD') : String(value);
  }
  if (typeof value === 'boolean') { return value ? 'Yes' : 'No'; }
  const text = plain(value);
  if (format === 'date') { return formatDate(text, arg ?? 'D MMMM YYYY'); }
  return format === 'upper' ? text.toUpperCase() : format === 'lower' ? text.toLowerCase() : text;
}
