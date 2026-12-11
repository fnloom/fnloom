/**
 * claude's config page's logic (`ClaudeConfig.vue`): the config it starts from, a new folder, the permission modes in
 * words, the models to choose from, the hub MCPs to pick from and where that picker is, what the checks found in words,
 * and the problems people must fix before saving (in their words, by field path).
 */
import { pathProblem, type CheckOutcome, type ConfigOption, type ConfigProblems } from '@fnloom/sdk/client-ui/state';
import type { ConfigViewOf } from '@fnloom/sdk';
import { type claude, type ClaudeAccountValue, type ClaudePermissionMode, type HubMcpCheckValue, type HubMcpChoiceValue } from '../shared/index.ts';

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
  if (found.accepted) { return { ok: true, title: 'The hub gave a session token and the hub MCP answered', detail: 'Sessions get a token like it each, renewed while they run.' }; }
  if (!found.minted) { return { ok: false, title: 'The hub didn’t give a session token', detail: found.problem }; }
  if (found.reached && (found.status === 401 || found.status === 403)) { return { ok: false, title: 'The hub MCP refused the token', detail: found.problem, status: 'needs-sign-in' }; }
  if (found.reached) { return { ok: false, title: 'The hub MCP answered, but not as expected', detail: found.problem }; }
  return { ok: false, title: 'The hub MCP didn’t answer', detail: found.problem };
}

/** Where admins make hub MCPs and let the Claude system use one. */
export const MCP_PAGE = '/admin/mcps';

/** The choice that gives sessions no hub tools. */
export const NO_HUB_MCP = '';

/**
 * The hub MCP choices: none, then each hub MCP the hub lets the Claude system use, with the person it runs as and what
 * it exposes (`items` undefined while they load).
 */
export function hubMcpOptions(items: readonly HubMcpChoiceValue[]): readonly ConfigOption[] {
  return [
    { value: NO_HUB_MCP, label: 'None', about: 'Sessions have only Claude Code’s own tools.' },
    ...items.map((item) => ({ value: item.id, label: item.name, about: `Runs as ${item.runsAs.name}, so only their sessions get it. ${item.exposes}` })),
  ];
}

/**
 * Where the hub MCP picker is: still loading, none to pick (make one in Admin › Hub MCP), the picked one offered, or a
 * picked one the hub no longer offers (gone, off, or no longer letting the Claude system use it).
 */
export type HubMcpState = 'loading' | 'none-available' | 'ready' | 'picked' | 'gone';

/** The picker's state from what the hub offers and what is saved. */
export function hubMcpState(items: readonly HubMcpChoiceValue[] | undefined, picked: string | undefined): HubMcpState {
  if (items === undefined) { return 'loading'; }
  if (picked !== undefined && !items.some((item) => item.id === picked)) { return 'gone'; }
  if (picked !== undefined) { return 'picked'; }
  return items.length === 0 ? 'none-available' : 'ready';
}

/** The problems to fix before saving, by field path: at least one folder, each a full path and not twice. */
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
  return out;
}
