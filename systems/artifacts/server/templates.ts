/**
 * Templates on the server: an artifact with a `template` field. Its slots' definition is checked by gin and by what a
 * slot may be, slots are found in the source of any kind (and proposed from it), values are checked against them, and
 * the source is filled (`shared/slot-fill.ts` for text, `sheet/slots.ts` for sheets). A template's own source holds
 * slots, not content, so it is checked and drawn filled with its sample values.
 */
import { checkGinValue, isJsonObject, type Json } from '@fnloom/core';
import { encodeValue, g, parseValue } from '@fnloom/sdk';
import { fillText, type Filled } from '../shared/slot-fill.ts';
import { own, readSlots, requiredSlots, sampleOf, slotRows, slotTypes, TooManyRepeats, words, type SlotType } from '../shared/slots.ts';
import type { ArtifactKind, Problem, TemplateValue } from '../shared/types.ts';
import { fillSheet, readSheetSlots } from './sheet/slots.ts';

/** What is wrong with a slots definition: gin's own words, then what a slot may be. */
export function slotsProblems(slots: Json | undefined): string[] {
  if (slots === undefined) { return []; }
  const { problems } = slotTypes(slots);
  if (problems.length > 0) { return problems; }
  try {
    g.parse(slots);
    return [];
  } catch (error) {
    return [error instanceof Error ? error.message : String(error)];
  }
}

/** The slots a source uses: declared paths in use, undeclared ones, and problems. */
export interface SlotsUsed {
  readonly used: ReadonlySet<string>;
  readonly undeclared: ReadonlySet<string>;
  readonly problems: readonly Problem[];
}

/** Read a source's slots against their types. */
export function slotsUsed(kind: ArtifactKind, source: string, root: SlotType): SlotsUsed {
  return kind === 'sheet' ? readSheetSlots(source, root) : readSlots(source, [{ type: root, path: '' }]);
}

/** The slots declared and never used (a group or list counts as used when any of its fields is). */
export function unusedSlots(root: SlotType, used: ReadonlySet<string>): string[] {
  const paths = [...used];
  return slotRows(root).map((row) => row.path).filter((path) => !paths.some((one) => one === path || one.startsWith(`${path}.`) || one.startsWith(`${path}[]`) || path.startsWith(`${one}.`)));
}

/** Fill a source of any kind. */
export function fill(kind: ArtifactKind, source: string, root: SlotType, values: Json, partial: boolean): Filled {
  return kind === 'sheet' ? fillSheet(source, root, values, partial) : fillText(kind, source, root, values, partial);
}

/** A template's source filled with its sample values: its preview, and made-up ones for the rest. */
export function sampled(kind: ArtifactKind, source: string, template: Pick<TemplateValue, 'slots' | 'preview'>): Filled {
  const { root } = slotTypes(template.slots);
  try {
    return fill(kind, source, root, sampleOf(root, '', template.preview), false);
  } catch (error) {
    if (!(error instanceof TooManyRepeats)) { throw error; }
    return { source, unfilled: [], problems: [{ severity: 'error', message: `The preview values are too many: ${error.message}` }] };
  }
}

/** The problems of a template's slots in its source. */
export function templateProblems(kind: ArtifactKind, source: string, template: Pick<TemplateValue, 'slots' | 'preview'>): Problem[] {
  const { root, problems } = slotTypes(template.slots);
  const found = slotsUsed(kind, source, root);
  const unused = unusedSlots(root, found.used);
  return [
    ...problems.map((message) => ({ severity: 'error' as const, message })),
    ...found.problems,
    ...sampled(kind, source, template).problems,
    ...(unused.length === 0 ? [] : [{ severity: 'warning' as const, message: `The template doesn't use ${unused.length === 1 ? 'the slot' : 'the slots'} ${unused.slice(0, 8).join(', ')}${unused.length > 8 ? ' and more' : ''}: write {{${unused[0] ?? ''}}} where ${unused.length === 1 ? 'it goes' : 'each goes'}, or take ${unused.length === 1 ? 'it' : 'them'} out of slots.` }]),
  ];
}

/** Values checked against a template's slots: as they are filled in, or the problems by field. With `partial`, what is missing is fine. */
export function checkValues(slots: Json | undefined, values: Json, partial: boolean): { ok: true; values: Json } | { ok: false; problems: Array<{ path: string; message: string }> } {
  const { root } = slotTypes(slots);
  const problems: Array<{ path: string; message: string }> = [];
  if (!isJsonObject(values)) { return { ok: false, problems: [{ path: 'values', message: 'values is an object: a field per slot.' }] }; }
  const props = own(slots, 'props');
  const out: Array<[string, Json]> = [];
  for (const [name, value] of Object.entries(values)) {
    const def = root.fields?.has(name) === true ? own(own(props, name), 'type') : undefined;
    if (def === undefined) { problems.push({ path: `values.${name}`, message: `The template has no slot ${name}: its slots are ${[...root.fields?.keys() ?? []].join(', ') || 'none'}.` }); continue; }
    if (value === null && root.fields?.get(name)?.required === false) { continue; }
    const type = g.parse(def);
    const checked = checkGinValue(type, value);
    if (!checked.ok) { problems.push(...checked.problems.map((problem) => ({ path: ['values', name, problem.path].filter((part) => part !== '').join('.'), message: problem.message }))); continue; }
    out.push([name, encodeValue(type, parseValue(type, checked.value))]);
  }
  if (!partial) {
    for (const name of requiredSlots(root)) {
      if (!Object.hasOwn(values, name)) { problems.push({ path: `values.${name}`, message: `${name} is missing${root.fields?.get(name)?.docs === '' ? '' : ` (${root.fields?.get(name)?.docs ?? ''})`}: give it, or make the artifact with fill "model" and write it after.` }); }
    }
  }
  return problems.length > 0 ? { ok: false, problems } : { ok: true, values: Object.fromEntries(out) };
}

// ─── Proposing slots ───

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
      ...[...fields.values()].filter((found) => own(given, found.name) === undefined).map((found): [string, Json] => [found.name, { docs: words(found.name), type: typeOf(found) }]),
    ]),
  });
  const given = own(declared, 'props');
  const all = objOf(top, given);
  return Object.keys(all['props'] ?? {}).length === 0 ? undefined : all;
}
