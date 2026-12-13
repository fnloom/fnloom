/**
 * The hub's own kinds, described in-process (the hub is no link system, so `LinkKindDescriber` can't reach it): a saved
 * hub data query (`hub/records_query`, by the data module: `data/query/fns.ts`), and a saved llm fn: a `hub/llm` payload that carries its own signature (`args`, `returns`), as
 * `hub/llm_save` writes it. A system's agent leaves `args` out, and is described by its declaration as before (the
 * describer says so by being unreachable, which keeps the fn as declared).
 *
 * The description of a saved llm fn: its args and answer type; its deps (the fns it may call), so the catalog
 * describes it again when one of them changes; its effects, the strongest mode of those fns (a read-only llm fn reads
 * as read-only on its card and to policies); cancel, pause and background; a timeout from its limits; and examples
 * (its author's, or sample args read off its args).
 */
import { FN_MODES, KindDescription, LLM_FN_KIND, QualifiedName, READ_TAG, type FnMode, type FnRecord, type GinTypeDef, type Json, type KindDescription as Description } from '@fnloom/core';
import { LlmPayloadType, parseValue, sampleArgs } from '@fnloom/sdk';
import { KindUnreachable } from '../link/describer.ts';
import type { KindDescriber } from './index.ts';

/** The kind of a saved hub data query (`hub/records_get_query` saves them). */
const RECORDS_QUERY_KIND = QualifiedName.parse('hub/records_query');

/** What describing needs: the fns a payload lists, as the catalog has them now. */
export interface HubKindDeps {
  readonly fn: (name: QualifiedName) => Promise<FnRecord | undefined>;
  /**
   * A saved hub data query's description (`hub/records_query`: its args, its rows, the types it reads, its SQL), once
   * the data module is up (`data/query/fns.ts`); absent until then, so such a fn keeps its last description.
   */
  readonly records?: () => ((payload: Json) => Promise<{ problems: string[]; description?: Description | undefined }>) | undefined;
}

/** The mode a fn works in, as its record says: its effects, its `read` tag, or `write` when nothing says. */
export function modeOf(fn: Pick<FnRecord, 'decl'>): FnMode {
  return fn.decl.effects?.mode ?? (fn.decl.tags.includes(READ_TAG) ? 'read' : 'write');
}

/** The stronger of two modes (read < write < delete). */
function stronger(a: FnMode, b: FnMode): FnMode {
  return FN_MODES.indexOf(a) >= FN_MODES.indexOf(b) ? a : b;
}

/** Describes the hub's own kinds in-process. */
export class HubKindDescriber implements KindDescriber {
  readonly #deps: HubKindDeps;

  constructor(deps: HubKindDeps) {
    this.#deps = deps;
  }

  async describe(kind: QualifiedName, payload: Json): Promise<{ problems: string[]; description?: Description | undefined }> {
    if (kind === RECORDS_QUERY_KIND) {
      const records = this.#deps.records?.();
      if (records === undefined) throw new KindUnreachable(`${kind}: the hub data query isn't up yet`);
      return records(payload);
    }
    if (kind !== LLM_FN_KIND) throw new KindUnreachable(`the hub describes no ${kind} payload`);
    const parsed = parseValue(LlmPayloadType, payload);
    // a system's agent: its declaration carries its signature
    if (parsed.args === undefined) throw new KindUnreachable(`${kind}: an agent declared in code is described by its declaration`);
    const args: GinTypeDef = parsed.args;
    const returns: GinTypeDef = parsed.returns ?? { name: 'text' };
    const problems: string[] = [];
    if (args.name !== 'obj') problems.push('args must be an obj type: each of its props is one arg.');
    const deps = [...new Set(parsed.tools)].flatMap((name) => { const one = QualifiedName.safeParse(name); return one.success ? [one.data] : []; });
    const records = await Promise.all(deps.map((name) => this.#deps.fn(name)));
    const missing = deps.filter((_name, index) => records[index] === undefined);
    if (missing.length > 0) problems.push(`it lists fns the hub doesn't have: ${missing.join(', ')}.`);
    if (problems.length > 0) return { problems };
    // its own work is a model's, never free; through its fns it does what the strongest of them does
    const mode = records.reduce<FnMode>((sofar, record) => (record === undefined ? sofar : stronger(sofar, modeOf(record))), 'read');
    const needs = [...new Map(records.flatMap((record) => record?.decl.needs ?? []).map((need) => [need.name, need])).values()];
    return {
      problems: [],
      description: KindDescription.parse({
        args, returns, deps,
        // the vault entries its fns need are its needs too: it can't run for someone they can't run for
        ...(needs.length === 0 ? {} : { needs }),
        operations: { cancel: true, pause: true, undo: false, background: true },
        effects: { mode, free: false },
        ...(parsed.limits?.timeout === undefined ? {} : { limits: { timeout: parsed.limits.timeout } }),
        examples: [{ args: sampleArgs(args), note: 'Sample args read off its signature: use real ones.' }],
      }),
    };
  }
}
