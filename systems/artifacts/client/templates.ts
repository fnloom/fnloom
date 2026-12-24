/**
 * The client's template logic, apart from any component: the slot editor's rows from a slots definition and back (a
 * type it doesn't offer is kept as it is), the source a template shows (filled with its sample values), and whether a
 * person fills it in a form or the agent writes it.
 */
import { isJsonObject, type Json } from '@fnloom/core';
import { detectSlots, slotTexts } from '../shared/slot-detect.ts';
import { fillText } from '../shared/slot-fill.ts';
import { own, readSlots, requiredSlots, sampleOf, slotTypes } from '../shared/slots.ts';
import type { ArtifactValue, TemplateValue } from '../shared/types.ts';

/** The types the slot editor offers, in words. */
export const SLOT_CHOICES = [
  { value: 'text', label: 'Text' }, { value: 'long', label: 'Long text' }, { value: 'markdown', label: 'Formatted text' }, { value: 'num', label: 'Number' }, { value: 'money', label: 'Money' },
  { value: 'date', label: 'Date' }, { value: 'timestamp', label: 'Date and time' }, { value: 'bool', label: 'Yes or no' }, { value: 'enum', label: 'Choice' }, { value: 'image', label: 'Picture' },
  { value: 'list', label: 'List' }, { value: 'texts', label: 'List of words' }, { value: 'obj', label: 'Group' }, { value: 'json', label: 'Data (JSON)' },
] as const;
export type SlotChoice = (typeof SLOT_CHOICES)[number]['value'];

/** The gin type each choice without fields of its own is. */
const DEFS: Readonly<Record<Exclude<SlotChoice, 'list' | 'obj' | 'enum'>, Json>> = {
  text: { name: 'text' }, long: { name: 'hub/LongText' }, markdown: { name: 'artifacts/Markdown' }, num: { name: 'num' }, money: { name: 'artifacts/Money' }, date: { name: 'date' }, timestamp: { name: 'timestamp' },
  bool: { name: 'bool' }, image: { name: 'artifacts/Picture' }, texts: { name: 'list', generic: { V: { name: 'text' } } }, json: { name: 'any' },
};

/** One slot in the editor. */
export interface SlotDraft {
  readonly name: string;
  readonly type: SlotChoice;
  /** What the form asks with. */
  readonly label: string;
  readonly required: boolean;
  /** An enum's choices, separated by commas. */
  readonly options: string;
  /** A list's or group's fields. */
  readonly fields: readonly SlotDraft[];
  /** What it shows as a sample, as typed ('' for one made up); a list's fields show its first item's. */
  readonly sample: string;
  /** The definition it was read from, kept while its type isn't changed (its limits, its default). */
  readonly was: { readonly type: SlotChoice; readonly def: Json; readonly prop: Json } | undefined;
}

/** A definition without its optional wrapper. */
function bare(def: Json | undefined): { def: Json | undefined; required: boolean } {
  const name = own(def, 'name');
  return name === 'optional' || name === 'nullable' ? { def: bare(own(own(def, 'generic'), 'T')).def, required: false } : { def, required: true };
}

/** The object a list repeats, or the group itself. */
function fieldsDef(def: Json | undefined): Json | undefined {
  return own(def, 'name') === 'list' ? bare(own(own(def, 'generic'), 'V')).def : def;
}

/** The editor's choice for a definition. */
function choiceOf(def: Json | undefined): SlotChoice {
  const name = own(def, 'name');
  if (name === 'list') { return own(fieldsDef(def), 'name') === 'obj' ? 'list' : 'texts'; }
  if (name === 'obj' || name === 'enum') { return name; }
  for (const { value } of SLOT_CHOICES) {
    if (value !== 'list' && value !== 'obj' && value !== 'enum' && value !== 'texts' && own(DEFS[value], 'name') === name) { return value; }
  }
  return 'text';
}

/** An enum's values, as the editor's field writes them. */
function optionsOf(def: Json | undefined): string {
  const values = own(own(def, 'options'), 'values');
  return isJsonObject(values) ? Object.values(values).map(String).join(', ') : '';
}

/** The choices typed in the editor's field. */
function choicesIn(text: string): string[] {
  return [...new Set(text.split(',').map((one) => one.trim()).filter((one) => one !== ''))];
}

/** A sample value as the editor's field shows it. */
function sampleText(value: Json | undefined): string {
  if (Array.isArray(value)) { return value.every((one) => typeof one !== 'object') ? value.map(String).join(', ') : ''; }
  return value === undefined || value === null || typeof value === 'object' ? '' : String(value);
}

