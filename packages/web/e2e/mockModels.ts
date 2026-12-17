/**
 * The mock hub's models list (`modelList`, the list `models`): its admin's models and a couple of hundred more, as a
 * router's list is, searched, filtered, sorted and paged as the hub does (by the list's fields), so the Models tab shows
 * the filters and Show more working.
 */
import { LIST_FIELDS, offeredInChat, priceBand, wantsDeprecated, withoutDeprecated, type Filter, type FilterValue, type ListQuery, type ModelInfo, type ModelListRow, type ModelRole, type Page } from '@fnloom/core';

const FAMILIES = [
  { maker: 'acme', name: 'Acme', abilities: ['chat', 'tools', 'structured'] },
  { maker: 'nimbus', name: 'Nimbus', abilities: ['chat', 'tools', 'vision', 'reasoning'] },
  { maker: 'quill', name: 'Quill', abilities: ['chat'] },
  { maker: 'lumen', name: 'Lumen', abilities: ['chat', 'vision'] },
  { maker: 'vector', name: 'Vector Embed', abilities: ['embedding'] },
  { maker: 'echo', name: 'Echo', abilities: ['hearing'] },
] as const;
const SIZES = ['Mini', 'Small', 'Medium', 'Large', 'Pro', 'Ultra'] as const;
const PROVIDERS = ['openrouter', 'openai', 'anthropic', 'google'] as const;

/** A couple of hundred made-up models over several providers, each with a price and context size. */
export function moreModels(): ModelInfo[] {
  const out: ModelInfo[] = [];
  for (const [f, family] of FAMILIES.entries()) {
    for (const [s, size] of SIZES.entries()) {
      for (let version = 1; version <= 6; version++) {
        const provider = PROVIDERS[(f + s + version) % PROVIDERS.length] ?? 'openrouter';
        const input = (f + 1) * (s + 1) * version % 7 === 0 ? 0 : Math.round(((s + 1) * (s + 1) * 0.15 + version * 0.05) * 100) / 100;
        out.push({
          id: `${family.maker}/${family.maker}-${size.toLowerCase()}-${String(version)}`, provider, name: `${family.name} ${size} ${String(version)}`,
          contextWindow: [8_192, 32_768, 128_000, 200_000, 1_000_000][(s + version) % 5], pricing: { input, output: Math.round(input * 4 * 100) / 100 },
          capabilities: [...family.abilities, ...(version % 3 === 0 && family.maker !== 'vector' ? ['reasoning'] : [])],
          ...(version === 1 && s === 0 ? { deprecated: true } : {}),
        });
      }
    }
  }
  return out;
}

/** A row's value for a field, as the hub's models list reads it. */
function read(row: ModelListRow, field: string): string | number | boolean | readonly string[] | undefined {
  switch (field) {
    case 'name': return row.name;
    case 'provider': return row.provider;
    case 'can': return row.capabilities;
    case 'band': return priceBand(row);
    case 'input': return row.pricing?.input;
    case 'output': return row.pricing?.output;
    case 'context': return row.contextWindow;
    case 'inPicker': return offeredInChat(row);
    case 'inRole': return row.roles.length > 0;
    case 'deprecated': return row.deprecated === true;
    default: return undefined;
  }
}

/** Whether one value passes a filter. */
function passes(value: string | number | boolean | undefined, filter: Filter): boolean {
  const same = (other: FilterValue): boolean => String(value).toLowerCase() === String(other).toLowerCase();
  switch (filter.op) {
    case 'is': return same(filter.value);
    case 'isNot': return !same(filter.value);
    case 'contains': return String(value ?? '').toLowerCase().includes(String(filter.value).toLowerCase());
    case 'in': return filter.values.some(same);
    case 'notIn': return !filter.values.some(same);
    case 'gt': return typeof value === 'number' && value > Number(filter.value);
    case 'gte': return typeof value === 'number' && value >= Number(filter.value);
    case 'lt': return typeof value === 'number' && value < Number(filter.value);
    case 'lte': return typeof value === 'number' && value <= Number(filter.value);
    case 'between': return typeof value === 'number' && value >= Number(filter.from) && value <= Number(filter.to);
    case 'empty': return value === undefined || value === '';
    case 'notEmpty': return value !== undefined && value !== '';
    case 'has': return same(filter.value);
    case 'hasAny': return filter.values.some(same);
    case 'hasNone': return !filter.values.some(same);
    case 'hasAll': return filter.values.every(same);
  }
}

/** Whether a row passes a filter (a list field passes when any of its values does, or for `isNot`/`notIn`, all do). */
function rowPasses(row: ModelListRow, filter: Filter): boolean {
  const value = read(row, filter.field);
  if (Array.isArray(value)) {
    const values: readonly string[] = value;
    if (filter.op === 'hasAll') { return filter.values.every((wanted) => values.includes(String(wanted))); }
    return filter.op === 'isNot' || filter.op === 'notIn' || filter.op === 'hasNone' ? values.every((one) => passes(one, filter)) : values.some((one) => passes(one, filter));
  }
  return passes(typeof value === 'object' ? undefined : value, filter);
}

/** One page of the models list for a query. */
export function modelListPage(models: readonly ModelInfo[], roles: ReadonlyMap<string, readonly ModelRole[]>, query: ListQuery): Page<ModelListRow> {
  const words = (query.text ?? '').toLowerCase().split(/\s+/).filter((word) => word !== '');
  // as the hub: deprecated models only when the query asks for them
  const rows = withoutDeprecated(models, { includeDeprecated: wantsDeprecated(query) }).map((model): ModelListRow => ({ ...model, roles: [...(roles.get(model.id) ?? [])] }))
    .filter((row) => words.every((word) => `${row.name} ${row.id} ${row.provider} ${row.capabilities.join(' ')}`.toLowerCase().includes(word)))
    .filter((row) => (query.filters ?? []).every((filter) => rowPasses(row, filter)));
  const sort = query.sort?.[0] ?? LIST_FIELDS.models.defaultSort[0];
  const sign = sort.dir === 'asc' ? 1 : -1;
  rows.sort((a, b) => {
    const x = read(a, sort.field);
    const y = read(b, sort.field);
    if (x === y) { return a.name.localeCompare(b.name); }
    if (x === undefined) { return 1; }
    if (y === undefined) { return -1; }
    return (typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y))) * sign;
  });
  const start = Number(query.cursor ?? '0');
  const limit = query.limit ?? 50;
  const items = rows.slice(start, start + limit);
  return { items, ...(start + limit < rows.length ? { cursor: String(start + limit) } : {}) };
}
