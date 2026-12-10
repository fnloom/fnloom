/**
 * The hub's corrections to how `@aeye/schema` spells a fn's args for a provider, installed once when the hub's AI is
 * made (`installSchemaRules`), so every request the hub plans (an agent's, a gateway call's, an example's) uses them.
 *
 * - **Anthropic: a nullable field is an `anyOf` with `null`, never a type array.** When a request has more optional
 *   fields than Anthropic's strict tools take, aeye writes the optional fields of a tool as required and nullable
 *   ("Write null to leave it out"). Its Anthropic dialect spells nullable as a type array, so an optional enum became
 *   `{ "type": ["string", "null"], "enum": ["question", "content", null] }`, which Anthropic refuses ("Enum value
 *   'question' does not match declared type '['string', 'null']'"). Every step of a chat then failed once per such
 *   tool before aeye sent it non-strict, and the run tree filled with "failed · $0" calls. `anyOf: [{ enum }, { null }]`
 *   says the same and is taken; Anthropic counts a type array and an `anyOf` alike against its union limit, so no tool
 *   loses its strictness for it.
 */
import { getSchemaBase, registerSchemaBase, type ModelSchema } from '@aeye/schema';

/** The schema base Anthropic's models name (Claude on Anthropic, and on Bedrock). */
export const ANTHROPIC_BASE = 'anthropic';

/** Install the hub's corrections over aeye's schema bases. Idempotent. */
export function installSchemaRules(): void {
  const base = getSchemaBase(ANTHROPIC_BASE);
  if (base === undefined || (base.tools?.rules?.nulls === 'anyOf' && base.output?.rules?.nulls === 'anyOf')) return;
  const corrected: ModelSchema = {
    ...base,
    ...(base.tools === undefined ? {} : { tools: { ...base.tools, rules: { ...base.tools.rules, nulls: 'anyOf' } } }),
    ...(base.output === undefined ? {} : { output: { ...base.output, rules: { ...base.output.rules, nulls: 'anyOf' } } }),
  };
  registerSchemaBase(ANTHROPIC_BASE, corrected);
}

/** A problem with one node of a rendered JSON schema, at its path. */
export interface SchemaProblem {
  readonly path: string;
  readonly problem: string;
}

/** The JSON type of a value as a schema's `type` names it. */
function jsonTypeOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value;
}

/**
 * What a provider would refuse in a rendered JSON schema, by the rules the hub knows of: an enum value whose type its
 * node doesn't declare (every provider), and for Anthropic (`family`) an enum on a node whose `type` is a list.
 */
export function schemaProblems(schema: unknown, family: string, path = '$'): SchemaProblem[] {
  if (typeof schema !== 'object' || schema === null) return [];
  if (Array.isArray(schema)) return schema.flatMap((item, index) => schemaProblems(item, family, `${path}[${String(index)}]`));
  const node = new Map<string, unknown>(Object.entries(schema));
  const problems: SchemaProblem[] = [];
  const type = node.get('type');
  const values = node.get('enum');
  const declared = typeof type === 'string' ? [type] : Array.isArray(type) ? type.filter((t): t is string => typeof t === 'string') : undefined;
  if (Array.isArray(values) && declared !== undefined) {
    for (const value of values) {
      const kind = jsonTypeOf(value);
      if (!declared.includes(kind) && !(kind === 'integer' && declared.includes('number'))) problems.push({ path, problem: `enum value ${JSON.stringify(value)} is not of its declared type ${JSON.stringify(type)}` });
    }
    if (family === 'anthropic' && Array.isArray(type)) problems.push({ path, problem: `an enum with a list of types ${JSON.stringify(type)} (Anthropic refuses it)` });
  }
  for (const [key, value] of node) {
    if (key === 'enum' || key === 'const' || key === 'default' || key === 'examples') continue;
    problems.push(...schemaProblems(value, family, `${path}.${key}`));
  }
  return problems;
}
