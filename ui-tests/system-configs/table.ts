/**
 * The config page shots, a table per system: each row a state of its config page, made from a saved config (`null`
 * for a first run) and what its config actions answer, then the buttons to press before the shot. The
 * `system-configs` feature shoots every row at phone and desktop, light and dark, to
 * `ui-tests/shots/system-configs/<system>/<viewport>-<state>[-dark].png`. Adding a system's look is adding rows here.
 *
 * Common states: `first-run` (nothing saved yet), `filled` (a valid config), `invalid` (problems showing), and for
 * systems with a connection `test-ok`, `test-failed` and `needs-sign-in` (press the Test button, answer its action).
 * A system with no rows is shot at `first-run` only, with the hub's form (the "before").
 */
import type { Json } from '@fnloom/core';
import type { MockActionAnswer } from '../../packages/web/e2e/mockConfigs.ts';

/** One state of a system's config page to shoot. */
export interface ConfigShot {
  /** Its name in the file name (`first-run`, `filled`, `invalid`, `test-ok`). */
  readonly state: string;
  /** The saved config; `null` when nothing is saved yet. Any value is kept as is, so an invalid one shows its problems. */
  readonly config: Json | null;
  /** What each config action answers (by action name): `{ result }`, `{ error, status? }`, or `{ cases: [{ input, answer }], otherwise? }`. */
  readonly actions?: Readonly<Record<string, MockActionAnswer>>;
  /** Test ids to press in order before the shot (a Test button, Browse, the footer's problem count); `css:<selector>` for any other element. */
  readonly press?: readonly string[];
  /** A test id to wait for after pressing, before the shot. */
  readonly waitFor?: string;
  /** Shoot the review page's Config tab in this state too (`review-<state>`). */
  readonly review?: boolean;
  /** Shoot the whole page (taller than the screen) rather than the screen; default true. */
  readonly whole?: boolean;
}

// ─── fs ───────────────────────────────────────────────────────────────────────

/** fs's folder picker on a made-up machine: the top, a home folder, and the folders in it. */
const FS_FOLDERS: MockActionAnswer = {
  cases: [
    { input: { path: null }, answer: { result: { path: null, parent: null, folders: [{ name: 'Home', path: '/home/ada' }, { name: '/', path: '/' }] } } },
    {
      input: { path: '/home/ada' },
      answer: { result: { path: '/home/ada', parent: '/home', folders: ['Desktop', 'Documents', 'Downloads', 'notes', 'projects', 'Pictures'].map((name) => ({ name, path: `/home/ada/${name}` })) } },
    },
  ],
  otherwise: { result: { path: '/home/ada/projects', parent: '/home/ada', folders: ['fnloom', 'garden-planner', 'taxes-2026'].map((name) => ({ name, path: `/home/ada/projects/${name}` })) } },
};
/** Every folder there and writable, but the read-only notes and a folder that isn't there. */
const FS_CHECKS: MockActionAnswer = {
  cases: [
    { input: { path: '/home/ada/notes' }, answer: { result: { exists: true, folder: true, writable: false } } },
    { input: { path: '/mnt/old-drive/archive' }, answer: { result: { exists: false, folder: false, writable: false } } },
  ],
  otherwise: { result: { exists: true, folder: true, writable: true } },
};
const FS_ACTIONS = { folders: FS_FOLDERS, check_folder: FS_CHECKS };
const PROJECTS = { path: '/home/ada/projects', name: 'projects', writable: true, index: 'on-read' };
const NOTES = { path: '/home/ada/notes', name: 'notes', writable: false, index: 'all' };

const FS: readonly ConfigShot[] = [
  { state: 'first-run', config: null, actions: FS_ACTIONS, review: true },
  { state: 'filled', config: { roots: [PROJECTS, NOTES], commandEnv: ['JAVA_HOME', 'GOPATH'], metrics: { record: true, syncEvery: 60_000 } }, actions: FS_ACTIONS },
  {
    // the bug this page was made for: a root saved as `test` resolved inside the repository
    state: 'invalid',
    config: { roots: [{ path: 'test', name: 'test', writable: true, index: 'all' }, { ...NOTES, name: '' }], commands: { timeout: 900_000, maxTimeout: 600_000 } },
    actions: FS_ACTIONS, press: ['config-footer-status'], waitFor: 'config-footer-problems', review: true,
  },
  { state: 'picker', config: { roots: [{ ...PROJECTS, path: '', name: '' }] }, actions: FS_ACTIONS, press: ['path-browse', 'css:[data-path="/home/ada"]'], waitFor: 'path-browser', whole: false },
  {
    state: 'folder-checks',
    config: { roots: [{ ...NOTES, writable: true }, { path: '/mnt/old-drive/archive', name: 'archive', writable: false, index: 'none' }, PROJECTS], sensitive: [] },
    actions: FS_ACTIONS, waitFor: 'path-check',
  },
  {
    state: 'picker-offline', config: { roots: [{ ...PROJECTS, path: '', name: '' }] },
    actions: { folders: { error: 'fs isn’t connected, so it can’t check this now.' }, check_folder: { error: 'fs isn’t connected, so it can’t check this now.' } },
    press: ['path-browse'], waitFor: 'path-browser', whole: false,
  },
];

// ─── the calendars (google-calendar, outlook-calendar) ─────────────────────────

