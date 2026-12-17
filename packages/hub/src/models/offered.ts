/**
 * A model a call asks for by name (a plan's `model`, a research's `model`): a model category the hub has, or a model
 * its providers offer now that zero data retention does not rule out. Anything else is refused with why, in words for
 * the person who picked it.
 */
import { namesModel, type ModelChoice, type ModelInfo } from '@fnloom/core';
import type { HubStore } from '../store/index.ts';

/** What a name is checked against: the hub's model categories, and the models offered now (each with why it is blocked, if it is). */
export interface OfferedModelsDeps {
  readonly store: Pick<HubStore, 'table'>;
  readonly models: () => Promise<ReadonlyArray<Pick<ModelInfo, 'id' | 'provider' | 'blocked'>>>;
}

/**
 * The model choice a name stands for, or why it can't be used. `instead` ends the refusal: what leaving the name out
 * gives ("the Plan role's").
 */
export async function offeredModelChoice(deps: OfferedModelsDeps, name: string, instead: string): Promise<{ readonly choice: ModelChoice } | { readonly problem: string }> {
  if ((await deps.store.table('modelCategories').find({ where: { name }, limit: 1 })).items.length > 0) return { choice: { category: name } };
  const offered = (await deps.models()).filter((one) => namesModel(name, one));
  if (offered.length === 0) return { problem: `the hub has no model or model category ${name}: pick one from the list, or leave it out for ${instead}` };
  if (offered.every((one) => one.blocked !== undefined)) return { problem: `${name} can't keep zero data retention, which this hub requires: pick another model` };
  return { choice: { model: name } };
}
