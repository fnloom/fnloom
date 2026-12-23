/**
 * Templates on the server: an artifact with a `template` field. Its slots' definition is checked by gin and by what a
 * slot may be, slots are found in the source of any kind, values are checked against them, and
 * the source is filled (`shared/slot-fill.ts` for text, `sheet/slots.ts` for sheets). A template's own source holds
 * slots, not content, so it is checked and drawn filled with its sample values.
 */
import { checkGinValue, isJsonObject, type Json } from '@fnloom/core';
import { encodeValue, g, parseValue } from '@fnloom/sdk';
import { fillText, type Filled } from '../shared/slot-fill.ts';
import { own, readSlots, requiredSlots, sampleOf, slotRows, slotTypes, TooManyRepeats, type SlotType } from '../shared/slots.ts';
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
