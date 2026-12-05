/**
 * Compatibility adapters for windows from the version before (a rolling update): when the web API changes in a way an
 * older app would misread, the hub keeps answering that app's requests for one release, so open windows keep working
 * and only need a reload for the newest look (`frontendRefresh: soft`), instead of being made to reload at once
 * (`required`). Each API generation the hub still accepts (`API_ACCEPTS`) but no longer speaks (`API_EPOCH`) has a
 * file here, `<epoch>.ts`, mapping each changed endpoint (its path under `/api`, as `/sessions`) to how its request is
 * read into today's shape and how today's answer is written back in that generation's shape.
 *
 * The release tooling marks a release `required` when the web API changed without an adapter here. None is needed
 * yet: generation 1 is the only one.
 */
import { API_EPOCH } from '@fnloom/core';

/** How one endpoint's request and answer are translated for an older app. */
export interface EndpointAdapter {
  /** The older request body, read into today's shape. */
  request?(body: unknown): unknown;
  /** Today's answer, written in the older shape. */
  response?(body: unknown): unknown;
}

/** Adapters by the API generation they serve, then by endpoint path (under `/api`). */
export type CompatAdapters = Readonly<Record<number, Readonly<Record<string, EndpointAdapter>>>>;

/** The adapters this hub has: one entry per older generation it still accepts. */
export const COMPAT_ADAPTERS: CompatAdapters = {};

/** The adapter for a request from an app of `epoch` to `path`, or undefined (the request goes through as it is). */
export function compatAdapter(adapters: CompatAdapters, epoch: number | undefined, path: string): EndpointAdapter | undefined {
  if (epoch === undefined || epoch === API_EPOCH) return undefined;
  const adapter = adapters[epoch]?.[path];
  return adapter?.request === undefined && adapter?.response === undefined ? undefined : adapter;
}
