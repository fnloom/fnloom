/**
 * Every built-in fn's args, as each provider family is sent them: the hub's fns rendered under every strict tool
 * dialect `@aeye/models` names, both as written (optional fields left out) and as aeye writes them when a request has
 * more optional fields than the provider takes (required and nullable), hold nothing the hub knows a provider refuses.
 * One bad schema fails every step of a chat (each step then tries once per bad tool before sending it non-strict).
 */
import { a, profileFor, type Profile } from '@aeye/schema';
import { models } from '@aeye/models';
import { hub, type AnyFnDef } from '@fnloom/sdk';
import { QualifiedName } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { fnSignature } from '../catalog/signature.ts';
import { schemaProblems } from './schema-rules.ts';

/** Every hub fn with args, by qualified name. */
const HUB_FNS: ReadonlyArray<[QualifiedName, AnyFnDef]> = Object.entries(hub.defs.fns).map(([local, def]): [QualifiedName, AnyFnDef] => [QualifiedName.parse(`hub/${local}`), def]);

/** One model of each strict tool dialect the known models use, by family. */
function strictDialects(): Map<string, Profile> {
  const out = new Map<string, Profile>();
  for (const model of models) {
    const tool = profileFor(model).tool;
    if (!tool.strict || out.has(tool.id)) continue;
    out.set(tool.id, tool);
  }
  return out;
}

describe('the hub’s fns under aeye’s own dialects', () => {
  const dialects = strictDialects();

  it('know the strict dialects of the main providers', () => {
    const families = new Set([...dialects.values()].map((profile) => profile.family));
    for (const family of ['anthropic', 'openai', 'google']) expect(families).toContain(family);
  });

  it('spell every built-in fn’s args so no provider refuses them, as written and with optional fields made nullable', () => {
    const problems: string[] = [];
    for (const [name, def] of HUB_FNS) {
      if (!('args' in def)) continue;
      const bound = fnSignature(name, def.args, def.returns).argsFor();
      for (const profile of dialects.values()) {
        for (const variant of [profile, { ...profile, optional: 'null' as const }]) {
          const json = bound.render(variant).jsonSchema;
          for (const found of schemaProblems(json, profile.family)) problems.push(`${name} under ${profile.family} (${variant.optional}): ${found.path}: ${found.problem}`);
        }
      }
    }
    expect(problems).toEqual([]);
  });

  it('send an optional enum to Anthropic as an anyOf with null (the schema it refused on 2026-12-08)', () => {
    const def = hub.defs.fns.ctx_search;
    const anthropic = [...dialects.values()].find((profile) => profile.family === 'anthropic');
    expect(anthropic).toBeDefined();
    if (anthropic === undefined || !('args' in def)) return;
    const json: unknown = fnSignature(QualifiedName.parse('hub/ctx_search'), def.args, def.returns).argsFor().render({ ...anthropic, optional: 'null' }).jsonSchema;
    expect(json).toMatchObject({ properties: { semanticOver: { anyOf: [{ type: 'string', enum: ['question', 'content'] }, { type: 'null' }] } } });
  });

  it('fail if aeye’s Anthropic dialect went back to spelling nullable as a type array', () => {
    const def = hub.defs.fns.ctx_search;
    const anthropic = [...dialects.values()].find((profile) => profile.family === 'anthropic');
    expect(anthropic?.nulls).toBe('anyOf');
    if (anthropic === undefined || !('args' in def)) return;
    const bound = fnSignature(QualifiedName.parse('hub/ctx_search'), def.args, def.returns).argsFor();
    // the same fn under the old spelling holds an enum beside a type array, which the check above would have caught
    const old = bound.render({ ...anthropic, nulls: 'type-array', optional: 'null' }).jsonSchema;
    expect(schemaProblems(old, 'anthropic').map((p) => p.problem).join('\n')).toContain('an enum with a list of types');
  });

  it('find an enum whose type is a list, and an enum value of another type', () => {
    expect(schemaProblems({ type: 'object', properties: { on: { type: ['string', 'null'], enum: ['a', null] } } }, 'anthropic').map((p) => p.path)).toEqual(['$.properties.on']);
    expect(schemaProblems({ type: ['string', 'null'], enum: ['a', null] }, 'openai')).toEqual([]);
    expect(schemaProblems({ type: 'string', enum: ['a', null] }, 'openai')).toHaveLength(1);
    // a fleet fn's `on` (one of the machines, optional) under every dialect
    const fleet = a.object({ path: a.string(), on: a.enum(['main', 'github']).optional() });
    for (const profile of dialects.values()) expect(schemaProblems(fleet.render({ ...profile, optional: 'null' }).jsonSchema, profile.family)).toEqual([]);
  });
});
