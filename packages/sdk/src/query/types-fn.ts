/**
 * The `types` fn's answer (Phil's follow-up, 2026-12-12): where data lives and what it looks like, under a character
 * budget, by progressive disclosure. The same renderer answers the hub's data and every query source's types (a
 * database's tables) through `hub/records_types`, so both read alike.
 *
 * The first level that fits the budget wins:
 *
 * 1. every type, every field and every field detail: `@aeye/query`'s own `describeType` (kind, choices, format,
 *    range, nullability, description, relations, indexes, row counts);
 * 2. every type and field, each field with its kind and ref only (descriptions cut);
 * 3. every type and its field names;
 * 4. the types only (name, one line on what it is, how many rows).
 *
 * If even level 4 doesn't fit, types are listed in order until the budget and the rest counted. Whatever is left out
 * is said (`omitted`: counts and characters), with calls of `types` that would show it (`more`): the biggest left-out
 * types first, a few at a time, each sized to fit the budget (a type too big alone is split by its fields).
 *
 * `types` (by any name a type answers to) and `fields` (`<type>.<field>`, or field names alone with one type) narrow
 * the answer and start again at level 1.
 */
import { describeType, type QueryEngine, type Registry, type Type } from '@aeye/query';
import type { TypesAnswer, TypesArgs, TypesLevel, TypesMore, TypesPlace } from './shapes.ts';

/** One field of a type, as each level shows it. */
export interface TypeField {
  readonly name: string;
  /** Level 1: its whole `describeType` line (`  - due: date (nullable) — Due: when it is due`). */
  readonly line: string;
  /** Level 2: its name and kind (and the type a ref points at). */
  readonly short: string;
}

/** One type of a source, ready for every level. */
export interface TypeEntry {
  /** Where it lives: `hub`, or a database instance (`main`). */
  readonly source: string;
  /** The heading its group is listed under (`Hub data: tasks`, `Database main (Shop)`). */
  readonly group: string;
  /** Its name in queries (`tasks.Task`, `orders`). */
  readonly name: string;
  /** Other names it answers to in `types` and `fields` (`tasks/Task`, `database/main.orders`). */
  readonly aliases: readonly string[];
  /** One line on what it is. */
  readonly about: string;
  /** How many rows (records) it has, when known. */
  readonly count?: number | undefined;
  /** Level 1: the `describeType` lines before its fields. */
  readonly head: readonly string[];
  readonly fields: readonly TypeField[];
  /** Level 1: the `describeType` lines after its fields (relations, indexes). */
  readonly tail: readonly string[];
}

/** What a field line reads like: `  - name: …`. */
const FIELD_LINE = /^ {2}- ([^:]+): (.*)$/;

/**
 * Types of an engine as entries: each one's `describeType` (with its backing, from the engine's registry), split into
 * the lines before its fields, a line per field and the lines after. `about` and `count` default to the type's own.
 */
export function typeEntriesOf(
  engine: QueryEngine | Registry, types: readonly Type[],
  where: { readonly source: string; readonly group: string; readonly about?: (type: Type) => string | undefined; readonly aliases?: (type: Type) => readonly string[] },
): TypeEntry[] {
  const registry = 'registry' in engine ? engine.registry : engine;
  return types.map((type) => {
    const lines = describeType(type, registry.backing(type.name)).split('\n');
    const at = lines.indexOf('fields:');
    const head = at < 0 ? lines : lines.slice(0, at);
    const rest = at < 0 ? [] : lines.slice(at + 1);
    const fields: TypeField[] = [];
    let index = 0;
    for (; index < rest.length; index += 1) {
      const match = FIELD_LINE.exec(rest[index] ?? '');
      if (match === null) { break; }
      const name = match[1] ?? '';
      const tag = (match[2] ?? '').split(' — ')[0]?.replace(/\s*\(nullable\)/, '').replace(/\s*\[[^\]]*\]/g, '').trim() ?? '';
      fields.push({ name, line: rest[index] ?? '', short: `${name}: ${tag}` });
    }
    const about = where.about?.(type) ?? head[1] ?? '';
    return {
      source: where.source, group: where.group, name: type.name, aliases: where.aliases?.(type) ?? [],
      about, count: type.count, head, fields, tail: rest.slice(index),
    };
  });
}

/** How a `types` answer is written: the budget, what was asked, and the fn that `more` calls name. */
export interface TypesRequest {
  readonly budget: number;
  readonly args: Pick<TypesArgs, 'source' | 'types' | 'fields'>;
  /** Every place the entries live (a place with no types shown is left out of the answer unless nothing was narrowed). */
  readonly places: readonly TypesPlace[];
}

/** A type with only some of its fields (a `fields` request), or all of them. */
interface Picked {
  readonly entry: TypeEntry;
  readonly fields: readonly TypeField[];
  /** Whether `fields` narrowed it. */
  readonly narrowed: boolean;
}

