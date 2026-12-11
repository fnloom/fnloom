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

// ─── claude ───────────────────────────────────────────────────────────────────

/** claude's folder picker and checks on a made-up machine: the code folder there, an old one gone. */
const CLAUDE_CHECKS: MockActionAnswer = {
  cases: [{ input: { path: '/home/ada/old-code' }, answer: { result: { exists: false, folder: false, writable: false } } }],
  otherwise: { result: { exists: true, folder: true, writable: true } },
};
const CLAUDE_SIGNED_IN = {
  result: {
    runs: true, signedIn: true, email: 'ada@example.com', how: 'claude.ai (max)',
    models: [{ value: 'default', name: 'Default (recommended)' }, { value: 'opus', name: 'Opus', about: 'Most capable, for complex work' }, { value: 'sonnet', name: 'Sonnet', about: 'Fast and capable, for everyday tasks' }, { value: 'haiku', name: 'Haiku', about: 'Fastest, for quick answers' }],
  },
};
const CLAUDE_ACTIONS = { browse_folders: FS_FOLDERS, check_folder: CLAUDE_CHECKS, check_claude: CLAUDE_SIGNED_IN, check_hub_mcp: { result: { reached: true, accepted: true, status: 200 } } };
const CLAUDE_FILLED = {
  folders: [{ path: '/home/ada/projects', label: 'Projects' }, { path: '/home/ada/notes' }],
  model: 'sonnet', permissionMode: 'default', maxLive: 8, idleClose: 3_600_000,
  hubMcp: { url: 'https://hub.example.com/mcp/ada-claude', secret: '•••• kept', person: 'act_01JADA' },
};
const CLAUDE_CHECK = 'css:[data-testid="claude-check"] [data-testid="config-check-run"]';

const CLAUDE: readonly ConfigShot[] = [
  { state: 'first-run', config: null, actions: CLAUDE_ACTIONS, review: true },
  { state: 'filled', config: CLAUDE_FILLED, actions: CLAUDE_ACTIONS, press: ['config-advanced-toggle'] },
  {
    state: 'invalid',
    config: { folders: [{ path: 'code' }, { path: '/home/ada/old-code' }, { path: '/home/ada/old-code/' }], permissionMode: 'default', maxLive: 8, idleClose: 3_600_000, hubMcp: { url: 'hub.local', secret: '', person: 'ada' } },
    actions: CLAUDE_ACTIONS, press: ['config-footer-status'], waitFor: 'config-footer-problems', review: true,
  },
  {
    state: 'check-ok', config: CLAUDE_FILLED, actions: CLAUDE_ACTIONS,
    press: [CLAUDE_CHECK, 'css:[data-testid="claude-hub-check"] [data-testid="config-check-run"]'], waitFor: 'config-check-outcome',
  },
  {
    state: 'needs-sign-in', config: CLAUDE_FILLED,
    actions: { ...CLAUDE_ACTIONS, check_claude: { result: { runs: true, signedIn: false, models: [], problem: 'Claude Code runs, but isn’t signed in: run `claude` once on this machine and sign in, or give it an ANTHROPIC_API_KEY.' } } },
    press: [CLAUDE_CHECK], waitFor: 'config-check-outcome',
  },
  {
    state: 'check-failed', config: CLAUDE_FILLED,
    actions: {
      ...CLAUDE_ACTIONS,
      check_claude: { result: { runs: false, signedIn: false, models: [], problem: 'Claude Code couldn’t be started on this machine: install it, or set CLAUDE_EXECUTABLE to where it is.' } },
      check_hub_mcp: { result: { reached: true, accepted: false, status: 401, problem: 'The hub MCP refused this secret.' } },
    },
    press: [CLAUDE_CHECK, 'css:[data-testid="claude-hub-check"] [data-testid="config-check-run"]'], waitFor: 'config-check-outcome',
  },
];

// ─── database ─────────────────────────────────────────────────────────────────

const DB_TEST = 'css:[data-testid="database-test"] [data-testid="config-check-run"]';
const DB_ACTIONS = { test_connection: { result: { ok: true, dialect: 'postgres', tables: 14 } } };
const DB_FILLED = {
  label: 'Shop orders', connection: { kind: 'postgres', url: '•••• kept' }, data: 'read-write', schema: 'none',
  enrich: { on: true, model: 'openrouter/anthropic/claude-haiku' }, audience: { visibility: 'shared', with: ['act_01JADA', 'act_01JBEN'] },
};

