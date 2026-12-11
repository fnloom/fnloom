/**
 * google-calendar's config page's logic (`GoogleCalendarConfig.vue`): the config it starts from, a text field set or
 * left out, the problems to fix before saving (by field path, in words), what each way of signing in may do, and
 * where the page links to.
 */
import { clientOutcome, type ClientCheckValue, type ClientOutcome } from '@fnloom/calendar-kit/config';
import type { ConfigOf } from '@fnloom/sdk';
import { syncLimitProblems, type ConfigProblems } from '@fnloom/sdk/client-ui/state';
import type { CalendarContract } from '../shared/index.ts';

/** google-calendar's config. */
export type GoogleCalendarConfig = ConfigOf<CalendarContract['defs']>;

/** Nothing set: people sign in through the hub, and no older connections need an app of their own. */
export const EMPTY_CONFIG: GoogleCalendarConfig = {};

/** The room each person's synced calendars may take (MB), left out when blank (no limit). */
export function withSyncLimit(config: GoogleCalendarConfig, megabytes: number | undefined): GoogleCalendarConfig {
  const { syncMaxMegabytes: _old, ...rest } = config;
  return megabytes === undefined ? rest : { ...rest, syncMaxMegabytes: megabytes };
}

/** A text field of the config: trimmed, and left out when blank (every field is optional, never ''). */
export function withText(config: GoogleCalendarConfig, key: 'clientId' | 'clientSecret' | 'hubUrl', text: string | undefined): GoogleCalendarConfig {
  const { [key]: _old, ...rest } = config;
  const kept = key === 'clientSecret' ? text ?? '' : (text ?? '').trim();
  return kept.trim() === '' ? rest : { ...rest, [key]: kept };
}

/** How a Google OAuth client id ends. */
const CLIENT_ID_END = '.apps.googleusercontent.com';

/** The problems to fix before saving: a client id needs its secret and the other way round, and looks like Google's. */
export function googleProblems(config: GoogleCalendarConfig): ConfigProblems {
  const out: Record<string, string[]> = {};
  const id = config.clientId?.trim() ?? '';
  const secret = config.clientSecret ?? '';
  if (id !== '' && secret === '') { out['clientSecret'] = ['Add the client secret too: the app is only used with both.']; }
  if (id === '' && secret !== '') { out['clientId'] = ['Add the client ID too, or clear the secret.']; }
  if (id !== '' && !id.endsWith(CLIENT_ID_END)) { out['clientId'] = [`A Google client ID ends in ${CLIENT_ID_END}: copy it from Google Cloud › Clients.`]; }
  Object.assign(out, syncLimitProblems(config.syncMaxMegabytes));
  return out;
}

/** Whether the page has an app to check: both halves set (a kept secret counts). */
export function canCheck(config: GoogleCalendarConfig): boolean {
  return (config.clientId?.trim() ?? '') !== '' && (config.clientSecret ?? '') !== '';
}

/** A check's answer in the page's words. */
export function googleOutcome(answer: ClientCheckValue): ClientOutcome {
  return clientOutcome(answer, { service: 'Google', id: 'Google Cloud › Google Auth Platform › Clients', secret: 'Google Cloud › Clients › your client' });
}

/** One way of signing in, and what it may do. */
export interface SignInWay {
  readonly key: 'fnloom' | 'own';
  readonly title: string;
  readonly about: string;
  readonly may: readonly string[];
}

/** The two ways people sign in to Google, chosen in Settings › Hub › Sign-in apps (`docs/connect.md`). */
export const SIGN_IN_WAYS: readonly SignInWay[] = [
  {
    key: 'fnloom', title: 'Through fnloom.com (the default)',
    about: 'Nothing to set up, and it works on a hub at home or on localhost. fnloom.com passes the sign-in to your hub sealed, and never keeps it.',
    may: ['Read, add, change and delete their events, and answer invitations', 'See the list of their calendars'],
  },
  {
    key: 'own', title: 'Your own Google app',
    about: 'About 15 minutes in Google Cloud, free. Needed to see other people’s free/busy; limited to 100 people until Google verifies the app.',
    may: ['Everything through fnloom.com', 'See other people’s free/busy, for “when is everyone free” and meeting suggestions'],
  },
];

/** Settings › Hub, where an admin picks the way and enters the hub's own Google app. */
export const SIGN_IN_APPS_HREF = '/settings/hub';
