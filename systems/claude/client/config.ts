/**
 * claude's config page's logic (`ClaudeConfig.vue`): the config it starts from, a new folder, the permission modes in
 * words, the models to choose from, what the checks found in words, and the problems people must fix before saving
 * (in their words, by field path).
 */
import { pathProblem, SECRET_KEPT, type CheckOutcome, type ConfigOption, type ConfigProblems } from '@fnloom/sdk/client-ui/state';
import type { ConfigViewOf } from '@fnloom/sdk';
import { type claude, type ClaudeAccountValue, type ClaudePermissionMode, type HubMcpCheckValue } from '../shared/index.ts';

/** claude's config, as the page edits it. */
export type ClaudeConfig = NonNullable<ConfigViewOf<typeof claude>['config']>;

/** One folder sessions may start in. */
export type ClaudeFolderValue = ClaudeConfig['folders'][number];

/** The config a first run starts from: no folders yet, the rest at their defaults. */
export const EMPTY_CONFIG: ClaudeConfig = { folders: [], permissionMode: 'default', maxLive: 8, idleClose: 3_600_000 };

/** A new folder: no path yet. */
export function newFolder(): ClaudeFolderValue {
  return { path: '' };
}

/** The defaults the config type fills in. */
export const DEFAULTS = { permissionMode: 'default', maxLive: 8, idleClose: 3_600_000 } as const;

/** The permission modes a new session can start in, in words: the ones that do more say the person is asked. */
export const MODE_OPTIONS: readonly ConfigOption[] = [
  { value: 'default', label: 'Ask first', about: 'Asks before each tool its settings don’t allow.' },
  { value: 'plan', label: 'Plan only', about: 'Reads and suggests; changes nothing.' },
  { value: 'acceptEdits', label: 'Edit files without asking', about: 'Edits files in its folder on its own. Its person allows this each time.' },
  { value: 'auto', label: 'Decide on its own', about: 'Picks its own tools without asking. Its person allows this each time.' },
  { value: 'dontAsk', label: 'Never ask', about: 'Uses only the tools its settings allow; the rest are refused. Its person allows this each time.' },
] satisfies readonly (ConfigOption & { value: ClaudePermissionMode })[];

/** The permission mode a choice's value names, or `default` for one that names none. */
export function modeOf(value: string): ClaudePermissionMode {
  const modes: readonly ClaudePermissionMode[] = ['default', 'plan', 'acceptEdits', 'auto', 'dontAsk'];
  return modes.find((mode) => mode === value) ?? 'default';
}

/** The model choices: Claude Code's default, the models its check listed, and the saved one if it isn't among them. */
export function modelOptions(models: ClaudeAccountValue['models'], current: string | undefined): readonly ConfigOption[] {
  const listed = models.map((model) => ({ value: model.value, label: model.name, ...(model.about === undefined ? {} : { about: model.about }) }));
  const saved = current !== undefined && !models.some((model) => model.value === current) ? [{ value: current, label: current, about: 'The model this was saved with.' }] : [];
  return [{ value: '', label: 'Claude Code’s default', about: 'Whatever Claude Code picks for a new session.' }, ...saved, ...listed];
}

/** What the Claude Code check found, as the check row says it. */
export function claudeOutcome(found: ClaudeAccountValue): CheckOutcome {
  if (!found.runs) { return { ok: false, title: 'Claude Code didn’t start', detail: found.problem }; }
  if (!found.signedIn) { return { ok: false, title: 'Claude Code isn’t signed in', detail: found.problem, status: 'needs-sign-in' }; }
  const who = found.email ?? found.organization;
  const how = found.how === undefined ? '' : `Signs in through ${found.how}. `;
  const models = found.models.length === 0 ? '' : `${String(found.models.length)} ${found.models.length === 1 ? 'model' : 'models'} to choose from.`;
  return { ok: true, title: who === undefined ? 'Claude Code runs and is signed in' : `Signed in as ${who}`, detail: `${how}${models}`.trim() || undefined };
}

/** What the hub MCP check found, as the check row says it. */
export function hubMcpOutcome(found: HubMcpCheckValue): CheckOutcome {
  if (found.accepted) { return { ok: true, title: 'The hub MCP let this secret in' }; }
  if (found.reached && (found.status === 401 || found.status === 403)) { return { ok: false, title: 'The hub MCP refused this secret', detail: 'Copy it again from where the hub MCP was made, or make a new one on Admin › MCP.', status: 'needs-sign-in' }; }
  if (found.reached) { return { ok: false, title: 'The hub MCP answered, but not as expected', detail: found.problem }; }
  return { ok: false, title: 'The hub MCP didn’t answer', detail: found.problem };
}

/** Whether a text is a web address (`https://…` or `http://…`). */
function webAddress(text: string): boolean {
  try { const url = new URL(text.trim()); return url.protocol === 'https:' || url.protocol === 'http:'; } catch { return false; }
}

/**
 * The problems to fix before saving, by field path: at least one folder, each a full path and not twice; a hub MCP
 * with a web address and a secret.
 */
export function claudeProblems(config: ClaudeConfig): ConfigProblems {
  const out: Record<string, string[]> = {};
  const add = (path: string, line: string): void => { (out[path] ??= []).push(line); };
  if (config.folders.length === 0) { add('folders', 'Add at least one folder Claude may work in.'); }
  const seen = new Set<string>();
  config.folders.forEach((folder, at) => {
    const problem = pathProblem(folder.path);
    if (problem !== '') { add(`folders.${String(at)}.path`, problem); return; }
    const key = folder.path.trim().replaceAll('\\', '/').replace(/\/+$/u, '').toLowerCase();
    if (seen.has(key)) { add(`folders.${String(at)}.path`, 'This folder is already in the list.'); }
    seen.add(key);
  });
  const mcp = config.hubMcp;
  if (mcp !== undefined) {
    if (mcp.url.trim() === '') { add('hubMcp.url', 'Paste the hub MCP’s address.'); }
    else if (!webAddress(mcp.url)) { add('hubMcp.url', 'That isn’t a web address: it starts with https:// (or http://).'); }
    if (mcp.secret === '') { add('hubMcp.secret', 'Paste the hub MCP’s secret.'); }
    if (mcp.person !== undefined && !/^act_[A-Za-z0-9]+$/u.test(mcp.person)) { add('hubMcp.person', 'That isn’t a person here: remove it and pick them by name.'); }
  }
  return out;
}

/** Whether the hub MCP's secret is the saved one (never shown). */
export function secretKept(config: ClaudeConfig): boolean {
  return config.hubMcp?.secret === SECRET_KEPT;
}
