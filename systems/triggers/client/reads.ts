/**
 * The pages' quiet reads (`readFn`): a read fn run as the person, outside any chat and recorded as no run of theirs,
 * for what a page only looks at (the person's triggers, a trigger's firings, a dry run, a fn's signature). What
 * changes something runs through `host.runs`, so its approval shows on the page.
 */
import { JsonObject, QualifiedName, type GinTypeDef, type Json, type TriggerRules } from '@fnloom/core';
import type { PageHost } from '@fnloom/sdk';
import { z } from 'zod';

/** A read's answer, or its problem in words. */
export type Read = { readonly ok: true; readonly output: Json } | { readonly ok: false; readonly problem: string };

/** Run a read fn as the person. */
export async function read(host: Pick<PageHost, 'hub'>, fn: string, args: Record<string, unknown>): Promise<Read> {
  try {
    const output = await host.hub.caller('readFn').call({ fn: QualifiedName.parse(fn), args: JsonObject.parse(JSON.parse(JSON.stringify(args))) });
    return { ok: true, output };
  } catch (error) {
    return { ok: false, problem: error instanceof Error ? error.message : String(error) };
  }
}

/** What `hub/fns_get` says of a fn the builder needs: its kind, args and returns, and a trigger's payload. */
export const FnShape = z.object({ fn: z.string(), kind: z.string(), description: z.string().optional(), args: z.unknown().optional(), returns: z.unknown().optional(), payload: z.unknown().optional(), version: z.number().optional() }).loose();
export type FnShape = z.infer<typeof FnShape> & { readonly args?: GinTypeDef };

/** A fn's shape as the person may see it; undefined when they can't. */
export async function fnShape(host: Pick<PageHost, 'hub'>, fn: string): Promise<FnShape | undefined> {
  const answer = await read(host, 'hub/fns_get', { fn });
  if (!answer.ok) return undefined;
  const parsed = FnShape.safeParse(answer.output);
  return parsed.success ? parsed.data as FnShape : undefined; // eslint-disable-line @typescript-eslint/consistent-type-assertions -- a gin type as the hub gave it
}

/** What the builder may offer (whether the person may make triggers, the presets); every preset when the hub can't say. */
export async function triggerRules(host: Pick<PageHost, 'hub'>): Promise<TriggerRules | undefined> {
  try {
    return await host.hub.caller('triggerRules').call({});
  } catch {
    return undefined;
  }
}
