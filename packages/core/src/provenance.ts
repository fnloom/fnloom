/**
 * Where a piece of context a plan found came from (`Provenance`): a web page, a file (with its lines), another fn's
 * result, an item already in context, or a person. Every item a plan stages cites at least one, and the hub checks each
 * cited run before it stages the item (`hub/src/questions/staging.ts`). It is model-visible: after approval it rides on
 * the item's `plan` origin, so chats can cite it the way a resource item carries its URI. Quotes and screenshots of a
 * source are people-only and go in the item's notes (`context-notes.ts`), never here.
 *
 * Its own module (primitives only), so the context graph's origins and the plan research shapes can both use it.
 */
import { z } from 'zod';
import { ActorId, InstanceName, QualifiedName, RunId, type Same, SystemName, Timestamp } from './primitives.ts';

/** The kinds of source a provenance can name. */
export const PROVENANCE_TYPES = ['url', 'file', 'fn', 'context', 'person'] as const;

/** One source of a staged item. */
export const Provenance = z.discriminatedUnion('type', [
  /** A web page a read fn fetched (`run`), with its title when it had one. */
  z.object({ type: z.literal('url'), url: z.url().max(2000), title: z.string().max(300).optional(), fetchedAt: Timestamp, run: RunId }),
  /** A file a read fn read (`run`): its system, the instance it was on, its path, the lines cited and the text's hash. */
  z.object({
    type: z.literal('file'), system: SystemName, instance: InstanceName.optional(), path: z.string().min(1).max(2000),
    lines: z.tuple([z.number().int().min(1), z.number().int().min(1)]).optional(), hash: z.string().max(128).optional(), run: RunId,
  }),
  /** Any other read fn's result. */
  z.object({ type: z.literal('fn'), fn: QualifiedName, run: RunId }),
  /** An item already in context. */
  z.object({ type: z.literal('context'), name: QualifiedName }),
  /** A person said it. */
  z.object({ type: z.literal('person'), by: ActorId, at: Timestamp }),
]);
export type Provenance = z.infer<typeof Provenance>;
export type ProvenanceType = Provenance['type'];
true satisfies Same<(typeof PROVENANCE_TYPES)[number], ProvenanceType>;

/** The run a provenance cites, when it cites one (a web page, a file, a fn's result). */
export function provenanceRun(source: Provenance): RunId | undefined {
  switch (source.type) {
    case 'url': case 'file': case 'fn': return source.run;
    case 'context': case 'person': return undefined;
  }
}
