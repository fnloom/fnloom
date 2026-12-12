/**
 * The api system's config page's logic (`ApiConfig.vue`): the config a first run starts from, the machine's limits
 * when it can't be asked, a service's sign-in and a service check in words, and the problems people must fix before
 * saving (by field path).
 */
import { type CheckOutcome, type ConfigProblems } from '@fnloom/sdk/client-ui/state';
import type { ConfigViewOf } from '@fnloom/sdk';
import type { api, ServiceCheckValue, ServiceSummaryValue } from '../shared/index.ts';

/** The api system's config, as the page edits it. */
export type ApiConfigValue = NonNullable<ConfigViewOf<typeof api>['config']>;

/** How far a run's programs may go, as the config holds it. */
export type LimitsValue = NonNullable<ApiConfigValue['limits']>;

/** The machine's limits: what an empty field keeps. */
export interface MachineDefaults {
  readonly maxRedirects: number;
  readonly timeout: number;
  readonly maxCalls: number;
  readonly maxComplexity: number;
}

/** The config a first run starts from: the machine's settings. */
export const EMPTY_CONFIG: ApiConfigValue = {};

/** The usual defaults, shown when the machine can't be asked. */
export const USUAL_DEFAULTS: MachineDefaults = { maxRedirects: 5, timeout: 30_000, maxCalls: 50, maxComplexity: 600 };

/** Where the API services page is. */
export const SERVICES_PAGE = '/admin/s/api/services';

/** A limits patch applied: the config's limits with it, or none when every one is left to the machine. */
export function withLimits(config: ApiConfigValue, patch: Partial<LimitsValue>): ApiConfigValue {
  const next = { ...config.limits, ...patch };
  const kept: LimitsValue = {
    ...(next.timeout === undefined ? {} : { timeout: next.timeout }),
    ...(next.maxCalls === undefined ? {} : { maxCalls: next.maxCalls }),
  };
  const { limits: _, ...rest } = config;
  return Object.keys(kept).length === 0 ? rest : { ...rest, limits: kept };
}

/** The redirects set, or none when left to the machine. */
export function withRedirects(config: ApiConfigValue, redirects: number | undefined): ApiConfigValue {
  const { maxRedirects: _, ...rest } = config;
  return redirects === undefined ? rest : { ...rest, maxRedirects: redirects };
}

/** How a service signs in, in words. */
export function signInWords(service: ServiceSummaryValue): string {
  if (service.auth === 'none') { return 'No sign-in'; }
  const what = service.auth === 'bearer' ? 'Token' : 'Header values';
  return service.per === 'person' ? `${what}, each person’s own` : service.per === 'shared' ? `${what}, shared` : what;
}

/** What a service check found, as the check row says it. */
export function serviceOutcome(found: ServiceCheckValue): CheckOutcome {
  if (!found.reached || found.status === undefined) { return { ok: false, title: 'It couldn’t be reached', detail: found.problem }; }
  const time = found.ms === undefined ? '' : ` in ${String(found.ms)} ms`;
  if (found.status === 401 || found.status === 403) {
    return { ok: true, title: `It answers${time}, and asks for a sign-in`, detail: 'People connect their own key on API sign-ins, or an admin shares one for everyone.', status: 'needs-sign-in' };
  }
  if (found.status >= 500) { return { ok: false, title: `It answers with an error (${String(found.status)})`, detail: 'The service is having trouble: try again later.' }; }
  return { ok: true, title: `It answers${time}`, detail: `Its address gave ${String(found.status)} without a sign-in.` };
}

/** The problems to fix before saving, by field path: redirects from 0 to 20, a program run of at least a tenth of a second. */
export function apiProblems(config: ApiConfigValue): ConfigProblems {
  const out: Record<string, string[]> = {};
  if (config.maxRedirects !== undefined && (config.maxRedirects < 0 || config.maxRedirects > 20)) { out['maxRedirects'] = ['From 0 (follow none) to 20.']; }
  if (config.limits?.timeout !== undefined && config.limits.timeout < 100) { out['limits.timeout'] = ['Give a run at least a tenth of a second.']; }
  return out;
}