/** The hub's kept marker for a saved secret (`SECRET_KEPT`), as the admin pages get it. */
const KEPT = '•••• kept';
/** Press the calendar page's Check button. */
const CHECK_APP = (prefix: string): string => `css:[data-testid="${prefix}-check"] [data-testid="config-check-run"]`;
/** The tunables a calendar's `machine` action lists. */
const calendarMachine = (env: string, service: string): MockActionAnswer => ({
  result: {
    settings: [
      { env: `${env}_TIMEOUT`, label: `One call to ${service} may take`, value: 20_000, kind: 'duration' },
      { env: `${env}_RETRIES`, label: `Tries again when ${service} is busy`, value: 2, kind: 'count' },
      { env: `${env}_RETRY_WAIT`, label: 'Longest wait before trying again', value: 10_000, kind: 'duration' },
      { env: `${env}_LIMIT`, label: 'Events a list gives', value: 25, kind: 'count' },
      { env: `${env}_LIST_AHEAD`, label: 'A list looks ahead', value: 604_800_000, kind: 'duration' },
      { env: `${env}_FREE_AHEAD`, label: 'Free time looks ahead', value: 604_800_000, kind: 'duration' },
    ],
  },
});

const GOOGLE_ID = '204815-7fq2l9c0.apps.googleusercontent.com';
const GOOGLE_OK = { check_client: { result: { verdict: 'ok', detail: 'Bad Request' } }, machine: calendarMachine('CALENDAR', 'Google') };
const GOOGLE_CALENDAR: readonly ConfigShot[] = [
  { state: 'first-run', config: null, actions: GOOGLE_OK, review: true },
  { state: 'filled', config: { clientId: GOOGLE_ID, clientSecret: KEPT }, actions: GOOGLE_OK },
  { state: 'invalid', config: { clientId: 'my-calendar-app', hubUrl: 'https://hub.example.com' }, actions: GOOGLE_OK, press: ['config-footer-status'], waitFor: 'config-footer-problems', review: true },
  { state: 'check-ok', config: { clientId: GOOGLE_ID, clientSecret: KEPT }, actions: GOOGLE_OK, press: [CHECK_APP('gcal')], waitFor: 'config-check-outcome' },
  {
    state: 'check-failed', config: { clientId: GOOGLE_ID, clientSecret: KEPT },
    actions: { ...GOOGLE_OK, check_client: { result: { verdict: 'bad-secret', detail: 'Unauthorized' } } }, press: [CHECK_APP('gcal')], waitFor: 'config-check-outcome',
  },
  {
    state: 'needs-sign-in', config: { clientId: GOOGLE_ID, clientSecret: KEPT },
    actions: { ...GOOGLE_OK, check_client: { result: { verdict: 'gone', detail: 'The OAuth client was deleted.' } } }, press: [CHECK_APP('gcal')], waitFor: 'config-check-outcome',
  },
  { state: 'advanced', config: { clientId: GOOGLE_ID, clientSecret: KEPT }, actions: GOOGLE_OK, press: ['config-advanced-toggle'], waitFor: 'gcal-machine' },
];

const OUTLOOK_ID = '0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b';
const OUTLOOK_OK = { check_client: { result: { verdict: 'ok', detail: 'AADSTS9002313: Invalid request.' } }, machine: calendarMachine('OUTLOOK', 'Microsoft') };
const OUTLOOK_APP = { clientId: OUTLOOK_ID, clientSecret: KEPT, tenant: 'contoso.onmicrosoft.com' };
const OUTLOOK_CALENDAR: readonly ConfigShot[] = [
  { state: 'first-run', config: null, actions: OUTLOOK_OK, review: true },
  { state: 'filled', config: OUTLOOK_APP, actions: OUTLOOK_OK },
  { state: 'invalid', config: { clientId: 'calendar-app', tenant: 'my org' }, actions: OUTLOOK_OK, press: ['config-footer-status'], waitFor: 'config-footer-problems', review: true },
  { state: 'check-ok', config: OUTLOOK_APP, actions: OUTLOOK_OK, press: [CHECK_APP('ocal')], waitFor: 'config-check-outcome' },
  {
    state: 'check-failed', config: OUTLOOK_APP,
    actions: { ...OUTLOOK_OK, check_client: { result: { verdict: 'bad-tenant', detail: 'AADSTS90002: Tenant \'contoso.onmicrosoft.com\' not found.' } } }, press: [CHECK_APP('ocal')], waitFor: 'config-check-outcome',
  },
  {
    state: 'needs-sign-in', config: OUTLOOK_APP,
    actions: { ...OUTLOOK_OK, check_client: { result: { verdict: 'gone', detail: 'AADSTS7000112: Application is disabled.' } } }, press: [CHECK_APP('ocal')], waitFor: 'config-check-outcome',
  },
  { state: 'advanced', config: { clientId: OUTLOOK_ID, clientSecret: KEPT, hubUrl: 'https://hub.example.com' }, actions: OUTLOOK_OK, waitFor: 'ocal-machine' },
];

// ─── schedule ─────────────────────────────────────────────────────────────────

const SCHEDULE: readonly ConfigShot[] = [
  { state: 'first-run', config: null, review: true },
  { state: 'filled', config: { perPerson: 20, firingsPerDay: 100, minGap: 3_600_000, grace: 7_200_000, approvals: 'refuse', keep: { perSchedule: 200, days: 90 } } },
  { state: 'invalid', config: { minGap: 10_000, perPerson: 0 }, press: ['config-footer-status'], waitFor: 'config-footer-problems', review: true },
];

/** Every system's rows; a system left out is shot at `first-run` with the hub's form. */
export const CONFIG_SHOTS: Readonly<Record<string, readonly ConfigShot[]>> = {
  fs: FS,
  'google-calendar': GOOGLE_CALENDAR,
  'outlook-calendar': OUTLOOK_CALENDAR,
  schedule: SCHEDULE,
};

/** A system's rows: its own, else a first run. */
export function shotsOf(system: string): readonly ConfigShot[] {
  return CONFIG_SHOTS[system] ?? [{ state: 'first-run', config: null, review: true }];
}
