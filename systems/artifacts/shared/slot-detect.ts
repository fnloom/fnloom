/**
 * Slots proposed from the `{{…}}` a source already has, so an artifact becomes a template in one step: the model asks for
 * it with `template_set`'s `detect`, and the app's slot editor starts from it. A type is guessed from how a slot is
 * written and named; the person or the model corrects it.
 */
import { isJsonObject, type Json } from '@fnloom/core';
import { cellsOf, readWorkbook } from './sheet.ts';
import { own } from './slots.ts';
import type { ArtifactValue } from './types.ts';

/** Where slots are written in a source: a sheet's cells, notes and chart titles in order, else the whole text. */
export function slotTexts(value: Pick<ArtifactValue, 'kind' | 'source'>): string {
  const read = value.kind === 'sheet' ? readWorkbook(value.source) : undefined;
  if (read?.ok !== true) { return value.source; }
  return read.book.sheets.flatMap((sheet) => [...cellsOf(sheet).map(({ input }) => String(input)), ...Object.values(sheet.notes ?? {}), ...(sheet.charts ?? []).map((chart) => chart.title)]).join('\n');
}

const TAG = /\{\{([^{}]*)\}\}/g;
const WORD = '[A-Za-z_][A-Za-z0-9_-]*';

/** A gin type a proposed slot starts with, from how it is written and named. */
function guess(name: string, format: string): Record<string, Json> {
  if (format === 'money' || /(?:price|amount|total|cost|fee|tax|budget)$/i.test(name)) { return { name: 'artifacts/Money' }; }
  if (format === 'number' || /(?:qty|quantity|count|percent|rate|number)$/i.test(name)) { return format === '' && /number$/i.test(name) ? { name: 'text' } : { name: 'num' }; }
  if (format === 'date' || /(?:date|day|due|deadline)$/i.test(name)) { return { name: 'date' }; }
  if (format === 'list') { return { name: 'list', generic: { V: { name: 'text' } } }; }
  if (format === 'json') { return { name: 'any' }; }
  if (/(?:logo|photo|picture|image)$/i.test(name)) { return { name: 'artifacts/Picture' }; }
  if (/(?:notes?|summary|description|body|text|details|message|address)$/i.test(name)) { return { name: 'hub/LongText' }; }
  return { name: 'text' };
}

/** A slot being proposed. */
interface Found {
  readonly name: string;
  kind: 'value' | 'list' | 'flag';
  format: string;
  readonly fields: Map<string, Found>;
}

/**
 * Slots proposed from the `{{…}}` a source has: a field per path, a list of groups for each `{{#each}}`, a yes or no for a
 * path only an `{{#if}}` reads. Fields in a repeat are its item's, unless the path is also used outside it. What `slots` already declares keeps its type.
 */
export function detectSlots(source: string, declared: Json | undefined): Json | undefined {
  const top = new Map<string, Found>();
  const scopes: Array<Map<string, Found>> = [top];
  const blocks: Array<'each' | 'if'> = [];
  const add = (path: string, kind: Found['kind'], format: string): Found | undefined => {
    let fields = scopes.at(-1) ?? top;
    const names = path.split('.');
    if (names[0] === 'this') { names.shift(); }
    // a name already found further out is that one
    if (!fields.has(names[0] ?? '')) { fields = [...scopes].reverse().find((scope) => scope.has(names[0] ?? '')) ?? fields; }
    let found: Found | undefined;
    for (const [at, name] of names.entries()) {
      found = fields.get(name) ?? { name, kind: at === names.length - 1 ? kind : 'value', format: '', fields: new Map() };
      fields.set(name, found);
      fields = found.fields;
    }
    if (found === undefined) { return undefined; }
    if (kind === 'list') { found.kind = 'list'; } else if (kind === 'value' && found.kind === 'flag') { found.kind = 'value'; }
    if (format !== '') { found.format = format; }
    return found;
  };
  for (const match of source.matchAll(TAG)) {
    const inner = (match[1] ?? '').trim();
    const block = new RegExp(`^#(each|if)\\s+(${WORD}(?:\\.${WORD})*)$`).exec(inner);
    if (block !== null) {
      const found = add(block[2] ?? '', block[1] === 'each' ? 'list' : 'flag', '');
      blocks.push(block[1] === 'each' ? 'each' : 'if');
      if (block[1] === 'each') { scopes.push(found?.fields ?? new Map<string, Found>()); }
      continue;
    }
    if (inner === '/each' || inner === '/if') { if (blocks.pop() === 'each') { scopes.pop(); } continue; }
    if (inner === 'else') { continue; }
    const use = new RegExp(`^(?:(money|date|number|upper|lower|list|json)\\s+)?(${WORD}(?:\\.${WORD})*)(?:\\s+(?:"[^"]*"|'[^']*'|\\w+))?$`).exec(inner);
    if (use === null || (use[1] === undefined && /\s/.test(inner)) || use[2] === 'this') { continue; }
    add(use[2] ?? '', 'value', use[1] ?? '');
  }
  const typeOf = (found: Found): Record<string, Json> => {
    if (found.kind === 'list') { return { name: 'list', generic: { V: found.fields.size === 0 ? { name: 'text' } : objOf(found.fields, undefined) } }; }
    if (found.fields.size > 0) { return objOf(found.fields, undefined); }
    return found.kind === 'flag' ? { name: 'optional', generic: { T: { name: 'bool' } } } : guess(found.name, found.format);
  };
  const objOf = (fields: ReadonlyMap<string, Found>, given: Json | undefined): Record<string, Json> => ({
    name: 'obj',
    props: Object.fromEntries([
      ...(isJsonObject(given) ? Object.entries(given) : []),
      ...[...fields.values()].filter((found) => own(given, found.name) === undefined).map((found): [string, Json] => [found.name, { type: typeOf(found) }]),
    ]),
  });
  const given = own(declared, 'props');
  const all = objOf(top, given);
  return Object.keys(all['props'] ?? {}).length === 0 ? undefined : all;
}