/** Whether an entry answers to a name: its own, one of its aliases, or `<source>.<name>`. */
function answersTo(entry: TypeEntry, name: string): boolean {
  return entry.name === name || entry.aliases.includes(name) || `${entry.source}.${entry.name}` === name;
}

/** The names an entry answers to, longest first (so `tasks.Task.due` finds `tasks.Task`, not `tasks`). */
function namesOf(entry: TypeEntry): string[] {
  return [entry.name, ...entry.aliases, `${entry.source}.${entry.name}`].sort((a, b) => b.length - a.length);
}

/**
 * The types and fields asked for, and the names that matched nothing. With `fields`, only the types they name, each
 * narrowed to them; a bare field name belongs to the one type in `types`.
 */
function pick(entries: readonly TypeEntry[], args: TypesRequest['args']): { picked: Picked[]; unknown: string[] } {
  const named = args.types ?? [];
  const typed = named.length === 0 ? [...entries] : entries.filter((one) => named.some((name) => answersTo(one, name)));
  const unknown = named.filter((name) => !entries.some((one) => answersTo(one, name)));
  const asked = args.fields ?? [];
  if (asked.length === 0) { return { picked: typed.map((one) => ({ entry: one, fields: one.fields, narrowed: false })), unknown }; }
  const wanted = new Map<TypeEntry, Set<string>>();
  const [only] = typed;
  for (const given of asked) {
    let target: TypeEntry | undefined;
    let field = given;
    for (const one of entries) {
      const prefix = namesOf(one).find((name) => given.startsWith(`${name}.`));
      if (prefix !== undefined) { target = one; field = given.slice(prefix.length + 1); break; }
    }
    if (target === undefined && named.length > 0 && typed.length === 1) { target = only; }
    if (target === undefined || !target.fields.some((one) => one.name === field)) { unknown.push(given); continue; }
    const set = wanted.get(target) ?? new Set<string>();
    set.add(field);
    wanted.set(target, set);
  }
  const picked = entries.flatMap((one): Picked[] => {
    const set = wanted.get(one);
    return set === undefined ? [] : [{ entry: one, fields: one.fields.filter((field) => set.has(field.name)), narrowed: true }];
  });
  return { picked, unknown };
}

/** A count in words: `1 record`, `12 records`. */
function counted(count: number | undefined, unit: string): string {
  return count === undefined ? '' : ` (${String(count)} ${unit}${count === 1 ? '' : 's'})`;
}

/** One type at a level. */
function typeText(one: Picked, level: TypesLevel, unit: string): string {
  const { entry: type, fields } = one;
  switch (level) {
    case 1: return [...type.head, 'fields:', ...fields.map((field) => field.line), ...(one.narrowed ? [] : type.tail)].join('\n');
    case 2: return [`## ${type.name}: ${type.about}${counted(type.count, unit)}`, `fields: ${fields.map((field) => field.short).join(', ')}`].join('\n');
    case 3: return [`## ${type.name}: ${type.about}${counted(type.count, unit)}`, `fields: ${fields.map((field) => field.name).join(', ')}`].join('\n');
    case 4: return `- ${type.name}: ${type.about}${counted(type.count, unit)}`;
  }
}

/** Types grouped under their headings, in order, at a level; `upTo` stops at that many types. */
function render(picked: readonly Picked[], level: TypesLevel, unit: string, upTo = picked.length): string {
  const parts: string[] = [];
  let group: string | undefined;
  for (const one of picked.slice(0, upTo)) {
    if (one.entry.group !== group) {
      group = one.entry.group;
      parts.push(`# ${group}`);
    }
    parts.push(typeText(one, level, unit));
  }
  return parts.join(level === 4 ? '\n' : '\n\n');
}

/** How many types fit at level 4 within a budget, in order (at least none). */
function fitting(picked: readonly Picked[], budget: number, unit: string): number {
  let low = 0;
  let high = picked.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (render(picked, 4, unit, mid).length <= budget) { low = mid; } else { high = mid - 1; }
  }
  return low;
}

/** The most `more` calls an answer suggests. */
const MORE_MAX = 5;
/** The most types one `more` call names. */
const MORE_TYPES = 6;

/**
 * Calls that show what was left out at full detail, the biggest first, each fitting `budget`: several types per call
 * while they fit together, a type too big alone split into calls by its fields.
 */