const DATABASE: readonly ConfigShot[] = [
  { state: 'first-run', config: null, actions: { test_connection: { result: { ok: true, dialect: 'sqlite', made: true, where: '/var/fnloom/systems/database/instances/main/data/data.db' } } }, review: true },
  { state: 'filled', config: DB_FILLED, actions: DB_ACTIONS },
  {
    state: 'filled-sqlserver',
    config: { ...DB_FILLED, label: 'Warehouse', connection: { kind: 'sqlserver', host: 'sql.example.com', database: 'warehouse', user: 'fnloom', password: '•••• kept' }, data: 'read-only', enrich: { on: false }, audience: { visibility: 'public', with: [] } },
    actions: DB_ACTIONS,
  },
  {
    state: 'invalid',
    config: { label: '', connection: { kind: 'sqlite-file', path: 'shop.db' }, data: 'read-only', schema: 'none', enrich: { on: false }, audience: { visibility: 'shared', with: [] } },
    actions: DB_ACTIONS, press: ['config-footer-status'], waitFor: 'config-footer-problems', review: true,
  },
  { state: 'check-ok', config: DB_FILLED, actions: DB_ACTIONS, press: [DB_TEST], waitFor: 'config-check-outcome' },
  {
    state: 'needs-sign-in', config: DB_FILLED,
    actions: { test_connection: { result: { ok: false, dialect: 'postgres', refused: true, problem: 'The database refused this user name or password.' } } },
    press: [DB_TEST], waitFor: 'config-check-outcome',
  },
  {
    state: 'check-failed', config: { ...DB_FILLED, connection: { kind: 'sqlite-file', path: '/home/ada/data/old-shop.db' } },
    actions: { test_connection: { result: { ok: false, dialect: 'sqlite', problem: 'There is no file there on this machine.' } } },
    press: [DB_TEST], waitFor: 'config-check-outcome',
  },
];

// ─── code ─────────────────────────────────────────────────────────────────────

const CODE_TRIAL = 'css:[data-testid="code-trial"] [data-testid="config-check-run"]';
const CODE_ACTIONS = {
  program_defaults: { result: { timeout: 30_000, maxCalls: 50, maxComplexity: 600 } },
  try_program: { result: { ok: true, ms: 2.4, result: '{"total":108.25,"note":"100 at 8.25%"}' } },
};

const CODE: readonly ConfigShot[] = [
  { state: 'first-run', config: null, actions: CODE_ACTIONS, review: true },
  { state: 'filled', config: { limits: { timeout: 60_000, maxCalls: 100 } }, actions: CODE_ACTIONS },
  { state: 'invalid', config: { limits: { timeout: 20, maxCalls: 10 } }, actions: CODE_ACTIONS, press: ['config-footer-status'], waitFor: 'config-footer-problems', review: true },
  { state: 'check-ok', config: { limits: { timeout: 60_000 } }, actions: CODE_ACTIONS, press: [CODE_TRIAL], waitFor: 'config-check-outcome' },
  {
    state: 'check-failed', config: { limits: { timeout: 100 } },
    actions: { ...CODE_ACTIONS, try_program: { result: { ok: false, problem: 'The program ran past 100 ms.' } } }, press: [CODE_TRIAL], waitFor: 'config-check-outcome',
  },
  { state: 'offline', config: {}, actions: { program_defaults: { error: 'code isn’t connected, so it can’t check this now.' }, try_program: { error: 'code isn’t connected, so it can’t check this now.' } }, press: [CODE_TRIAL], waitFor: 'config-check-outcome' },
];

// ─── api ──────────────────────────────────────────────────────────────────────