/** What was typed as a type's sample value, or undefined when it isn't one. */
function sampleValue(type: SlotChoice, text: string): Json | undefined {
  const typed = text.trim();
  switch (type) {
    case 'num': case 'money': return Number.isFinite(Number(typed)) ? Number(typed) : undefined;
    case 'bool': return typed === 'true';
    case 'date': return /^\d{4}-\d{2}-\d{2}$/.test(typed) && !Number.isNaN(Date.parse(typed)) ? typed : undefined;
    case 'timestamp': return Number.isNaN(Date.parse(typed)) ? undefined : new Date(typed).toISOString();
    case 'texts': return choicesIn(typed);
    case 'text': case 'long': case 'markdown': case 'enum': case 'image': return text;
    case 'list': case 'obj': case 'json': return undefined;
  }
}

/** What stands in for a slot without a sample of its own, for its field's hint. */
export function madeUp(draft: SlotDraft): string {
  return sampleText(sampleOf(slotTypes({ name: 'obj', props: { [draft.name]: { type: defOf(draft) } } }).root.fields?.get(draft.name) ?? { kind: 'text', docs: '', required: false }, draft.name));
}

/** The sample values of the rows, over the ones the template had: what no row shows (a list's later items, data) stays. */
export function previewOf(drafts: readonly SlotDraft[], had: Json | undefined): Json | undefined {
  const values = Object.fromEntries(drafts.flatMap((draft): Array<[string, Json]> => {
    const before = own(had, draft.name);
    const value = sampleFor(draft, before);
    return value === undefined ? [] : [[draft.name, value]];
  }));
  return Object.keys(values).length === 0 ? undefined : values;
}

function sampleFor(draft: SlotDraft, before: Json | undefined): Json | undefined {
  // a type that was changed has no use for what the old one showed
  const kept = draft.was === undefined || draft.was.type === draft.type ? before : undefined;
  if (draft.type === 'obj') { return previewOf(draft.fields, kept); }
  if (draft.type === 'list') {
    const [head, ...rest] = Array.isArray(kept) ? kept : [];
    const first = previewOf(draft.fields, head);
    return first === undefined ? (rest.length === 0 ? undefined : rest) : [first, ...rest];
  }
  if (draft.type === 'json' || (kept !== undefined && sampleText(kept) === draft.sample)) { return kept; }
  return draft.sample.trim() === '' ? undefined : sampleValue(draft.type, draft.sample);
}

/** The editor's rows of a slots definition, with the template's sample values. */
export function draftsOf(slots: Json | undefined, preview?: Json): SlotDraft[] {
  const props = own(slots, 'props');
  if (!isJsonObject(props)) { return []; }
  return Object.entries(props).map(([name, prop]): SlotDraft => {
    const { def, required } = bare(own(prop, 'type'));
    const type = choiceOf(def);
    const docs = own(prop, 'docs');
    const sample = own(preview, name);
    return {
      name, type, required, label: typeof docs === 'string' ? docs : '', options: optionsOf(def), fields: type === 'list' || type === 'obj' ? draftsOf(fieldsDef(def), type === 'obj' ? sample : Array.isArray(sample) ? sample[0] : undefined) : [], sample: type === 'list' || type === 'obj' ? '' : sampleText(sample),
      was: def === undefined ? undefined : { type, def, prop },
    };
  });
}

/** A row's type as gin holds it. */
function defOf(draft: SlotDraft): Json {
  const kept = draft.was !== undefined && draft.was.type === draft.type ? draft.was.def : undefined;
  switch (draft.type) {
    case 'obj': return slotsOf(draft.fields);
    case 'list': return { ...(isJsonObject(kept) ? kept : {}), name: 'list', generic: { V: slotsOf(draft.fields) } };
    case 'enum':
      return kept !== undefined && optionsOf(kept) === draft.options ? kept
        : { name: 'enum', generic: { V: { name: 'text' } }, options: { values: Object.fromEntries(choicesIn(draft.options).map((value) => [value, value])) } };
    case 'text': case 'long': case 'markdown': case 'num': case 'money': case 'date': case 'timestamp': case 'bool': case 'image': case 'texts': case 'json':
      return kept ?? DEFS[draft.type];
  }
}

/** The slots definition of the editor's rows. */
export function slotsOf(drafts: readonly SlotDraft[]): { [key: string]: Json } {
  return {
    name: 'obj',
    props: Object.fromEntries(drafts.map((draft): [string, Json] => {
      const type = defOf(draft);
      const start = draft.was !== undefined && draft.was.type === draft.type ? own(draft.was.prop, 'default') : undefined;
      const label = draft.label.trim();
      return [draft.name, { ...(label === '' ? {} : { docs: label }), type: draft.required ? type : { name: 'optional', generic: { T: type } }, ...(start === undefined ? {} : { default: start }) }];
    })),
  };
}

