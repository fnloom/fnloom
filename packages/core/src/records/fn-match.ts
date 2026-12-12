/**
 * Which fns a rule covers (`FnMatch`): the policies' matcher, also what a hub MCP's rules select fns with. Its own
 * module so the MCP rules (and the registries that carry ready-made ones) need not load the actor records.
 */
import { z } from 'zod';
import { GinExprDef } from '../gin.ts';
import { FnKindName, QualifiedName, SystemName } from '../primitives.ts';

/** Which fns a policy covers. All given fields must match. */
export const FnMatch = z.object({
  /** A name or a glob over names: `fs/*`. */
  fn: z.string().optional(),
  system: SystemName.optional(),
  kind: FnKindName.optional(),
  tags: z.array(z.string()).optional(),
  /** A gin predicate over the args: an expression whose value is a bool. */
  when: GinExprDef.optional(),
  /**
   * The fn whose run made the call, directly or through the runs it called (`schedule/nightly_backup`), so "always
   * allow fs/write when schedule/nightly_backup calls it" is a policy that leaves every other fs/write as it was.
   */
  via: QualifiedName.optional(),
});
export type FnMatch = z.infer<typeof FnMatch>;
