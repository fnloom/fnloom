/**
 * outlook-calendar's config page's logic (`OutlookCalendarConfig.vue`): the config it starts from, a text field set or
 * left out, the problems to fix before saving (by field path, in words), who may connect, what each way of signing in
 * may do, and where the page links to.
 */
import { clientOutcome, type ClientCheckValue, type ClientOutcome } from '@fnloom/calendar-kit/config';
import type { ConfigOf } from '@fnloom/sdk';
import { syncLimitProblems, type ConfigOption, type ConfigProblems } from '@fnloom/sdk/client-ui/state';
import type { OutlookContract } from '../shared/index.ts';

/** outlook-calendar's config. */
export type OutlookCalendarConfig = ConfigOf<OutlookContract['defs']>;

/** Nothing set: people sign in through the hub, and no older connections need an app of their own. */
export const EMPTY_CONFIG: OutlookCalendarConfig = {};

/** The config's text fields. */
export type TextKey = 'clientId' | 'clientSecret' | 'tenant' | 'hubUrl';

/** The room each person's synced calendars may take (MB), left out when blank (no limit). */
export function withSyncLimit(config: OutlookCalendarConfig, megabytes: number | undefined): OutlookCalendarConfig {
  const { syncMaxMegabytes: _old, ...rest } = config;
  return megabytes === undefined ? rest : { ...rest, syncMaxMegabytes: megabytes };
}

/** A text field of the config: trimmed (but a secret), and left out when blank (every field is optional, never ''). */
export function withText(config: OutlookCalendarConfig, key: TextKey, text: string | undefined): OutlookCalendarConfig {
  const { [key]: _old, ...rest } = config;
  const kept = key === 'clientSecret' ? text ?? '' : (text ?? '').trim();
  return kept.trim() === '' ? rest : { ...rest, [key]: kept };
}

/** An Entra app (client) id: a GUID. */
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
/** A directory's domain (`contoso.onmicrosoft.com`). */
const DOMAIN = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/iu;

/** Who may connect: the three words Microsoft knows, or one organization's own directory. */
export const TENANT_OPTIONS: readonly ConfigOption[] = [
  { value: 'common', label: 'Anyone', about: 'Work, school and personal Microsoft accounts (the default).' },
  { value: 'organizations', label: 'Work or school', about: 'Accounts of any organization; no personal Outlook.com accounts.' },
  { value: 'consumers', label: 'Personal only', about: 'Outlook.com, Hotmail and Live accounts only.' },
  { value: 'directory', label: 'One organization', about: 'Only your organization’s own accounts: give its tenant id or domain.' },
];

/** Which choice a tenant is. */
export function tenantChoice(tenant: string | undefined): string {
  if (tenant === undefined || tenant === 'common') { return 'common'; }
  return tenant === 'organizations' || tenant === 'consumers' ? tenant : 'directory';
}

/** The problems to fix before saving: both halves of the app, an id that is a GUID, a directory that is one. */
export function outlookProblems(config: OutlookCalendarConfig): ConfigProblems {
  const out: Record<string, string[]> = {};
  const id = config.clientId?.trim() ?? '';
  const secret = config.clientSecret ?? '';
  if (id !== '' && secret === '') { out['clientSecret'] = ['Add the client secret too: the app is only used with both.']; }
  if (id === '' && secret !== '') { out['clientId'] = ['Add the app’s client ID too, or clear the secret.']; }
  if (id !== '' && !GUID.test(id)) { out['clientId'] = ['An app (client) ID looks like 0f1e2d3c-…: copy it from the app’s Overview in Entra.']; }
  const tenant = config.tenant?.trim();
  if (tenant !== undefined && tenantChoice(tenant) === 'directory' && !GUID.test(tenant) && !DOMAIN.test(tenant)) {
    out['tenant'] = ['Give the directory’s tenant ID (a GUID) or its domain, such as contoso.onmicrosoft.com.'];
  }
  Object.assign(out, syncLimitProblems(config.syncMaxMegabytes));
  return out;
}

/** Whether the page has an app to check: both halves set (a kept secret counts). */
export function canCheck(config: OutlookCalendarConfig): boolean {
  return (config.clientId?.trim() ?? '') !== '' && (config.clientSecret ?? '') !== '';
}

/** A check's answer in the page's words. */
export function outlookOutcome(answer: ClientCheckValue): ClientOutcome {
  return clientOutcome(answer, { service: 'Microsoft', id: 'Entra › App registrations › your app › Overview', secret: 'Entra › your app › Certificates & secrets' });
}

/** One way of signing in, and what it may do. */
export interface SignInWay {
  readonly key: 'fnloom' | 'own';
  readonly title: string;
  readonly about: string;
  readonly may: readonly string[];
}

/** The two ways people sign in to Microsoft, chosen in Settings › Hub › Sign-in apps (`docs/connect.md`). */
export const SIGN_IN_WAYS: readonly SignInWay[] = [
  {
    key: 'fnloom', title: 'Through fnloom.com (the default)',
    about: 'Nothing to set up, and it works on a hub at home or on localhost. fnloom.com passes the sign-in to your hub sealed, and never keeps it.',
    may: ['Read, add, change and delete their events, and answer invitations', 'Other people’s free/busy (work and school accounts)'],
  },
  {
    key: 'own', title: 'Your own Microsoft (Entra) app',
    about: 'An app registration in Microsoft Entra, free. Needed for meeting suggestions across people; an organization may have to approve it.',
    may: ['Everything through fnloom.com', 'Calendars shared with them, for meeting suggestions across people (work and school accounts)'],
  },
];

/** Settings › Hub, where an admin picks the way and enters the hub's own Microsoft app. */
export const SIGN_IN_APPS_HREF = '/settings/hub';
/** The guide to the two ways of signing in. */
export const SIGN_IN_GUIDE = 'https://github.com/fnloom/fnloom/blob/main/docs/connect.md#two-ways-per-provider';