/** The types whose sample has to be written one way. */
const SAMPLED: ReadonlySet<SlotChoice> = new Set(['num', 'money', 'date', 'timestamp']);

/** Why the rows can't be saved yet, or ''. */
export function draftProblem(drafts: readonly SlotDraft[], within = ''): string {
  for (const draft of drafts) {
    const path = `${within}${draft.name}`;
    if (draft.type === 'enum' && choicesIn(draft.options).length === 0) { return `Give ${path} its choices, separated by commas.`; }
    if ((draft.type === 'list' || draft.type === 'obj') && draft.fields.length === 0) { return `${path} has no slots of its own in the source: make it a list of words, or write some first.`; }
    if (draft.sample.trim() !== '' && SAMPLED.has(draft.type) && sampleValue(draft.type, draft.sample) === undefined) { return `The sample for ${path} isn't a ${draft.type === 'date' ? 'date like 2026-03-01' : draft.type === 'timestamp' ? 'date and time like 2026-03-01T09:00' : 'number'}.`; }
    const inner = draftProblem(draft.fields, `${path}.`);
    if (inner !== '') { return inner; }
  }
  return '';
}

/** The slots to start editing with: the ones it has, and each {{…}} of its source that isn't one yet. */
export function startSlots(value: Pick<ArtifactValue, 'kind' | 'source' | 'template'>): Json | undefined {
  return detectSlots(slotTexts(value), value.template?.slots);
}

/** The {{…}} a source uses that the rows don't have. */
export function openSlots(value: Pick<ArtifactValue, 'kind' | 'source'>, drafts: readonly SlotDraft[]): string[] {
  const { root } = slotTypes(slotsOf(drafts));
  const wanted = new Set(slotTypes(detectSlots(slotTexts(value), undefined)).root.fields?.keys() ?? []);
  return [...readSlots(slotTexts(value), [{ type: root, path: '' }]).undeclared].filter((path) => wanted.has(path.split('.')[0] ?? ''));
}

/** A template's source filled with its sample values, as the page shows it; a sheet's stays as it is (the hub draws its picture). */
export function sampleSource(value: Pick<ArtifactValue, 'kind' | 'template'>, source: string): string {
  if (value.kind === 'sheet' || value.template?.slots === undefined) { return source; }
  const { root } = slotTypes(value.template.slots);
  try {
    return fillText(value.kind, source, root, sampleOf(root, '', value.template.preview)).source;
  } catch {
    // more sample values than a fill writes: the template's own text
    return source;
  }
}

/** What a person filling a form reads under a slot whose template says nothing of it: the types' own docs are written for models. */
const HINTS: Readonly<Record<string, string>> = {
  'artifacts/Money': 'An amount, such as 1200.50.',
  'artifacts/Picture': 'The picture shown there.',
  'artifacts/Markdown': 'Markdown is formatted: headings, lists, bold.',
  'hub/LongText': 'It may run over many lines.',
};

/** A template's slots as its form asks for them: a slot without docs whose type has a plain hint gets it, at any depth. */
export function formSlots(def: Json | undefined): Json | undefined {
  if (!isJsonObject(def)) { return def; }
  const { props, generic } = def;
  return {
    ...def,
    ...(isJsonObject(generic) ? { generic: Object.fromEntries(Object.entries(generic).map(([key, inner]) => [key, formSlots(inner) ?? inner])) } : {}),
    ...(isJsonObject(props) ? { props: Object.fromEntries(Object.entries(props).map(([key, prop]) => [key, hinted(prop)])) } : {}),
  };
}

/** One slot with its hint, when it has no docs. */
function hinted(prop: Json): Json {
  if (!isJsonObject(prop)) { return prop; }
  const type = formSlots(prop['type']);
  const name = own(bare(type).def, 'name');
  const hint = typeof name === 'string' ? own(HINTS, name) : undefined;
  return { ...prop, ...(type === undefined ? {} : { type }), ...(typeof hint === 'string' && (prop['docs'] ?? '') === '' ? { docs: hint } : {}) };
}

/** How a template is filled: whether it has slots at all, and whether a person must give some (then the form comes first). */
export function filling(template: TemplateValue | undefined): { form: boolean; formFirst: boolean } {
  const { root } = slotTypes(template?.slots);
  return { form: (root.fields?.size ?? 0) > 0, formFirst: requiredSlots(root).length > 0 };
}
