/**
 * The models list (Admin › Models › Models, the list `models` in `query.ts`): every model the providers offer, one row
 * each, with the roles it fills now, searched, filtered, sorted and paged by the hub like every other list. Its filters:
 * the provider, what a model can do, a price band, the context size, whether the chat's model picker offers it to people
 * (`offeredInChat`), whether a role uses it, and whether its provider still lists it.
 */
import { z } from 'zod';
import { isLiveModel, ModelInfo } from './admin.ts';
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

/**
 * Whether the chat's model picker lists a model: one that answers a chat. An embedding or rerank model can't, even when
 * it says it chats. The hub sends these with a chat's capabilities (`ChatCapabilities.models`).
 */
export function listedInChat(model: Pick<ModelInfo, 'capabilities'>): boolean {
  return model.capabilities.includes('chat') && !model.capabilities.some((can) => can === 'embedding' || can === 'rerank');
}

/**
 * Whether the chat's model picker offers a model to people, so they can pick it: it is listed there (`listedInChat`),
 * serves live calls (not one that runs only in provider batches), and zero data retention doesn't rule it out
 * (`blocked`: the picker shows such a model greyed out, never picked). The models list's **In the chat's picker**
 * filter is this. A deprecated model is still offered, with its Deprecated chip; the models its providers offer are
 * the only ones there, so a provider that isn't offered (a system not live yet, or switched off) has none.
 */
export function offeredInChat(model: Pick<ModelInfo, 'capabilities' | 'blocked' | 'batchOnly'>): boolean {
  return listedInChat(model) && isLiveModel(model) && model.blocked === undefined;
}

/** One row of the models list: the model, and the roles that use it now. */
export const ModelListRow = ModelInfo.extend({ roles: z.array(ModelRole) });
export type ModelListRow = z.infer<typeof ModelListRow>;
