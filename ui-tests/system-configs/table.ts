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

// ─── embedder ─────────────────────────────────────────────────────────────────

/** The EmbeddingGemma service answering on a machine with a graphics card. */
const EMBEDDER_READY: MockActionAnswer = { result: { url: 'http://gpu-box.local:8760', state: 'ready', model: 'embeddinggemma-300m', device: 'cuda', dim: 768, maxBatch: 256 } };

const EMBEDDER: readonly ConfigShot[] = [
  { state: 'first-run', config: null, actions: { check_service: { result: { url: 'http://127.0.0.1:8760', state: 'ready', model: 'embeddinggemma-300m', device: 'cpu', dim: 768, maxBatch: 64 } } }, review: true },
  { state: 'filled', config: { url: 'http://gpu-box.local:8760' }, actions: { check_service: EMBEDDER_READY }, press: ['config-advanced-toggle'] },
  { state: 'invalid', config: { url: 'gpu-box.local:8760' }, actions: { check_service: EMBEDDER_READY }, press: ['config-footer-status'], waitFor: 'config-footer-problems' },
  { state: 'check-ok', config: { url: 'http://gpu-box.local:8760' }, actions: { check_service: EMBEDDER_READY }, press: ['config-check-run'], waitFor: 'config-check-outcome' },
  {
    state: 'check-failed', config: {},
    actions: { check_service: { result: { url: 'http://127.0.0.1:8760', state: 'unreachable', problem: 'Nothing answered there: is the service running, and is the address right?' } } },
    press: ['config-check-run'], waitFor: 'config-check-outcome',
  },
];

// ─── ollama ───────────────────────────────────────────────────────────────────

const OLLAMA_QWEN = { name: 'qwen3:8b', size: 5_225_000_000, family: 'qwen3', parameters: '8.2B', quantization: 'Q4_K_M', capabilities: ['chat', 'tools', 'reasoning'], contextLength: 40_960, servedWindow: 4_096, offered: true };
const OLLAMA_LLAMA = { name: 'llama3.2:3b', size: 2_019_000_000, family: 'llama', parameters: '3.2B', capabilities: ['chat', 'tools'], contextLength: 131_072, servedWindow: 4_096, offered: false };
const OLLAMA_GEMMA = { name: 'embeddinggemma:latest', size: 621_000_000, family: 'gemma3', parameters: '307M', capabilities: ['embedding'], servedWindow: 2_048, embeddingLength: 768, offered: true };
/** A managed Ollama on this machine, running, with three models. */
const OLLAMA_RUNNING: MockActionAnswer = { result: { url: 'http://127.0.0.1:11435', answering: true, version: '0.12.3', installed: '0.12.3', binary: '/var/fnloom/ollama/0.12.3/bin/ollama', models: [OLLAMA_QWEN, OLLAMA_LLAMA, OLLAMA_GEMMA] } };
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

/** Every system's rows; a system left out is shot at `first-run` with the hub's form. */
export const CONFIG_SHOTS: Readonly<Record<string, readonly ConfigShot[]>> = {
  fs: FS,
  embedder: EMBEDDER,
  ollama: OLLAMA,
  images: IMAGES,
  input: INPUT,
  mcp: MCP,
};

/** A system's rows: its own (a system from outside, its module's), else a first run. */
export function shotsOf(system: string): readonly ConfigShot[] {
  return CONFIG_SHOTS[system] ?? EXTRA_CONFIG_SYSTEMS[system]?.shots ?? [{ state: 'first-run', config: null, review: true }];
}