const API_DEFAULTS = { result: { maxRedirects: 5, timeout: 30_000, maxCalls: 50, maxComplexity: 600 } };
const API_SERVICES = {
  result: {
    more: false,
    items: [
      { name: 'github', label: 'GitHub', baseUrl: 'https://api.github.com', auth: 'bearer', per: 'person', shared: true, allowPrivate: false, openapi: true },
      { name: 'weather', label: 'Open-Meteo weather', baseUrl: 'https://api.open-meteo.com/v1', auth: 'none', shared: true, allowPrivate: false },
      { name: 'home_assistant', label: 'Home Assistant', baseUrl: 'http://homeassistant.local:8123/api', auth: 'bearer', per: 'shared', shared: true, allowPrivate: true },
      { name: 'shop_admin', label: 'Shop admin API', baseUrl: 'https://shop.example.com/admin/api/2026-10', auth: 'headers', per: 'shared', shared: false, allowPrivate: false },
    ],
  },
};
const API_CHECKS: MockActionAnswer = {
  cases: [
    { input: { name: 'github' }, answer: { result: { reached: true, status: 401, ms: 142 } } },
    { input: { name: 'weather' }, answer: { result: { reached: true, status: 200, ms: 96 } } },
    { input: { name: 'home_assistant' }, answer: { result: { reached: false, problem: 'This machine couldn’t reach homeassistant.local:8123.' } } },
  ],
  otherwise: { result: { reached: true, status: 503, ms: 1200 } },
};
const API_ACTIONS = { request_defaults: API_DEFAULTS, services: API_SERVICES, check_service: API_CHECKS };
const apiCheck = (name: string): string => `css:[data-testid="api-check-${name}"] [data-testid="config-check-run"]`;

const API: readonly ConfigShot[] = [
  { state: 'first-run', config: null, actions: { ...API_ACTIONS, services: { result: { items: [], more: false } } }, review: true },
  { state: 'filled', config: { maxRedirects: 3, limits: { timeout: 20_000, maxCalls: 10 } }, actions: API_ACTIONS, waitFor: 'api-service-list' },
  { state: 'invalid', config: { maxRedirects: 40, limits: { timeout: 20 } }, actions: API_ACTIONS, press: ['config-footer-status'], waitFor: 'config-footer-problems', review: true },
  { state: 'check-ok', config: {}, actions: API_ACTIONS, press: [apiCheck('weather'), apiCheck('github')], waitFor: 'config-check-outcome' },
  { state: 'check-failed', config: {}, actions: API_ACTIONS, press: [apiCheck('home_assistant'), apiCheck('shop_admin')], waitFor: 'config-check-outcome' },
  { state: 'offline', config: {}, actions: { request_defaults: { error: 'api isn’t connected, so it can’t check this now.' }, services: { error: 'api isn’t connected, so it can’t check this now.' } }, waitFor: 'api-services-offline' },
];

// ─── artifacts ────────────────────────────────────────────────────────────────

const ARTIFACTS_CHECK = 'css:[data-testid="artifacts-check"] [data-testid="config-check-run"]';
const ARTIFACTS_ACTIONS = {
  artifact_defaults: { result: { useBrowser: true, browserTimeout: 20_000, renderWidth: 1024, readLines: 400, maxSource: 1_000_000, checkProblems: 6 } },
  check_renderers: { result: { diagrams: { ok: true, ms: 184 }, pdf: { ok: true, ms: 312 }, pictures: { ok: true, ms: 41 } } },
};

const ARTIFACTS: readonly ConfigShot[] = [
  { state: 'first-run', config: null, actions: ARTIFACTS_ACTIONS, review: true },
  { state: 'filled', config: { browserTimeout: 30_000, renderWidth: 1280, readLines: 600, maxSource: 2_000_000 }, actions: ARTIFACTS_ACTIONS },
  { state: 'invalid', config: { renderWidth: 2_400, readLines: 5, checkProblems: 80 }, actions: ARTIFACTS_ACTIONS, press: ['config-footer-status'], waitFor: 'config-footer-problems', review: true },
  { state: 'check-ok', config: {}, actions: ARTIFACTS_ACTIONS, press: [ARTIFACTS_CHECK], waitFor: 'config-check-outcome' },
  {
    state: 'check-failed', config: { useBrowser: false },
    actions: { ...ARTIFACTS_ACTIONS, check_renderers: { result: { diagrams: { ok: false, problem: 'Mermaid didn’t load: Cannot find module ‘mermaid’.' }, pdf: { ok: true, ms: 290 }, pictures: { ok: true, ms: 38 } } } },
    press: [ARTIFACTS_CHECK], waitFor: 'config-check-outcome',
  },
];

/** Every system's rows; a system left out is shot at `first-run` with the hub's form. */
export const CONFIG_SHOTS: Readonly<Record<string, readonly ConfigShot[]>> = {
  fs: FS,
  claude: CLAUDE,
  database: DATABASE,
  code: CODE,
  api: API,
  artifacts: ARTIFACTS,
};

/** A system's rows: its own, else a first run. */
export function shotsOf(system: string): readonly ConfigShot[] {
  return CONFIG_SHOTS[system] ?? [{ state: 'first-run', config: null, review: true }];
}
