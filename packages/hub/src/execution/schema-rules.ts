/**
 * What the hub knows a provider refuses in a fn's rendered args (`schemaProblems`), so its tests can check every
 * built-in fn under every strict dialect `@aeye/models` names. aeye's own dialects spell the schemas: since 0.14.2
 * Anthropic's write a nullable field as an `anyOf` with `null`, never a type array (an enum beside a type array is
 * refused: "Enum value 'question' does not match declared type '['string', 'null']'").
 */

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
