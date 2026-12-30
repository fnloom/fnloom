/**
 * The config page's checks (the contract's `configComponent.actions`): the services as the page lists them (an admin
 * sees every one), and whether a service's base URL answers from this machine. The check passes the service's address
 * check (a private address only when an admin allowed it), sends one GET without any credential, follows no redirect,
 * and reads only the status: it says whether the service is there, never what it holds.
 */
import type { HostLookup, PinnedConnect } from '@fnloom/sdk/server';
import type { ApiService } from '../shared/services.ts';
import type { ServiceCheckValue, ServiceSummaryValue } from '../shared/index.ts';
import { ServiceGuard } from './guard.ts';
import type { Services } from './services.ts';

/** How long a check waits for a service, at most. */
export const CHECK_TIMEOUT = 15_000;

/** The most services the page lists. */
export const SERVICES_MAX = 100;

/** A service as the page lists it. */
export function summaryOf(service: ApiService): ServiceSummaryValue {
  return {
    name: service.name, label: service.label, baseUrl: service.baseUrl, auth: service.auth.kind, ...(service.auth.kind === 'none' ? {} : { per: service.auth.per }),
    shared: service.privateTo === undefined, allowPrivate: service.allowPrivate, ...(service.openapi === undefined ? {} : { openapi: true }),
  };
}

/** The services, by name, as the page lists them. */
export async function serviceList(services: Services): Promise<{ items: ServiceSummaryValue[]; more: boolean }> {
  const page = await services.find({ limit: SERVICES_MAX });
  return { items: page.items.map(summaryOf), more: page.cursor !== undefined };
}

/** Whether a service's base URL answers from this machine, never throwing. */
export async function checkService(service: ApiService, how: { readonly lookup: HostLookup; readonly connect: PinnedConnect; readonly timeout?: number }): Promise<ServiceCheckValue> {
  const url = new URL(service.baseUrl);
  let address: string | undefined;
  try {
    address = await new ServiceGuard(how.lookup, service).check(url);
  } catch (error) {
    return { reached: false, problem: error instanceof Error ? error.message : String(error) };
  }
  const started = Date.now();
  try {
    // sent to the address that was checked
    const answer = await how.connect(url, address, { method: 'GET', redirect: 'manual', headers: { accept: 'application/json, */*' }, signal: AbortSignal.timeout(Math.min(service.timeout, how.timeout ?? CHECK_TIMEOUT)) });
    await answer.body?.cancel().catch(() => undefined);
    return { reached: true, status: answer.status, ms: Date.now() - started };
  } catch (error) {
    const late = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    return { reached: false, problem: late ? 'It didn’t answer in time.' : `This machine couldn’t reach ${url.host}.` };
  }
}
