/**
 * The request cost warning's setting and answers (`core/request-warning.ts`): the admin's threshold (the hub option
 * `requestWarning`; none, off), and a draft's answer for one person: whether to warn, with the threshold and the
 * estimate only for someone "Show people their own spending" shows cost figures to (admins always), and the model's
 * name only for someone who may see model names.
 */
import {
  HIDDEN_MODEL, overThreshold, REQUEST_WARNING_OPTION, type ActorId, type RequestCostEstimate, type RequestEstimate, type RequestWarning, type RequestWarningView,
} from '@fnloom/core';
import type { HubStore } from '../store/index.ts';

/** The stored setting, with who set it; none set, off. */
export async function readRequestWarning(store: HubStore): Promise<{ value: RequestWarning; setBy?: ActorId; updatedAt?: number }> {
  const row = await store.table('hubOptions').get(REQUEST_WARNING_OPTION);
  return row?.key === REQUEST_WARNING_OPTION ? { value: row.value, setBy: row.setBy, updatedAt: row.updatedAt } : { value: {} };
}

/** Store the admin's threshold (none: off). */
export async function setRequestWarning(store: HubStore, value: RequestWarning, by: ActorId, now: number): Promise<void> {
  await store.table('hubOptions').put({ key: REQUEST_WARNING_OPTION, value: value.threshold === undefined ? {} : { threshold: value.threshold }, setBy: by, updatedAt: now });
}

/** The setting as one person reads it: the threshold left out for someone shown no cost figures. */
export function requestWarningView(stored: { value: RequestWarning; setBy?: ActorId | undefined; updatedAt?: number | undefined }, costsShown: boolean): RequestWarningView {
  const on = stored.value.threshold !== undefined;
  return {
    on, value: costsShown ? stored.value : {},
    ...(costsShown && stored.setBy !== undefined ? { setBy: stored.setBy } : {}), ...(costsShown && stored.updatedAt !== undefined ? { updatedAt: stored.updatedAt } : {}),
  };
}

/**
 * A draft's answer for one person: warn when the estimate is over the threshold; the figures only when they see cost
 * figures (`costsShown`), else only whether to warn (`hidden`); the model's name only when they see model names.
 */
export function requestEstimateAnswer(threshold: number | undefined, estimate: RequestCostEstimate | undefined, viewer: { readonly costsShown: boolean; readonly modelsShown: boolean }): RequestEstimate {
  if (threshold === undefined) return { warn: false };
  const warn = estimate !== undefined && overThreshold(estimate.cost, threshold);
  if (!viewer.costsShown) return { warn, hidden: true };
  if (estimate === undefined) return { warn, threshold };
  return { warn, threshold, estimate: viewer.modelsShown ? estimate : { ...estimate, model: HIDDEN_MODEL } };
}
