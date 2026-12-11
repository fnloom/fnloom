/**
 * fs's config page's logic (`FsConfig.vue`): the config it starts from, a new root, a root's name from its folder,
 * the problems people must fix before saving (in their words, by field path), and the sensitive-file rules in words.
 */
import { folderName, pathProblem, type ConfigOption, type ConfigProblems } from '@fnloom/sdk/client-ui/state';
import type { ConfigOf } from '@fnloom/sdk';
import type { FsContract } from '../shared/index.ts';

/** fs's config. */
export type FsConfig = ConfigOf<FsContract['defs']>;

/** One root as the config holds it. */
export type FsRoot = FsConfig['roots'][number];

/** The config a first run starts from: no folders yet. */
export const EMPTY_CONFIG: FsConfig = { roots: [] };

/** A new root: no folder yet, files it may change, indexed as they are read. */
export function newRoot(): FsRoot {
  return { path: '', name: '', writable: true, index: 'on-read' };
}

/** A root's name made from its folder (`/home/ada/My Notes` → `my-notes`). */
export function rootNameOf(path: string): string {
  return folderName(path).toLowerCase().replace(/[^a-z0-9._-]+/gu, '-').replace(/^-+|-+$/gu, '') || 'folder';
}

/** A root with a new folder: its name follows the folder while it was made from the old one (or is empty). */
export function withPath(root: FsRoot, path: string): FsRoot {
  const followed = root.name === '' || root.name === rootNameOf(root.path);
  return { ...root, path, name: followed && path.trim() !== '' ? rootNameOf(path) : root.name };
}

/** What choosing each index does, in words. */
export const INDEX_OPTIONS: readonly ConfigOption[] = [
  { value: 'on-read', label: 'As they are read', about: 'A file is indexed for search the first time it is read. Light, and search gets better with use.' },
  { value: 'all', label: 'Everything', about: 'Every file is indexed, so search finds it by meaning before anyone opens it. Uses more time and space on big folders.' },
  { value: 'none', label: 'Nothing', about: 'Files are found by name only; nothing in them is indexed.' },
];

/** The sensitive-file rules a config can pick here: the defaults, trusting every file, or the rules it already has. */
export type SensitiveChoice = 'defaults' | 'trust' | 'custom';

/** Which choice a config's `sensitive` is. */
export function sensitiveChoice(config: FsConfig): SensitiveChoice {
  if (config.sensitive === undefined) { return 'defaults'; }
  return config.sensitive.length === 0 ? 'trust' : 'custom';
}

/** The default rules, in words (server/sensitive.ts `DEFAULT_RULES`). */
export const DEFAULT_RULES_WORDS: readonly string[] = [
  'Files git ignores (build output, local settings)',
  'Env files (.env, .env.local; not .env.example)',
  'Private keys, SSH keys and certificates',
  'Credential files (.npmrc, .netrc, credentials.json)',
  'Files with access tokens or passwords written in them',
  'Changes to files that run code (package scripts, tool configs, hooks, CI) always ask',
];

/**
 * The problems to fix before saving, by field path: at least one folder, each a full path, named, names and folders
 * not repeated and a name that can start a path; a default command time no longer than the longest.
 */
export function fsProblems(config: FsConfig): ConfigProblems {
  const out: Record<string, string[]> = {};
  const add = (path: string, line: string): void => { (out[path] ??= []).push(line); };
  if (config.roots.length === 0) { add('roots', 'Add at least one folder for fs to work in.'); }
  const names = new Map<string, number>();
  const paths = new Map<string, number>();
  config.roots.forEach((root, at) => {
    const problem = pathProblem(root.path);
    if (problem !== '') { add(`roots.${String(at)}.path`, problem); }
    const key = root.path.trim().replaceAll('\\', '/').replace(/\/+$/u, '').toLowerCase();
    if (problem === '' && paths.has(key)) { add(`roots.${String(at)}.path`, 'This folder is already in the list.'); }
    paths.set(key, at);
    const name = root.name.trim();
    if (name === '') { add(`roots.${String(at)}.name`, 'Give it a short name.'); }
    else if (/[\\/]/u.test(name)) { add(`roots.${String(at)}.name`, 'A name can’t have / or \\ in it: paths start with it.'); }
    else if (names.has(name.toLowerCase())) { add(`roots.${String(at)}.name`, `Another folder is already called “${name}”.`); }
    names.set(name.toLowerCase(), at);
  });
  const { timeout, maxTimeout } = config.commands ?? {};
  if (timeout !== undefined && maxTimeout !== undefined && timeout > maxTimeout) { add('commands.timeout', 'This can’t be longer than the longest a command may run.'); }
  return out;
}
