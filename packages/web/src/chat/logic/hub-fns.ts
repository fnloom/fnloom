/**
 * The names of the hub's own fns the app starts or reads by name, as plain constants. The hub's contract (`hub` in
 * `@fnloom/sdk`) holds them too, but it carries every hub fn's prompts and types (a few hundred kilobytes), so code on
 * the app's first page names them from here; a test keeps each equal to the contract's.
 */
import { QualifiedName } from '@fnloom/core';

/** Each hub fn the app names, by its key in the hub's contract. */
export const HUB_FNS = {
  load: QualifiedName.parse('hub/load'),
  fns_load: QualifiedName.parse('hub/fns_load'),
  plan: QualifiedName.parse('hub/plan'),
  plan_knob: QualifiedName.parse('hub/plan_knob'),
  plan_research: QualifiedName.parse('hub/plan_research'),
  plan_expand: QualifiedName.parse('hub/plan_expand'),
  plan_approve: QualifiedName.parse('hub/plan_approve'),
} as const;
