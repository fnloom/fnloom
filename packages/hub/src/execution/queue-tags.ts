/**
 * The tags the hub puts on every item of its work queues (`@ayepi/work` 0.8: priority, tags, holds and queries), so
 * queued work can be counted, listed and cancelled by what it belongs to, across every hub on the same queue:
 *
 * - `type:<work>`: the work type (`type:run`, `type:llm`, `type:hub.job`), on every item (`WorkSystemOptions.tags`);
 * - `run:<id>`: the run the item is for (a run's own job, or an agent run's next model call);
 * - `root:<id>`: the root run of that run's turn (the tree a chat message started);
 * - `session:<id>`: the chat it belongs to, when it belongs to one;
 * - `actor:<id>`: the person (or agent) it runs as;
 * - `cancellable`: the run may be cancelled, so deleting its chat may take its queued work away;
 * - `model:<id>`: the model an agent run's model call goes to (the id the chat, its agent or the chat role names), so
 *   queued model calls are counted per model (`QueueView.byModel`), what a cluster scales model servers on;
 * - `job:<name>`: a scheduled job's firing.
 *
 * Tags hold ids only: no names, addresses, arguments or secrets. A tag is one string, so ids that hold a colon stay
 * readable (`actor:user:…`).
 *
 * Rows queued before tags (a 0.9.0 data folder, or an older hub beside a new one) carry none: `classifyEnvelope`
 * derives what it can from the queued envelope (its type, its run, a model call's chat), for `@ayepi/sqlite`'s
 * `reclassify`.
 */
import type { Run } from '@fnloom/core';
import { z } from 'zod';

/** The tag a hub-wide `countBy` groups work types by. */
export const TYPE_TAG = 'type:';

/** The tag model calls are counted per model by. */
export const MODEL_TAG = 'model:';

export const tag = {
  type: (type: string): string => `${TYPE_TAG}${type}`,
  run: (run: string): string => `run:${run}`,
  root: (root: string): string => `root:${root}`,
  session: (session: string): string => `session:${session}`,
  actor: (actor: string): string => `actor:${actor}`,
  job: (name: string): string => `job:${name}`,
  model: (id: string): string => `${MODEL_TAG}${id}`,
  /** Context work (`core/context-costs.ts`): its group, its source and its kind, so a source's queued work is listed and cancelled by tag. */
  group: (group: string): string => `group:${group}`,
  source: (source: string): string => `source:${source}`,
  op: (op: string): string => `op:${op}`,
  cancellable: 'cancellable',
} as const;

/** Every item's tags, whatever it is (`WorkSystemOptions.tags`). */
export function systemTags(info: { readonly type: string }): readonly string[] {
  return [tag.type(info.type)];
}

/** The tags of a run's queued work: its own job, or an agent run's model calls. */
export function runTags(run: Pick<Run, 'id' | 'root' | 'session' | 'actor' | 'allowed'>): readonly string[] {
  return [
    tag.run(run.id), tag.root(run.root), tag.actor(run.actor),
    ...(run.session === undefined ? [] : [tag.session(run.session)]),
    ...(run.allowed.cancel ? [tag.cancellable] : []),
  ];
}

/** The parts of a queued `@ayepi/work` envelope a classifier reads (the engine's own format: JSON, input as a string). */
const Envelope = z.object({ type: z.string(), input: z.string().optional(), tags: z.array(z.string()).optional() });
const Ids = z.object({ run: z.string().optional(), session: z.string().optional(), job: z.string().optional() });

/**
 * The tags of an item queued before tags, from its body: its type, any tags it carried, and the run, chat or job its
 * input names. A body that is not an envelope gets none (it is not classified again).
 */
export function classifyEnvelope(body: string): readonly string[] {
  let envelope: z.infer<typeof Envelope>;
  try {
    envelope = Envelope.parse(JSON.parse(body));
  } catch {
    return [];
  }
  const out = new Set<string>([tag.type(envelope.type), ...(envelope.tags ?? [])]);
  if (envelope.input !== undefined) {
    let ids: z.infer<typeof Ids> | undefined;
    try {
      const parsed = Ids.safeParse(JSON.parse(envelope.input));
      ids = parsed.success ? parsed.data : undefined;
    } catch {
      ids = undefined;
    }
    if (ids !== undefined) {
      if (ids.run !== undefined) out.add(tag.run(ids.run));
      if (ids.session !== undefined) out.add(tag.session(ids.session));
      if (ids.job !== undefined) out.add(tag.job(ids.job));
    }
  }
  return [...out];
}

/** What a tag says, split at its first colon (`run:run_1` is `run` and `run_1`); a bare tag has no value. */
export function readTag(value: string): { readonly kind: string; readonly id?: string } {
  const at = value.indexOf(':');
  return at < 0 ? { kind: value } : { kind: value.slice(0, at), id: value.slice(at + 1) };
}