function moreCalls(left: readonly Picked[], budget: number, source: string | undefined, unit: string): TypesMore[] {
  // each type's size at full detail, with room for its group's heading and the gaps between types
  const sized = left.map((one) => ({ one, size: typeText({ ...one, fields: one.entry.fields, narrowed: false }, 1, unit).length + one.entry.group.length + 6 })).sort((a, b) => b.size - a.size);
  const calls: TypesMore[] = [];
  const at = source === undefined ? {} : { source };
  let batch: Array<(typeof sized)[number]> = [];
  let size = 0;
  const flush = (): void => {
    if (batch.length === 0) { return; }
    const names = batch.map((item) => item.one.entry.name);
    const fields = batch.reduce((sum, item) => sum + item.one.entry.fields.length, 0);
    const [first] = batch;
    calls.push({
      args: { ...(first === undefined ? at : { source: first.one.entry.source }), types: names },
      gives: batch.length === 1 && first !== undefined
        ? `all ${String(first.one.entry.fields.length)} fields of ${first.one.entry.name} with every detail`
        : `every field with every detail of ${names.join(', ')} (${String(fields)} fields)`,
    });
    batch = [];
    size = 0;
  };
  for (const item of sized) {
    if (calls.length >= MORE_MAX) { break; }
    if (item.size > budget) {
      flush();
      // too big alone: its fields, a share of the budget at a time
      const { entry: type } = item.one;
      // its head, its group's heading and the `fields:` line, then a line per field
      const fixed = type.head.join('\n').length + type.group.length + 20;
      let chunk: string[] = [];
      let chunkSize = fixed;
      for (const field of type.fields) {
        if (chunk.length > 0 && chunkSize + field.line.length + 1 > budget) {
          calls.push({ args: { source: type.source, types: [type.name], fields: chunk.map((name) => `${type.name}.${name}`) }, gives: `${String(chunk.length)} fields of ${type.name} with every detail (${chunk[0] ?? ''} to ${chunk[chunk.length - 1] ?? ''})` });
          chunk = [];
          chunkSize = fixed;
          if (calls.length >= MORE_MAX) { break; }
        }
        chunk.push(field.name);
        chunkSize += field.line.length + 1;
      }
      if (chunk.length > 0 && calls.length < MORE_MAX) {
        calls.push({ args: { source: type.source, types: [type.name], fields: chunk.map((name) => `${type.name}.${name}`) }, gives: `${String(chunk.length)} fields of ${type.name} with every detail (${chunk[0] ?? ''} to ${chunk[chunk.length - 1] ?? ''})` });
      }
      continue;
    }
    // one call keeps to one source, so its args name it
    const [head] = batch;
    if (batch.length >= MORE_TYPES || size + item.size + 2 > budget || (head !== undefined && head.one.entry.source !== item.one.entry.source)) { flush(); }
    batch.push(item);
    size += item.size + 2;
  }
  if (calls.length < MORE_MAX) { flush(); }
  return calls.slice(0, MORE_MAX);
}

/**
 * The `types` answer for some entries: the first level whose text fits the budget, what it left out, and the calls
 * that show the rest. `unit` names a row in counts (`record` for the hub's data, `row` for a database).
 */
export function renderTypes(entries: readonly TypeEntry[], request: TypesRequest, unit = 'row'): TypesAnswer {
  const { picked, unknown } = pick(entries, request.args);
  const budget = request.budget;
  const full = render(picked, 1, unit);
  const fieldCount = picked.reduce((sum, one) => sum + one.fields.length, 0);
  const narrowed = (request.args.types ?? []).length > 0 || (request.args.fields ?? []).length > 0;
  const places = request.places.filter((place) => !narrowed || picked.some((one) => one.entry.source === place.source));
  const extra = unknown.length === 0 ? {} : { unknown };
  if (picked.length === 0) {
    return { places, level: 1, text: unknown.length === 0 ? 'No types here.' : 'None of those types or fields is here (or you may not see them).', shown: { types: 0, fields: 0 }, budget, ...extra };
  }
  for (const level of [1, 2, 3, 4] as const) {
    const text = level === 1 ? full : render(picked, level, unit);
    if (text.length > budget) { continue; }
    if (level === 1) { return { places, level, text, shown: { types: picked.length, fields: fieldCount }, budget, ...extra }; }
    const listed = level === 4 ? 0 : fieldCount;
    return {
      places, level, text, shown: { types: picked.length, fields: listed }, budget,
      omitted: { types: 0, fields: fieldCount - listed, details: listed, chars: Math.max(0, full.length - text.length) },
      more: moreCalls(picked, budget, request.args.source, unit), ...extra,
    };
  }
  // not even the types alone fit: as many as do, in order, and the rest counted
  const upTo = fitting(picked, budget, unit);
  const text = render(picked, 4, unit, upTo);
  const left = picked.slice(upTo);
  const leftFields = left.reduce((sum, one) => sum + one.fields.length, 0);
  return {
    places, level: 4, text, shown: { types: upTo, fields: 0 }, budget,
    omitted: { types: left.length, fields: fieldCount, details: 0, chars: Math.max(0, full.length - text.length) },
    more: [
      ...(left.length === 0 ? [] : [{ args: { ...(request.args.source === undefined ? {} : { source: request.args.source }), types: left.slice(0, MORE_TYPES * 4).map((one) => one.entry.name) }, gives: `${String(left.length)} more types (${String(leftFields)} fields), listed by name` }]),
      ...moreCalls(picked.slice(0, upTo), budget, request.args.source, unit),
    ].slice(0, MORE_MAX),
    ...extra,
  };
}
