/**
 * The models list (Admin › Models › Models, the list `models` in `query.ts`): every model the providers offer, one row
 * each, with the roles it fills now, searched, filtered, sorted and paged by the hub like every other list. Its filters:
 * the provider, what a model can do, a price band, the context size, whether it can be picked now (zero data retention
 * may rule it out), whether a role uses it, and whether its provider still lists it.
 */
import { z } from 'zod';
import { ModelInfo } from './admin.ts';
import { ModelRole } from './model-calls.ts';
import type { PriceBand } from './query.ts';


/** A model's price band. Free: both prices zero, or a provider's free variant (`:free`) with no price listed. */
export function priceBand(model: Pick<ModelInfo, 'pricing' | 'id'>): PriceBand {
  const pricing = model.pricing;
  if (pricing === undefined) { return /:free$/.test(model.id) ? 'free' : 'unknown'; }
  if (pricing.input === 0 && pricing.output === 0) { return 'free'; }
  if (pricing.input < 0.5) { return 'under $0.50'; }
  return pricing.input <= 3 ? '$0.50 to $3' : 'over $3';
}

/** One row of the models list: the model, and the roles that use it now. */
export const ModelListRow = ModelInfo.extend({ roles: z.array(ModelRole) });
export type ModelListRow = z.infer<typeof ModelListRow>;
