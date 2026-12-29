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
import { EXTRA_CONFIG_SYSTEMS } from './extra.ts';

/** One state of a system's config page to shoot. */
export interface ConfigShot {
  /** Its name in the file name (`first-run`, `filled`, `invalid`, `test-ok`). */
  readonly state: string;
  /** The saved config; `null` when nothing is saved yet. Any value is kept as is, so an invalid one shows its problems. */
  readonly config: Json | null;
  /** What each config action answers (by action name): `{ result }`, `{ error, status? }`, or `{ cases: [{ input, answer }], otherwise? }`. */
  readonly actions?: Readonly<Record<string, MockActionAnswer>>;
  /** How the hub signs in to providers in this state (Settings › Sign-in apps, `SignInAppView`s); the rest through fnloom.com. */
  readonly signInApps?: readonly Json[];
  /** Test ids to press in order before the shot (a Test button, Browse, the footer's problem count); `css:<selector>` for any other element. */
  readonly press?: readonly string[];
  /** A test id to wait for after pressing, before the shot. */
  readonly waitFor?: string;
  /** Shoot the review page's Config tab in this state too (`review-<state>`). */
  readonly review?: boolean;
  /**
   * Its own config page's client build and config component: approved (the default), waiting in a pending review (the
   * card offers the review), or switched off (the card offers to turn it on).
   */
  readonly ownPage?: 'approved' | 'waiting' | 'off';
  /** Shoot the whole page (taller than the screen) rather than the screen; default true. */
  readonly whole?: boolean;
  /**
   * The state the marketplace's screenshot shows (`marketplaceShot`): the row that says so, else `filled`, else the
   * first row.
   */
  readonly marketplace?: boolean;
  /**
   * A test id the marketplace screenshot scrolls to the top of the screen (a section further down the page, such as
   * tasks' states and sub-statuses); without it the screenshot shows the page's top.
   */
  readonly marketplaceAt?: string;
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
  // its own page while it waits for review (with the button to the review), switched off, and turned back on from there
  { state: 'page-waiting', config: { roots: [PROJECTS, NOTES] }, actions: FS_ACTIONS, ownPage: 'waiting', waitFor: 'config-custom-review', review: true },
  { state: 'page-off', config: { roots: [PROJECTS, NOTES] }, actions: FS_ACTIONS, ownPage: 'off', waitFor: 'config-custom-turn-on' },
  { state: 'page-turned-on', config: { roots: [PROJECTS, NOTES] }, actions: FS_ACTIONS, ownPage: 'off', press: ['config-custom-turn-on'], waitFor: 'config-footer' },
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
/** The hub MCPs the hub lets the Claude system give its sessions: one runs as the admin, one as another person. */
const CLAUDE_MCPS = {
  result: {
    items: [
      { id: 'mcp_ada_claude', name: 'Ada’s Claude sessions', slug: 'ada-claude', url: 'https://hub.example.com/mcp/ada-claude', runsAs: { id: 'act_admin', name: 'Ada' }, exposes: '14 fns from fs, notes and mail, 2 context items' },
      { id: 'mcp_build_bot', name: 'Build checks', slug: 'build-checks', url: 'https://hub.example.com/mcp/build-checks', runsAs: { id: 'act_grace', name: 'Grace' }, exposes: '3 fns from code' },
    ],
  },
};
const CLAUDE_ACTIONS = {
  browse_folders: FS_FOLDERS, check_folder: CLAUDE_CHECKS, check_claude: CLAUDE_SIGNED_IN, hub_mcps: CLAUDE_MCPS,
  check_hub_mcp: { result: { minted: true, reached: true, accepted: true, status: 200 } },
};
/** No hub MCP lets the Claude system give its sessions its tools yet. */
const CLAUDE_NO_MCPS = { ...CLAUDE_ACTIONS, hub_mcps: { result: { items: [] } } };
const CLAUDE_FILLED = {
  folders: [{ path: '/home/ada/projects', label: 'Projects' }, { path: '/home/ada/notes' }],
  model: 'sonnet', permissionMode: 'default', maxLive: 8, idleClose: 3_600_000,
  hubMcp: { mcp: 'mcp_ada_claude' },
};
/** The same machine, its sessions given no hub tools. */
const { hubMcp: _hubMcp, ...CLAUDE_NO_HUB } = CLAUDE_FILLED;
const CLAUDE_CHECK = 'css:[data-testid="claude-check"] [data-testid="config-check-run"]';
const CLAUDE_HUB_CHECK = 'css:[data-testid="claude-hub-check"] [data-testid="config-check-run"]';

const CLAUDE: readonly ConfigShot[] = [
  { state: 'first-run', config: null, actions: CLAUDE_ACTIONS, review: true },
  { state: 'filled', config: CLAUDE_FILLED, actions: CLAUDE_ACTIONS, press: ['config-advanced-toggle'] },
  // no hub MCP qualifies: the page says so and leads to Admin › MCP
  { state: 'no-mcp', config: CLAUDE_NO_HUB, actions: CLAUDE_NO_MCPS, waitFor: 'claude-hub-none' },
  // the one picked before is no longer offered
  { state: 'mcp-gone', config: { ...CLAUDE_FILLED, hubMcp: { mcp: 'mcp_removed' } }, actions: CLAUDE_ACTIONS, waitFor: 'claude-hub-gone' },
  {
    state: 'invalid',
    config: { folders: [{ path: 'code' }, { path: '/home/ada/old-code' }, { path: '/home/ada/old-code/' }], permissionMode: 'default', maxLive: 8, idleClose: 3_600_000 },
    actions: CLAUDE_ACTIONS, press: ['config-footer-status'], waitFor: 'config-footer-problems', review: true,
  },
  {
    state: 'check-ok', config: CLAUDE_FILLED, actions: CLAUDE_ACTIONS,
    press: [CLAUDE_CHECK, CLAUDE_HUB_CHECK], waitFor: 'config-check-outcome',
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
      check_hub_mcp: { result: { minted: false, reached: false, accepted: false, problem: 'That hub MCP doesn’t let this system give its sessions its tools: an admin turns that on in Admin › MCP.' } },
    },
    press: [CLAUDE_CHECK, CLAUDE_HUB_CHECK], waitFor: 'config-check-outcome',
  },
];

