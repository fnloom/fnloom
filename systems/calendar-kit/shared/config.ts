/**
 * What both calendar systems' config pages share (google-calendar and outlook-calendar): the answer of their
 * `check_client` config action (does the provider know this OAuth app and its secret?), the list their `machine`
 * config action gives (the tunables set on the machine the system runs on, read only on the page), the check sent to
 * the provider's token endpoint, and the page's words for each answer. Browser-safe: no Node imports.
 */
import { type Infer, g } from '@fnloom/sdk';

/** What the provider said of an OAuth app, in one word. */
export const CLIENT_VERDICTS = ['ok', 'bad-id', 'bad-secret', 'gone', 'bad-tenant', 'refused', 'unreachable'] as const;
export type ClientVerdict = typeof CLIENT_VERDICTS[number];

/** The `check_client` config action's answer: the verdict, and the provider's own words. */
export const ClientCheck = g.obj({
  verdict: g.field(g.enum(CLIENT_VERDICTS), { docs: 'ok: the provider knows the app and its secret; bad-id, bad-secret, gone (deleted), bad-tenant, refused (another refusal), unreachable.' }),
  detail: g.field(g.text(), { docs: 'What the provider said, for the page to show under the verdict.' }),
});
export type ClientCheckValue = Infer<typeof ClientCheck>;

/** One tunable set on the machine (its env name), as the page shows it. */
export const MachineSetting = g.obj({
  env: g.text({ minLength: 1 }),
  label: g.text({ minLength: 1 }),
  value: g.num(),
  kind: g.enum(['duration', 'count']),
});
/** The `machine` config action's answer. */
export const MachineSettings = g.obj({ settings: g.list(MachineSetting) });
export type MachineSettingsValue = Infer<typeof MachineSettings>;

/** A fake refresh token: the provider checks the app before the token, so a known app answers `invalid_grant`. */
export const CHECK_TOKEN = 'fnloom-config-check';

/** The parts of an OAuth error answer the check reads. */
interface OAuthError {
  readonly error: string;
  readonly description: string;
}

/** An OAuth token endpoint's error answer, or an empty one when it isn't JSON. */
function errorOf(text: string): OAuthError {
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== 'object' || parsed === null) { return { error: '', description: '' }; }
    const error: unknown = Reflect.get(parsed, 'error');
    const description: unknown = Reflect.get(parsed, 'error_description');
    return { error: typeof error === 'string' ? error : '', description: typeof description === 'string' ? description : '' };
  } catch {
    return { error: '', description: text.slice(0, 200) };
  }
}

/** How a provider's error answer maps to a verdict (`undefined`: `refused`). */
export type VerdictOf = (answer: OAuthError & { readonly status: number }) => ClientVerdict | undefined;

/**
 * Ask a provider's token endpoint whether it knows an OAuth app: a refresh with a token that can't be real, so nothing
 * is ever granted. A known app with the right secret is refused for the token alone (`invalid_grant`).
 */
export async function checkOAuthClient(options: {
  readonly fetch: typeof fetch;
  readonly url: string;
  readonly fields: Readonly<Record<string, string>>;
  readonly verdictOf: VerdictOf;
  readonly service: string;
  readonly timeout?: number;
}): Promise<ClientCheckValue> {
  let response: Response;
  try {
    response = await options.fetch(options.url, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ ...options.fields, grant_type: 'refresh_token', refresh_token: CHECK_TOKEN }).toString(),
      signal: AbortSignal.timeout(options.timeout ?? 15_000),
    });
  } catch (error) {
    return { verdict: 'unreachable', detail: `Couldn’t reach ${options.service}: ${error instanceof Error ? error.message : String(error)}` };
  }
  const text = await response.text();
  if (response.ok) { return { verdict: 'ok', detail: `${options.service} accepted the app.` }; }
  const answer = { ...errorOf(text), status: response.status };
  const verdict = answer.error === 'invalid_grant' ? 'ok' : options.verdictOf(answer) ?? 'refused';
  const said = answer.description === '' ? answer.error : answer.description;
  return { verdict, detail: said === '' ? `${options.service} answered ${String(response.status)}.` : said };
}

// ─── the config pages' words ──────────────────────────────────────────────────

/** What a check of the app says on the page: worked or not, a title, the provider's words, the status chip. */
export interface ClientOutcome {
  readonly ok: boolean;
  readonly title: string;
  readonly detail?: string | undefined;
  readonly status?: 'connected' | 'needs-sign-in' | 'error' | undefined;
}

/** Where each provider's page sends a person to fix the app. */
export interface ServiceFixes {
  readonly service: string;
  /** Where the client (app) id is copied from. */
  readonly id: string;
  /** Where a new secret is made. */
  readonly secret: string;
}

/** A check's answer in the page's words. */
export function clientOutcome(answer: ClientCheckValue, fixes: ServiceFixes): ClientOutcome {
  const said = (fix: string): string => `${fix} (${fixes.service} said: ${answer.detail})`;
  switch (answer.verdict) {
    case 'ok': return { ok: true, title: `${fixes.service} knows this app and its secret`, detail: 'Older connections keep refreshing with it.' };
    case 'bad-id': return { ok: false, title: `${fixes.service} doesn’t know this app`, detail: said(`Copy the ID again from ${fixes.id}.`) };
    case 'bad-secret': return { ok: false, title: `${fixes.service} refused the secret`, detail: said(`Make a new secret in ${fixes.secret} and paste it here.`) };
    case 'gone': return { ok: false, status: 'needs-sign-in', title: 'This app was deleted', detail: `People who connected with it must connect their calendar again (${fixes.service} said: ${answer.detail})` };
    case 'bad-tenant': return { ok: false, title: `${fixes.service} doesn’t know this directory`, detail: said('Check “Who may connect” under Advanced.') };
    case 'unreachable': return { ok: false, title: `Couldn’t reach ${fixes.service}`, detail: answer.detail };
    case 'refused': return { ok: false, title: `${fixes.service} refused the app`, detail: answer.detail };
  }
}

/** A duration in the largest whole unit (`604800000` → `7 days`), for the machine's tunables. */
export function durationWords(ms: number): string {
  const units: readonly (readonly [number, string])[] = [[86_400_000, 'day'], [3_600_000, 'hour'], [60_000, 'minute'], [1_000, 'second']];
  const found = units.find(([size]) => ms !== 0 && ms % size === 0);
  if (found === undefined) { return `${String(ms)} ms`; }
  const amount = ms / found[0];
  return `${String(amount)} ${found[1]}${amount === 1 ? '' : 's'}`;
}

/** The machine's tunables as label and value pairs (the env name as the value's hover). */
export function machineFacts(answer: MachineSettingsValue): { label: string; value: string; title: string }[] {
  return answer.settings.map((setting) => ({ label: setting.label, value: setting.kind === 'duration' ? durationWords(setting.value) : String(setting.value), title: `Set on the machine as ${setting.env}` }));
}