// ─── database ─────────────────────────────────────────────────────────────────

const DB_TEST = 'css:[data-testid="database-test"] [data-testid="config-check-run"]';
const DB_ACTIONS = { test_connection: { result: { ok: true, dialect: 'postgres', tables: 14 } } };
const DB_FILLED = {
  label: 'Shop orders', connection: { kind: 'postgres', url: '•••• kept' }, data: 'read-write', schema: 'none',
  enrich: { on: true, model: 'openrouter/anthropic/claude-haiku' }, audience: { visibility: 'shared', with: ['act_grace', 'act_eng'] },
};

const DATABASE: readonly ConfigShot[] = [
  { state: 'first-run', config: null, actions: { test_connection: { result: { ok: true, dialect: 'sqlite', made: true, where: '/var/fnloom/systems/database/instances/main/data/data.db' } } }, review: true },
  { state: 'filled', config: DB_FILLED, actions: DB_ACTIONS },
  {
    state: 'filled-sqlserver',
    config: { ...DB_FILLED, label: 'Warehouse', connection: { kind: 'sqlserver', host: 'sql.example.com', database: 'warehouse', user: 'fnloom', password: '•••• kept', caFile: '/etc/ssl/certs/company-ca.pem' }, data: 'read-only', enrich: { on: false }, audience: { visibility: 'public', with: [] } },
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

// ─── ollama ───────────────────────────────────────────────────────────────────

const OLLAMA_QWEN = { name: 'qwen3:8b', size: 5_225_000_000, family: 'qwen3', parameters: '8.2B', quantization: 'Q4_K_M', capabilities: ['chat', 'tools', 'reasoning'], contextLength: 40_960, servedWindow: 4_096, offered: true };
const OLLAMA_LLAMA = { name: 'llama3.2:3b', size: 2_019_000_000, family: 'llama', parameters: '3.2B', capabilities: ['chat', 'tools'], contextLength: 131_072, servedWindow: 4_096, offered: false };
const OLLAMA_GEMMA = { name: 'embeddinggemma:latest', size: 621_000_000, family: 'gemma3', parameters: '307M', capabilities: ['embedding'], servedWindow: 2_048, embeddingLength: 768, offered: true };
/** A managed Ollama on this machine, running, with three models. */
const OLLAMA_RUNNING: MockActionAnswer = { result: { url: 'http://127.0.0.1:11435', answering: true, version: '0.12.3', installed: '0.12.3', binary: '/var/fnloom/ollama/0.12.3/bin/ollama', models: [OLLAMA_QWEN, OLLAMA_LLAMA, OLLAMA_GEMMA], memory: 16_000_000_000 } };
const OLLAMA_ACTIONS = {
  find_ollama: { result: { binaries: [{ path: '/usr/local/bin/ollama', source: 'path' }, { path: '/opt/homebrew/bin/ollama', source: 'known' }], servers: [{ url: 'http://127.0.0.1:11434', version: '0.12.3' }] } },
  check_server: OLLAMA_RUNNING,
  test_model: { cases: [{ input: { model: 'embeddinggemma:latest' }, answer: { result: { ok: true, kind: 'embedding', dimensions: 768, ms: 412 } } }], otherwise: { result: { ok: true, kind: 'chat', reply: 'Ready.', ms: 2_380 } } },
};
const OLLAMA_FILLED = {
  server: { mode: 'managed', version: 'latest', port: 11_435, host: '127.0.0.1', autoStart: true },
  offered: [{ model: 'qwen3:8b', label: 'Qwen 3 (local)', contextWindow: 16_384 }, { model: 'embeddinggemma:latest' }],
};

const OLLAMA: readonly ConfigShot[] = [
  { state: 'first-run', config: null, actions: OLLAMA_ACTIONS, review: true },
  { state: 'filled', config: OLLAMA_FILLED, actions: OLLAMA_ACTIONS, press: ['css:[data-testid="ollama-offer-more-0"] [data-testid="config-advanced-toggle"]'] },
  {
    state: 'invalid',
    config: { server: { mode: 'url', url: 'gpu-box:11434/api' }, offered: [{ model: 'qwen3' }, { model: 'qwen3:latest' }, { model: '' }] },
    actions: OLLAMA_ACTIONS, press: ['config-footer-status'], waitFor: 'config-footer-problems',
  },
  { state: 'check-ok', config: OLLAMA_FILLED, actions: OLLAMA_ACTIONS, press: ['config-check-run'], waitFor: 'config-check-outcome' },
  {
    state: 'check-failed', config: { server: { mode: 'url', url: 'http://gpu-box.local:11434' }, offered: [] },
    actions: { ...OLLAMA_ACTIONS, check_server: { result: { url: 'http://gpu-box.local:11434', answering: false, models: [], problem: 'Nothing answers at http://gpu-box.local:11434. Is Ollama running there, and can this machine reach it?' } } },
    press: ['config-check-run'], waitFor: 'config-check-outcome',
  },
  {
    state: 'test-model', config: OLLAMA_FILLED, actions: OLLAMA_ACTIONS,
    press: ['css:[data-testid="ollama-offer-test-0"] [data-testid="config-check-run"]', 'css:[data-testid="ollama-offer-test-1"] [data-testid="config-check-run"]'], waitFor: 'config-check-outcome',
  },
  {
    state: 'test-model-failed', config: OLLAMA_FILLED,
    actions: { ...OLLAMA_ACTIONS, test_model: { result: { ok: false, kind: 'chat', ms: 1_200, problem: 'model requires more system memory (12.4 GiB) than is available (7.8 GiB)' } } },
    press: ['css:[data-testid="ollama-offer-test-0"] [data-testid="config-check-run"]'], waitFor: 'config-check-outcome',
  },
  { state: 'find-program', config: { server: { mode: 'binary' }, offered: [] }, actions: OLLAMA_ACTIONS, press: ['ollama-find-run'], waitFor: 'ollama-found' },
  // an offer typed as the model's card names it: the hint offers the name Ollama uses; Get a model says what fits and is installed
  {
    state: 'offer-slip', config: { ...OLLAMA_FILLED, offered: [...OLLAMA_FILLED.offered, { model: 'embeddinggemma-300m' }, { model: 'my-own-model' }] }, actions: OLLAMA_ACTIONS,
    press: ['config-check-run'], waitFor: 'ollama-offer-hint-2',
  },
  { state: 'get-a-model', config: OLLAMA_FILLED, actions: OLLAMA_ACTIONS, press: ['config-check-run', 'css:[data-testid="ollama-picker-fits"]'], waitFor: 'ollama-pick-installed-qwen3:8b' },
];

// ─── images ───────────────────────────────────────────────────────────────────

/** The hub's image models priced for one medium square picture: the image role's pick first. */
const IMAGES_PRICES: MockActionAnswer = {
  result: {
    items: [
      { id: 'role/image', name: 'Image (gpt-image-2)', provider: 'openai', cost: 0.042, mask: 'real', role: true },
      { id: 'openai/gpt-image-2', name: 'GPT Image 2', provider: 'openai', cost: 0.042, mask: 'real', role: false },
      { id: 'google/gemini-3-pro-image', name: 'Gemini 3 Pro Image', provider: 'google', cost: 0.134, mask: 'described', role: false },
      { id: 'replicate/flux-2-pro', name: 'FLUX.2 Pro', provider: 'replicate', cost: 0.3, mask: 'real', role: false },
    ],
  },
};

const IMAGES: readonly ConfigShot[] = [
  { state: 'first-run', config: null, actions: { price_models: IMAGES_PRICES }, review: true },
  { state: 'filled', config: { askOver: 0.1 }, actions: { price_models: IMAGES_PRICES }, press: ['config-advanced-toggle'] },
  { state: 'invalid', config: { askOver: 2500 }, actions: { price_models: IMAGES_PRICES }, press: ['config-footer-status'], waitFor: 'config-footer-problems' },
  { state: 'check-ok', config: { askOver: 0.1 }, actions: { price_models: IMAGES_PRICES }, press: ['config-check-run'], waitFor: 'images-model-list' },
  { state: 'check-failed', config: { askOver: 0 }, actions: { price_models: { result: { items: [] } } }, press: ['config-check-run'], waitFor: 'config-check-outcome' },
];

// ─── input ────────────────────────────────────────────────────────────────────

const INPUT: readonly ConfigShot[] = [
  { state: 'first-run', config: null, review: true },
  { state: 'filled', config: { maxFields: 12 }, press: ['config-advanced-toggle'] },
  { state: 'invalid', config: { maxFields: 400 }, press: ['config-footer-status'], waitFor: 'config-footer-problems' },
];

// ─── mcp ──────────────────────────────────────────────────────────────────────

/** Linear's hosted server, each person signing in with their own account. */
const MCP_LINEAR = { label: 'Linear', description: 'Our team’s issues and projects', transport: { type: 'http', url: 'https://mcp.linear.app/mcp' }, auth: { kind: 'oauth', per: 'person' }, approval: 'writes' };
/** GitHub's server started as a command, its token sealed in its environment. */
const MCP_GITHUB = {
  label: 'GitHub', transport: { type: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'], env: '•••• kept' },
  auth: { kind: 'none' }, approval: 'always', trusted: false, prompts: true, resources: false, maxTools: 100, timeout: 60_000,
};
const MCP_TOOLS: MockActionAnswer = {
  result: {
    state: 'connected', server: { name: 'linear', version: '1.4.0', protocol: '2025-06-18' }, toolCount: 6, prompts: 2,
    tools: [
      { name: 'list_issues', title: 'List issues', description: 'Issues matching a filter: team, state, assignee, label.', readOnly: true },
      { name: 'get_issue', description: 'One issue with its comments, links and history.', readOnly: true },
      { name: 'create_issue', description: 'A new issue in a team, with a title, a description and labels.' },
      { name: 'update_issue', description: 'Change an issue’s state, assignee, priority or labels.' },
      { name: 'add_comment', description: 'Comment on an issue.' },
      { name: 'list_projects', description: 'The workspace’s projects and their progress.', readOnly: true },
    ],
  },
};

const MCP: readonly ConfigShot[] = [
  { state: 'first-run', config: null, actions: { test_server: MCP_TOOLS }, review: true },
  { state: 'filled', config: MCP_LINEAR, actions: { test_server: MCP_TOOLS } },
  { state: 'filled-command', config: MCP_GITHUB, actions: { test_server: MCP_TOOLS } },
  {
    state: 'invalid', config: { label: '', transport: { type: 'http', url: 'mcp.example.com/mcp' }, auth: { kind: 'bearer', per: 'shared' }, maxTools: 5000 },
    actions: { test_server: MCP_TOOLS }, press: ['config-footer-status'], waitFor: 'config-footer-problems',
  },
  { state: 'check-ok', config: MCP_LINEAR, actions: { test_server: MCP_TOOLS }, press: ['config-check-run'], waitFor: 'mcp-tools' },
  {
    state: 'check-failed', config: { ...MCP_LINEAR, transport: { type: 'http', url: 'https://mcp.internal.example/mcp' }, auth: { kind: 'none' } },
    actions: { test_server: { result: { state: 'unreachable', tools: [], toolCount: 0, problem: 'The server can’t be reached: getaddrinfo ENOTFOUND mcp.internal.example' } } },
    press: ['config-check-run'], waitFor: 'config-check-outcome',
  },
  {
    state: 'needs-sign-in', config: { ...MCP_LINEAR, auth: { kind: 'bearer', per: 'shared', token: '•••• kept' } },
    actions: { test_server: { result: { state: 'needs-auth', tools: [], toolCount: 0, problem: 'The server refused the credentials: sign in to it again.' } } },
    press: ['config-check-run'], waitFor: 'config-check-outcome',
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
  { state: 'filled', config: { clientId: GOOGLE_ID, clientSecret: KEPT, syncMaxMegabytes: 500 }, actions: GOOGLE_OK },
  { state: 'invalid', config: { clientId: 'my-calendar-app', hubUrl: 'https://hub.example.com', syncMaxMegabytes: 0 }, actions: GOOGLE_OK, press: ['config-footer-status'], waitFor: 'config-footer-problems', review: true },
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
  { state: 'filled', config: { ...OUTLOOK_APP, syncMaxMegabytes: 2048 }, actions: OUTLOOK_OK },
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

// ─── tasks ────────────────────────────────────────────────────────────────────

const TASKS: readonly ConfigShot[] = [
  { state: 'first-run', config: null, review: true },
  { state: 'filled', config: { agentChangesPerRun: 100, agentChangesPerDay: 1_000, lease: 3_600_000, executorTargets: ['fn', 'claude'], levelParallel: 2, levelWait: 3_600_000, tasksPerBoard: 5_000 } },
  { state: 'invalid', config: { agentChangesPerRun: 500, agentChangesPerDay: 100, lease: 10_000, levelParallel: 0 }, press: ['config-footer-status'], waitFor: 'config-footer-problems', review: true },
  {
    // the marketplace's screenshot: the states and sub-statuses, their colours, icons and sub-statuses set
    state: 'styles', waitFor: 'tasks-state-open-sub', marketplace: true, marketplaceAt: 'tasks-states',
    config: {
      states: [
        { state: 'open', label: 'To do', icon: 'circle', subStatuses: [{ text: 'Triaged' }, { text: 'Waiting on vendor', color: '#b7791f' }], defaultSubStatus: 'Triaged' },
        { state: 'active', color: '#d06a2c', subStatuses: [{ text: 'Designing', color: '#9a46b5' }, { text: 'Building', color: '#2283a8' }, { text: 'Waiting on vendor', color: '#b7791f' }] },
        { state: 'review', subStatuses: [{ text: 'In QA', color: '#2a9bb5' }, { text: 'With the client' }], defaultSubStatus: 'In QA' },
      ],
      priorities: [{ priority: 'urgent', icon: 'warning', color: '#e5484d' }],
      markers: { overdue: '#e5484d' }, relations: [{ kind: 'blocks', color: '#4b5fd0' }],
    },
  },
];

// ─── web ──────────────────────────────────────────────────────────────────────

const WEB_MACHINE = { result: { searchKey: false, render: 'auto', allowPrivate: false, maxBytes: 20_971_520, timeout: 30_000, chrome: null } };
const WEB_OK = {
  machine: WEB_MACHINE,
  test_search: { result: { ok: true, source: 'config', results: 1, first: 'fnloom: the agent harness' } },
  check_browser: { result: { ok: true, took: 1_840, chrome: 'the Chrome puppeteer installed' } },
};
const SEARCH = 'css:[data-testid="web-test-search"] [data-testid="config-check-run"]';
const BROWSER = 'css:[data-testid="web-check-browser"] [data-testid="config-check-run"]';
const WEB: readonly ConfigShot[] = [
  { state: 'first-run', config: null, actions: WEB_OK, review: true },
  { state: 'first-run-machine-key', config: null, actions: { ...WEB_OK, machine: { result: { ...WEB_MACHINE.result, searchKey: true, chrome: '/usr/bin/chromium' } } } },
  { state: 'filled', config: { tavilyKey: KEPT, render: 'always', allowPrivate: true, maxBytes: 52_428_800, timeout: 60_000 }, actions: WEB_OK, waitFor: 'web-max-bytes' },
  { state: 'invalid', config: { tavilyKey: 'tvly abc 123', timeout: 500 }, actions: WEB_OK, press: ['config-footer-status'], waitFor: 'config-footer-problems', review: true },
  { state: 'check-ok', config: { tavilyKey: KEPT }, actions: WEB_OK, press: [SEARCH, BROWSER], waitFor: 'config-check-outcome' },
  {
    state: 'check-failed', config: { tavilyKey: KEPT },
    actions: {
      ...WEB_OK,
      test_search: { result: { ok: false, source: 'config', results: 0, problem: 'Tavily refused the key: Unauthorized: missing or invalid API key.' } },
      check_browser: { result: { ok: false, took: 120, chrome: 'the Chrome puppeteer installed', problem: 'Could not find Chrome (ver. 143.0.7499.40).' } },
    },
    press: [SEARCH, BROWSER], waitFor: 'config-check-outcome',
  },
  {
    state: 'needs-sign-in', config: {},
    actions: { ...WEB_OK, test_search: { result: { ok: false, source: 'none', results: 0, problem: 'No Tavily key: paste one here, or set TAVILY_API_KEY where web runs.' } } },
    press: [SEARCH], waitFor: 'config-check-outcome',
  },
];

// ─── template (the authoring example) ─────────────────────────────────────────

const TEMPLATE_OK = { test_connection: { result: { ok: true, detail: 'The address looks right: service.example.com.' } } };
const TEMPLATE: readonly ConfigShot[] = [
  { state: 'first-run', config: null, actions: TEMPLATE_OK },
  { state: 'filled', config: { url: 'https://service.example.com', token: KEPT }, actions: TEMPLATE_OK },
  { state: 'invalid', config: { url: 'service.example.com', token: KEPT }, actions: TEMPLATE_OK, press: ['config-footer-status'], waitFor: 'config-footer-problems' },
  { state: 'check-ok', config: { url: 'https://service.example.com', token: KEPT }, actions: TEMPLATE_OK, press: ['css:[data-testid="template-test"] [data-testid="config-check-run"]'], waitFor: 'config-check-outcome' },
  {
    state: 'check-failed', config: { url: 'http://service.example.com', token: KEPT },
    actions: { test_connection: { result: { ok: false, detail: 'Use an https address, so the token isn’t sent in the clear.' } } },
    press: ['css:[data-testid="template-test"] [data-testid="config-check-run"]'], waitFor: 'config-check-outcome',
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
  ollama: OLLAMA,
  images: IMAGES,
  input: INPUT,
  mcp: MCP,
  'google-calendar': GOOGLE_CALENDAR,
  'outlook-calendar': OUTLOOK_CALENDAR,
  schedule: SCHEDULE,
  tasks: TASKS,
  web: WEB,
  template: TEMPLATE,
};

/** The row the marketplace's config screenshot shows (`npm run marketplace:shots`): the one marked, else filled, else the first. */
export function marketplaceShot(system: string): ConfigShot | undefined {
  const rows = shotsOf(system);
  return rows.find((row) => row.marketplace === true) ?? rows.find((row) => row.state === 'filled') ?? rows[0];
}

/** A system's rows: its own (a system from outside, its module's), else a first run. */
export function shotsOf(system: string): readonly ConfigShot[] {
  return CONFIG_SHOTS[system] ?? EXTRA_CONFIG_SYSTEMS[system]?.shots ?? [{ state: 'first-run', config: null, review: true }];
}
