/**
 * Sensitive files: one list of rules per fs instance (the config's `sensitive`, else `DEFAULT_SENSITIVITY_RULES`)
 * says which files are gitignored, env files, keys, credentials or hold tokens, and what reads and writes of them do
 * (core `sensitivity.ts`). The same list decides:
 *
 * - the flags fs answers before a run of `read`, `write`, `edit`, `remove`, `list`, `glob`, `grep` and `bash`, which
 *   the hub turns into a refusal, a question for the person, or a pass (`flagsVerdict`);
 * - which files `list`, `glob` and `grep` leave out of their results;
 * - which changed files a `bash` call's change set lists without a diff;
 * - which files are never served as resources (by name, gitignored or by content), so the hub never indexes them.
 *
 * A glob without `/` matches a file or folder name at any depth (so a matched folder covers what it holds); one with
 * `/` matches the path from the root. `except` globs leave a match alone. Content rules look at the first
 * `SENSITIVE_SCAN_BYTES` of a text file; `gitignored` asks git.
 */
import { open, readdir, stat } from 'node:fs/promises';
import { dirname, join, matchesGlob } from 'node:path';
import { SENSITIVE_SCAN_BYTES, type SensitivityFlag, type SensitivityRule } from '@fnloom/core';
import type { Exec, IgnoreCheck, Located, PathGuard } from './index.ts';
import { runGit } from './git.ts';
import { inside, normalize } from './paths.ts';
import { FsProblem } from './problem.ts';
import { globProblem } from './search.ts';

/**
 * Git's own folder: its config and hooks name programs git runs (an fsmonitor, hooks, filters), so a write there is a
 * way to run code. Every rule list has it, even an admin's own (`rulesOf`).
 */
export const GIT_INTERNALS_RULE: SensitivityRule = { name: 'git-internals', kind: 'runs-code', match: { type: 'glob', glob: '.git' }, read: 'allow', write: 'ask', why: 'Git runs programs its config and hooks name.' };

/**
 * Files whose change leads to running code on the next build, test, commit or editor task: git internals, package
 * manifests and lockfiles (their scripts and install hooks), tool configs (vite, vitest, eslint, tsconfig ...), hook
 * folders, agent and editor settings, CI workflows. Reads are fine; writes ask.
 */
export const RUNS_CODE_RULES: readonly SensitivityRule[] = [
  GIT_INTERNALS_RULE,
  { name: 'package-scripts', kind: 'runs-code', match: { type: 'glob', glob: '{package.json,package-lock.json,npm-shrinkwrap.json,pnpm-lock.yaml,pnpm-workspace.yaml,yarn.lock,.yarnrc,.yarnrc.yml,bun.lockb,bunfig.toml,deno.json,deno.jsonc}' }, read: 'allow', write: 'ask', why: 'Its scripts run on install, build and test.' },
  { name: 'tool-configs', kind: 'runs-code', match: { type: 'glob', glob: '{*.config.*,tsconfig*.json,jsconfig*.json,.eslintrc*,.babelrc*,.mocharc*,.lintstagedrc*,Makefile,makefile,GNUmakefile,justfile,Taskfile.yml}' }, read: 'allow', write: 'ask', why: 'Tools load it and run what it says on the next build or test.' },
  { name: 'hook-folders', kind: 'runs-code', match: { type: 'glob', glob: '{.husky,.githooks,.claude,.devcontainer}' }, read: 'allow', write: 'ask', why: 'What is in it runs on a commit, or in an agent or container.' },
  { name: 'editor-tasks', kind: 'runs-code', match: { type: 'glob', glob: '.vscode/{tasks,launch,settings}.json' }, read: 'allow', write: 'ask', why: 'The editor runs the commands it names.' },
  { name: 'ci-workflows', kind: 'runs-code', match: { type: 'glob', glob: '{.github/workflows,.gitlab-ci.yml}' }, read: 'allow', write: 'ask', why: 'CI runs it on the next push.' },
];

/**
 * What an fs instance treats as sensitive when its config names no list. Reads of gitignored files, env files, keys,
 * credential files and files holding tokens or passwords ask the person; every write of one asks, and so does every
 * write of a file that leads to running code (`RUNS_CODE_RULES`).
 */
export const DEFAULT_SENSITIVITY_RULES: readonly SensitivityRule[] = [
  { name: 'gitignored', kind: 'gitignored', match: { type: 'gitignored' }, read: 'ask', write: 'ask', why: 'Git ignores it: build output, local settings or secrets kept out of the repository.' },
  { name: 'env-files', kind: 'env', match: { type: 'glob', glob: '.env*' }, except: ['.env.example', '.env.sample', '.env.template'], read: 'ask', write: 'ask', why: 'Env files hold keys and passwords.' },
  { name: 'key-files', kind: 'key', match: { type: 'glob', glob: '*.{pem,key,pfx,p12,jks,keystore,ppk,asc}' }, read: 'ask', write: 'ask', why: 'Key files hold private keys and certificates.' },
  // named by their kinds rather than `id_*`, which would catch source files such as `id_map.ts`
  { name: 'ssh-keys', kind: 'key', match: { type: 'glob', glob: 'id_{rsa,dsa,ecdsa,ed25519}*' }, read: 'ask', write: 'ask', why: 'SSH keys let whoever holds them sign in as you.' },
  { name: 'credential-files', kind: 'credential', match: { type: 'glob', glob: '{.npmrc,.pypirc,.netrc,.git-credentials,.dockercfg,credentials,credentials.*,*.credentials,*.credentials.json}' }, read: 'ask', write: 'ask', why: 'Credential files hold tokens and passwords for other services.' },
  { name: 'private-key-content', kind: 'key', match: { type: 'content', pattern: '-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED |PGP )?PRIVATE KEY' }, read: 'ask', write: 'ask', why: 'It holds a private key.' },
  { name: 'token-content', kind: 'token', match: { type: 'content', pattern: '\\b(?:AKIA[0-9A-Z]{16}|sk-(?:proj-|ant-)?[A-Za-z0-9_-]{32,}|gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,}|xox[abprs]-[A-Za-z0-9-]{20,})' }, read: 'ask', write: 'ask', why: 'It holds what looks like an access token (AWS, OpenAI, Anthropic, GitHub or Slack).' },
  { name: 'password-content', kind: 'secret-content', match: { type: 'content', pattern: '(?:password|passwd|PASSWORD|Password|secret|SECRET|api_?key|API_?KEY|apiKey)["\']?\\s*[:=]\\s*["\'][^"\'\\s]{8,}["\']' }, read: 'ask', write: 'ask', why: 'It has a password or secret written out in it.' },
  ...RUNS_CODE_RULES,
];

/** The glob rules the old `secrets` config list stands for: each glob a credential rule, `!` globs its exceptions. */
export function rulesFromSecrets(globs: readonly string[]): SensitivityRule[] {
  const except = globs.filter((glob) => glob.startsWith('!') && glob.length > 1).map((glob) => glob.slice(1));
  return globs.filter((glob) => glob.trim() !== '' && !glob.startsWith('!')).map((glob) => ({
    name: `secret ${glob}`, kind: 'credential', match: { type: 'glob', glob }, ...(except.length === 0 ? {} : { except }),
    read: 'ask', write: 'ask', why: 'The fs config lists it as a secret.',
  }));
}

/**
 * The rule list of a config: `sensitive` when given, with git's own folder always added (`GIT_INTERNALS_RULE`);
 * else, for a config from before build 8 that names `secrets`, the default gitignored, content and runs-code rules
 * plus its globs; else the defaults.
 */
export function rulesOf(config: { readonly sensitive?: readonly SensitivityRule[] | undefined; readonly secrets?: readonly string[] | undefined }): readonly SensitivityRule[] {
  if (config.sensitive !== undefined) {
    return config.sensitive.some((rule) => rule.name === GIT_INTERNALS_RULE.name) ? config.sensitive : [...config.sensitive, GIT_INTERNALS_RULE];
  }
  if (config.secrets === undefined) { return DEFAULT_SENSITIVITY_RULES; }
  return [...DEFAULT_SENSITIVITY_RULES.filter((rule) => rule.match.type !== 'glob' || rule.kind === 'runs-code'), ...rulesFromSecrets(config.secrets)];
}

/**
 * `matchesGlob` with dot files included: `*`, `?` and `[...]` also match a leading dot, so `*.pem` finds `.secret.pem`.
 * Node's matcher has no dot option, so the second test swaps each name's leading dot for a NUL, which no glob spells
 * out but every wildcard matches; the first test keeps globs that spell the dot (`.env*`) working.
 */
function matchesDotted(subject: string, glob: string): boolean {
  return matchesGlob(subject, glob) || matchesGlob(subject.replace(/(^|\/)\./g, '$1\u0000'), glob);
}

/** Whether this platform's file systems find names without case (Windows, macOS). */
const CASELESS_FILES = process.platform === 'win32' || process.platform === 'darwin';

/** How strict an action is, to pick the strictest of several matching rules. */
const STRICTNESS = { allow: 0, ask: 1, refuse: 2 } as const;

/** What one access does under a rule. */
export function actionOf(rule: SensitivityRule, access: 'read' | 'write'): SensitivityFlag['action'] {
  return access === 'read' ? rule.read : rule.write;
}

/** The first bytes of a file as text, or `undefined` for a folder, a missing file or a binary one. */
async function headText(path: string): Promise<string | undefined> {
  let handle;
  try {
    handle = await open(path, 'r');
    const info = await handle.stat();
    if (!info.isFile()) { return undefined; }
    const bytes = new Uint8Array(Math.min(info.size, SENSITIVE_SCAN_BYTES));
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    const read = bytes.subarray(0, bytesRead);
    return read.subarray(0, 8_000).includes(0) ? undefined : new TextDecoder().decode(read);
  } catch {
    return undefined;
  } finally {
    await handle?.close();
  }
}

/** One file to judge: where it is, and the text it will hold when that is known (a write's new text). */
export interface Judged {
  readonly at: Located;
  readonly access: 'read' | 'write';
  /** Whether the call surely touches it (false for a path found in a command line). */
  readonly certain: boolean;
  /** Text to scan instead of (and as well as) the file's own: what a write puts there. */
  readonly text?: string;
  /** The path shown on the flag when it isn't the located one (a command line's word). */
  readonly shown?: string;
}

/** A compiled rule list. One per config value. */
export class Sensitivity {
  readonly rules: readonly SensitivityRule[];
  private readonly ignores: IgnoreCheck;
  private readonly patterns: ReadonlyMap<SensitivityRule, RegExp>;
  /**
   * Whether names are matched without case, as the file system finds them: on Windows and macOS `.GIT/config` and
   * `.ENV` are `.git/config` and `.env`, so a rule must not miss them.
   */
  private readonly caseless: boolean;

  constructor(rules: readonly SensitivityRule[], ignores: IgnoreCheck, options: { caseless?: boolean } = {}) {
    this.rules = rules;
    this.ignores = ignores;
    this.caseless = options.caseless ?? CASELESS_FILES;
    const patterns = new Map<SensitivityRule, RegExp>();
    for (const rule of rules) {
      if (rule.match.type !== 'content') { continue; }
      try {
        patterns.set(rule, new RegExp(rule.match.pattern, 'm'));
      } catch (error) {
        throw new FsProblem('bad-config', `The sensitive rule "${rule.name}" has a pattern that isn't a valid regular expression: ${error instanceof Error ? error.message : 'unknown problem'}. An admin fixes it in the fs config.`);
      }
    }
    this.patterns = patterns;
  }

  /** Whether the path (relative to its root, with `/`) is never served as a resource: a name rule that doesn't allow reads. */
  hides(relative: string): boolean {
    return this.byName(relative).some((rule) => rule.read !== 'allow');
  }

  /** The name rules matching a path relative to its root, or any folder above it. */
  byName(relative: string): SensitivityRule[] {
    if (relative === '') { return []; }
    const fold = (text: string) => (this.caseless ? text.toLowerCase() : text);
    const parts = fold(relative).split('/');
    return this.rules.filter((rule) => {
      if (rule.match.type !== 'glob') { return false; }
      const glob = fold(rule.match.glob);
      return parts.some((_, i) => {
        const entry = parts.slice(0, i + 1);
        const subject = glob.includes('/') ? entry.join('/') : entry[entry.length - 1] ?? '';
        if (!matchesDotted(subject, glob)) { return false; }
        return !(rule.except ?? []).map(fold).some((except) => matchesDotted(except.includes('/') ? entry.join('/') : entry[entry.length - 1] ?? '', except));
      });
    });
  }

  /** The content rules whose pattern is found in a text. */
  byContent(text: string): SensitivityRule[] {
    return [...this.patterns].filter(([, pattern]) => pattern.test(text)).map(([rule]) => rule);
  }

  /**
   * Flags from the name rules alone, for a word that may name files but can't be placed or read (a search's glob, a
   * command line's path outside the roots). Never `certain`.
   */
  named(word: string, access: 'read' | 'write'): SensitivityFlag[] {
    const rule = strictest(this.byName(word.replaceAll('\\', '/').replace(/^(?:\.\/)+/, '')), access);
    return rule === undefined ? [] : [{ path: word, kind: rule.kind, rule: rule.name, access, action: actionOf(rule, access), why: rule.why, certain: false }];
  }

  /** The flags for files a call would touch: the strictest matching rule per file and access. */
  async flags(items: readonly Judged[], signal?: AbortSignal): Promise<SensitivityFlag[]> {
    const ignored = await this.ignoredOf(items.map((item) => item.at), signal);
    const flags: SensitivityFlag[] = [];
    for (const item of items) {
      const matched = await this.matching(item.at, { ignored: ignored.has(item.at.path), content: true, ...(item.text === undefined ? {} : { text: item.text }) });
      const rule = strictest(matched, item.access);
      if (rule === undefined) { continue; }
      flags.push({ path: item.shown ?? (item.at.relative === '' ? item.at.root.name : item.at.relative), kind: rule.kind, rule: rule.name, access: item.access, action: actionOf(rule, item.access), why: rule.why, certain: item.certain });
    }
    return flags;
  }

  /**
   * Which of these paths a read must leave out: a matching rule that doesn't allow reads. `content` also scans each
   * file's first bytes (for `grep`, which shows what files hold; `list` and `glob` show only names).
   */
  async hidden(paths: readonly Located[], options: { content: boolean }, signal?: AbortSignal): Promise<Set<string>> {
    const ignored = await this.ignoredOf(paths, signal);
    const out = new Set<string>();
    for (const at of paths) {
      const matched = await this.matching(at, { ignored: ignored.has(at.path), content: options.content });
      if (matched.some((rule) => rule.read !== 'allow')) { out.add(at.path); }
    }
    return out;
  }

  /**
   * The rule a changed file falls under (names, and content now or `before` the change: a secret the change removed
   * is still on the diff's `-` lines; gitignored files are counted, not listed), if any.
   */
  async changed(at: Located, before?: string): Promise<SensitivityRule | undefined> {
    const matched = await this.matching(at, { ignored: false, content: true, ...(before === undefined ? {} : { text: before }) });
    // a diff is a read: a rule that allows reads (package.json) leaves it shown
    return strictest(matched.filter((rule) => rule.read !== 'allow'), 'read');
  }

  /** Every rule matching a file. */
  private async matching(at: Located, options: { ignored: boolean; content: boolean; text?: string }): Promise<SensitivityRule[]> {
    const matched = this.byName(at.relative);
    if (options.ignored) { matched.push(...this.rules.filter((rule) => rule.match.type === 'gitignored')); }
    if (options.content && this.patterns.size > 0) {
      const texts = [options.text, await headText(at.path)].filter((text): text is string => text !== undefined);
      for (const text of texts) { matched.push(...this.byContent(text.slice(0, SENSITIVE_SCAN_BYTES))); }
    }
    return [...new Set(matched)];
  }

  /**
   * Which paths git ignores, asked only when a rule cares. A root that is itself ignored by the work tree around it (a
   * root an admin chose inside a build or data folder) says nothing about its files, so only the paths of roots git
   * doesn't ignore are asked about.
   */
  private async ignoredOf(places: readonly Located[], signal?: AbortSignal): Promise<ReadonlySet<string>> {
    if (places.length === 0 || !this.rules.some((rule) => rule.match.type === 'gitignored')) { return new Set(); }
    const ignoredRoots = await this.ignores.ignored([...new Set(places.map((at) => at.root.folder))], signal);
    const asked = places.filter((at) => !ignoredRoots.has(normalize(at.root.folder))).map((at) => at.path);
    return asked.length === 0 ? new Set() : this.ignores.ignored(asked, signal);
  }
}

/**
 * Whether the person saw a file on an approved card: a flag names it or a folder above it, or, for a flag made from a
 * search's glob (never `certain`), the glob matches it (a glob with `/` against the path's trailing parts, one
 * without against its name). Only flags count: approving a card that showed none unhides nothing.
 */
export function shownOn(flags: readonly SensitivityFlag[], relative: string): boolean {
  const parts = relative.split('/');
  return flags.some((flag) => {
    if (flag.path === relative || relative.startsWith(`${flag.path}/`)) { return true; }
    if (flag.certain) { return false; }
    const glob = flag.path.replaceAll('\\', '/').replace(/^(?:\.\/)+/, '');
    if (!glob.includes('/')) { return matchesDotted(parts[parts.length - 1] ?? '', glob); }
    return parts.some((_, i) => matchesDotted(parts.slice(i).join('/'), glob));
  });
}

/** The strictest of the rules for an access. */
export function strictest(rules: readonly SensitivityRule[], access: 'read' | 'write'): SensitivityRule | undefined {
  let best: SensitivityRule | undefined;
  for (const rule of rules) {
    if (best === undefined || STRICTNESS[actionOf(rule, access)] > STRICTNESS[actionOf(best, access)]) { best = rule; }
  }
  return best;
}

/** How many paths go on one `git check-ignore` command line (Windows caps a command line at 32k characters). */
const CHECK_CHUNK = 100;

/** Which files git ignores, through `git check-ignore`, grouped by the work tree each path is in. */
export class GitIgnores implements IgnoreCheck {
  private readonly exec: Exec;
  private readonly timeout: number;

  constructor(exec: Exec, timeout: number) {
    this.exec = exec;
    this.timeout = timeout;
  }

  async ignored(paths: readonly string[], signal?: AbortSignal): Promise<ReadonlySet<string>> {
    const tops = new Map<string, string | undefined>();
    const byTop = new Map<string, string[]>();
    for (const path of paths) {
      const top = await workTreeOf(normalize(path), tops);
      if (top === undefined) { continue; }
      const rel = inside(top, normalize(path));
      if (rel === undefined || rel === '' || rel === '.git' || rel.startsWith('.git/')) { continue; }
      byTop.set(top, [...(byTop.get(top) ?? []), rel]);
    }
    const out = new Set<string>();
    for (const [top, rels] of byTop) {
      for (const rel of await this.ignoredIn(top, rels, signal)) { out.add(normalize(join(top, rel))); }
    }
    return out;
  }

  /** Which of these paths (relative to the work tree, with `/`; a trailing `/` asks about a folder) git ignores. */
  async ignoredIn(top: string, rels: readonly string[], signal?: AbortSignal): Promise<Set<string>> {
    const out = new Set<string>();
    for (let i = 0; i < rels.length; i += CHECK_CHUNK) {
      const chunk = rels.slice(i, i + CHECK_CHUNK);
      const run = await runGit(this.exec, top, ['check-ignore', '--', ...chunk], { timeout: this.timeout, signal });
      // 0: some are ignored, 1: none are; anything else (git missing, a path outside the tree) judges nothing
      if (run.ended !== 'exit' || run.exitCode !== 0) { continue; }
      // one path per line, as given (`-z` needs `--stdin`, which the exec seam can't feed)
      for (const rel of run.stdout.split(/\r?\n/)) { if (rel !== '') { out.add(rel); } }
    }
    return out;
  }
}

/** The git work tree a path is in: the nearest folder above it holding `.git`, looked up once per folder. */
async function workTreeOf(path: string, known: Map<string, string | undefined>): Promise<string | undefined> {
  const seen: string[] = [];
  let folder = dirname(path).replaceAll('\\', '/');
  for (;;) {
    if (known.has(folder)) { break; }
    seen.push(folder);
    const found = await stat(join(folder, '.git')).then(() => true, () => false);
    if (found) { known.set(folder, folder); break; }
    const up = dirname(folder).replaceAll('\\', '/');
    if (up === folder) { known.set(folder, undefined); break; }
    folder = up;
  }
  const top = known.get(folder);
  for (const below of seen) { known.set(below, top); }
  return top;
}

/**
 * A word of a command line that may be a path, whether the command writes it, and where it is looked for: under the
 * folder an earlier `cd` on the same line moved to (`folder`, as written), or nowhere that can be told (`lost`: a
 * `cd` to `-`, home or a variable). `glob` marks a word the shell expands (`*`, `?`, `[...]`, `{a,b}`), `unknown` one
 * whose path can't be told from the line (a variable, a substitution, `~`).
 */
export interface CommandPath {
  readonly word: string;
  readonly access: 'read' | 'write';
  readonly glob?: true;
  readonly unknown?: true;
  /** A plain word (no `/`, `.`, glob or variable): a path only when a file of that name exists, as `status` is not. */
  readonly bare?: true;
  readonly folder?: string;
  readonly lost?: true;
  /** Code given on the command line (`node -e`, `python -c`): fs can't tell which files it reads or writes. */
  readonly code?: true;
}

/** Commands whose path arguments are written (or removed), not only read. */
const WRITING = new Set(['rm', 'mv', 'cp', 'touch', 'tee', 'truncate', 'chmod', 'chown', 'ln', 'dd', 'install', 'shred']);

/** Commands whose arguments are text, not paths (unless the shell fills one in: `echo $KEY` prints a secret). */
const TEXT_ONLY = new Set(['echo', 'printf']);

/** Tools whose first plain word is a subcommand (`git add`, `npm test`); after `run`/`exec` the next word is a script name. */
const SUBCOMMANDS = new Set(['git', 'npm', 'npx', 'pnpm', 'yarn', 'cargo', 'docker', 'gh', 'go', 'dotnet', 'pip', 'systemctl']);
const RUNNERS = new Set(['run', 'run-script', 'exec', 'x', 'dlx']);

/** Tools whose first plain word is a pattern or a script, not a path (`grep foo src`, `sed s/a/b/ f`), unless `-e` gave it. */
const PATTERN_FIRST = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ag', 'sed', 'awk', 'gawk', 'jq', 'yq']);

/** Options whose next word is a pattern or code, never a path (`grep -e x`, `node -e "..."`, `git commit -m "..."`). */
const VALUE_OPTIONS: Readonly<Record<string, ReadonlySet<string>>> = {
  grep: new Set(['-e', '--regexp']), egrep: new Set(['-e']), fgrep: new Set(['-e']), rg: new Set(['-e', '--regexp']), sed: new Set(['-e']),
  git: new Set(['-m', '--message', '--format', '--pretty', '-c']), gh: new Set(['-m', '--title', '--body', '-t', '-b']),
  xargs: new Set(['-I', '-n', '-L', '-P', '-d', '-s', '-E']),
};

/** Options whose next word is code to run: fs can't tell what files it touches, so the call says so (`node -e`). */
const CODE_OPTIONS: Readonly<Record<string, ReadonlySet<string>>> = {
  node: new Set(['-e', '--eval', '-p', '--print']), deno: new Set(['--eval']), python: new Set(['-c']), python3: new Set(['-c']), py: new Set(['-c']),
  ruby: new Set(['-e']), perl: new Set(['-e', '-pe', '-ne', '-pie', '-lne', '-lpe']),
};

/** Shells whose `-c` runs a command line of its own: that line is read for paths too. */
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash']);

/** Options that move one command to another folder (`git -C dir`, `npm --prefix dir`): its paths are read there. */
const FOLDER_OPTIONS: Readonly<Record<string, ReadonlySet<string>>> = {
  git: new Set(['-C']), npm: new Set(['--prefix', '-C']), pnpm: new Set(['-C', '--dir']), yarn: new Set(['--cwd']), make: new Set(['-C']),
};

/** Words that run the next word as the program (`xargs rm`, `sudo cat`, `env X=1 node`). */
const PREFIXES = new Set(['xargs', 'env', 'time', 'nice', 'nohup', 'sudo', 'command', 'exec']);

/** Whether an option of sed or perl edits its files in place (`sed -i`, `sed -i.bak`, `perl -pi`). */
function editsInPlace(program: string, word: string): boolean {
  if (program !== 'sed' && program !== 'perl') { return false; }
  return word === '--in-place' || word.startsWith('--in-place=') || /^-[a-zA-Z]*i/.test(word);
}

/** Commands that only set or show shell state: their words are names and values, not paths (`export PATH=...`). */
const NO_PATHS = new Set(['export', 'unset', 'alias', 'unalias', 'set', 'declare', 'local', 'readonly', 'typeset', 'sleep', 'true', 'false', 'exit', 'return', 'shift', 'wait']);

/** Commands that move the shell to another folder for the rest of the line. */
const MOVING = new Set(['cd', 'pushd']);

/** One token of a command line: a word, or an operator (`|`, `&&`, `;`, `>` ...). */
type Token = { readonly type: 'word'; readonly text: string } | { readonly type: 'op'; readonly text: string };

/** Split a POSIX command line into words and operators, honouring quotes and backslashes. */
export function tokenize(command: string): Token[] {
  const tokens: Token[] = [];
  let word = '';
  let quoted = false;
  let quote: '"' | '\'' | undefined;
  const end = () => {
    if (word !== '' || quoted) { tokens.push({ type: 'word', text: word }); }
    word = '';
    quoted = false;
  };
  for (let i = 0; i < command.length; i += 1) {
    const c = command[i] ?? '';
    if (quote !== undefined) {
      if (c === quote) { quote = undefined; } else if (c === '\\' && quote === '"' && i + 1 < command.length) { i += 1; word += command[i] ?? ''; } else { word += c; }
      continue;
    }
    if (c === '"' || c === '\'') { quote = c; quoted = true; continue; }
    if (c === '\\' && i + 1 < command.length) { i += 1; word += command[i] ?? ''; continue; }
    if (c === '\n') { end(); tokens.push({ type: 'op', text: ';' }); continue; }
    if (/\s/.test(c)) { end(); continue; }
    const op = /^(?:&&|\|\||>>|<<-?|\d?>&?\d?|<|\||;|&)/.exec(command.slice(i))?.[0];
    if (op !== undefined && !(/^\d/.test(op) && word !== '')) {
      end();
      tokens.push({ type: 'op', text: op });
      i += op.length - 1;
      continue;
    }
    word += c;
  }
  end();
  return tokens;
}

/**
 * The words of a command line that may name files, with whether the command writes them: redirect targets and the
 * arguments of commands like `rm`, `mv` and `tee` are writes, other arguments reads. Options and env assignments are
 * left out; globs, variables and `~` are kept and marked. A `cd` moves where later words are looked for. A guess: the
 * shell may do anything, so the flags it leads to are never `certain`.
 */
export function commandPaths(command: string): CommandPath[] {
  const out: CommandPath[] = [];
  // what the next word is: an option's value to skip (a pattern, a message), a folder (`git -C`), code (`node -e`) or
  // a shell's command line (`bash -c`); and whether a pattern-first tool has its pattern
  let next: 'skip' | 'folder' | 'code' | 'shell' | undefined;
  let patterned = false;
  let program: string | undefined;
  let redirect: 'read' | 'write' | undefined;
  let moved = false;
  let folder: string | undefined;
  let lost = false;
  // the folder one command runs in (`git -C x`), and how it was started (`xargs rm`)
  let own: string | undefined;
  let prefixed: string | undefined;
  // `sed -i`, `perl -i`: its files are written
  let inPlace = false;
  // `find`: its start folders, whether its predicates began, and whether it deletes or runs a writer on what it finds
  let finds: string[] = [];
  let predicates = false;
  let findWrites = false;
  // plain words of the current command already taken as its subcommand, and the word before
  let sub = 0;
  let lastWord = '';
  const join = (base: string | undefined, word: string): string => (isAbsolute(word) || base === undefined ? word : `${base}/${word}`);
  const where = (): string | undefined => (own === undefined ? folder : join(folder, own));
  const place = (): Pick<CommandPath, 'folder' | 'lost'> => {
    const at = where();
    return lost ? { lost: true } : at === undefined ? {} : { folder: at };
  };
  const push = (word: string, access: 'read' | 'write') => {
    if (plausiblePath(word)) {
      const bare = access === 'read' && !/[\\/.*?[{$`~]/.test(word);
      out.push({ word, access, ...(isGlob(word) ? { glob: true } : {}), ...(unknownWord(word) ? { unknown: true } : {}), ...(bare ? { bare: true } : {}), ...place() });
    }
  };
  const endProgram = () => {
    // `cd` alone goes home, which is no folder of ours
    if (program !== undefined && MOVING.has(program) && !moved) { lost = true; }
    for (const start of finds) { push(start, findWrites ? 'write' : 'read'); }
    program = undefined;
    moved = false;
    sub = 0;
    next = undefined;
    patterned = false;
    own = undefined;
    prefixed = undefined;
    inPlace = false;
    finds = [];
    predicates = false;
    findWrites = false;
  };
  for (const token of tokenize(stripHeredocs(command))) {
    if (token.type === 'op') {
      // `2>&1` points one output at another: no file, and the command goes on
      if (/^\d?>&\d?$/.test(token.text)) { continue; }
      // a here-document's delimiter (`<<'EOF'`) is no file; its text was taken out above
      if (token.text.startsWith('<<')) { next = 'skip'; continue; }
      if (token.text.includes('>') && !token.text.includes('&')) { redirect = 'write'; } else if (token.text === '<') { redirect = 'read'; } else { endProgram(); redirect = undefined; }
      continue;
    }
    const word = token.text;
    if (next === 'skip' && program === undefined) { next = undefined; continue; }
    if (redirect !== undefined) { push(word, redirect); redirect = undefined; continue; }
    if (program === undefined) {
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) { continue; }
      program = word.split('/').pop() ?? word;
      continue;
    }
    if (MOVING.has(program)) {
      if (moved || (word.startsWith('-') && word !== '-')) { continue; }
      moved = true;
      if (word === '-' || !plausiblePath(word) || isGlob(word) || unknownWord(word)) { lost = true; continue; }
      folder = join(folder, word);
      continue;
    }
    if (next !== undefined) {
      const kind = next;
      next = undefined;
      if (kind === 'skip') { continue; }
      if (kind === 'folder') { if (unknownWord(word)) { lost = true; } else { own = own === undefined ? word : join(own, word); } continue; }
      if (kind === 'code') { out.push({ word: `${program} ${lastWord}`, access: 'write', code: true, ...place() }); continue; }
      // a shell's own command line: its paths, placed under where this one runs
      for (const inner of commandPaths(word)) {
        const at = where();
        const { folder: innerFolder, lost: innerLost, ...rest } = inner;
        out.push(lost || innerLost === true ? { ...rest, lost: true } : innerFolder === undefined ? (at === undefined ? rest : { ...rest, folder: at }) : { ...rest, folder: join(at, innerFolder) });
      }
      continue;
    }
    // a prefix runs the next plain word as the program (`xargs rm`, `sudo cat`)
    if (PREFIXES.has(program)) {
      if (VALUE_OPTIONS[program]?.has(word) === true) { next = 'skip'; continue; }
      if (word.startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) { continue; }
      prefixed = program;
      program = word.split('/').pop() ?? word;
      // `xargs rm` removes what its input names, which the line doesn't say
      if (prefixed === 'xargs' && WRITING.has(program)) { out.push({ word: `xargs ${program}`, access: 'write', unknown: true, ...place() }); }
      continue;
    }
    if (TEXT_ONLY.has(program) && !unknownWord(word)) { continue; }
    if (NO_PATHS.has(program)) { continue; }
    const folderOption = /^(--[a-z-]+)=(.+)$/.exec(word);
    if (folderOption !== null && FOLDER_OPTIONS[program]?.has(folderOption[1] ?? '') === true) { own = own === undefined ? folderOption[2] : join(own, folderOption[2] ?? ''); continue; }
    if (FOLDER_OPTIONS[program]?.has(word) === true) { next = 'folder'; continue; }
    if (SHELLS.has(program) && /^-[a-z]*c$/.test(word)) { next = 'shell'; continue; }
    if (CODE_OPTIONS[program]?.has(word) === true) { lastWord = word; next = 'code'; if (editsInPlace(program, word)) { inPlace = true; } continue; }
    if (editsInPlace(program, word)) { inPlace = true; continue; }
    if (VALUE_OPTIONS[program]?.has(word) === true) { next = 'skip'; if (PATTERN_FIRST.has(program)) { patterned = true; } continue; }
    if (program === 'find') {
      if (!predicates && !word.startsWith('-') && word !== '(' && word !== '!') { finds.push(word); continue; }
      predicates = true;
      if (word === '-delete') { findWrites = true; }
      if (WRITING.has(lastWord) && (lastWord === 'rm' || lastWord === 'mv' || lastWord === 'shred')) { findWrites = true; }
      lastWord = word;
      continue;
    }
    if (PATTERN_FIRST.has(program) && !patterned && !word.startsWith('-')) { patterned = true; continue; }
    // a subcommand is a plain word (`git add`), never one that reads as a path
    if (SUBCOMMANDS.has(program) && !word.startsWith('-') && !pathLike(word)) {
      const taken = sub === 0 || (sub === 1 && RUNNERS.has(lastWord));
      if (taken) { sub += 1; lastWord = word; continue; }
    }
    lastWord = word;
    push(word, WRITING.has(program) || inPlace ? 'write' : 'read');
  }
  endProgram();
  return out;
}

/**
 * A command line without its here-documents' text (`cat > f <<'EOF'` ... `EOF`): what is between is input, not words
 * of the command.
 */
export function stripHeredocs(command: string): string {
  const lines = command.split('\n');
  const out: string[] = [];
  let until: string | undefined;
  let tabs = false;
  for (const line of lines) {
    if (until !== undefined) {
      if ((tabs ? line.replace(/^\t+/, '') : line) === until) { until = undefined; }
      continue;
    }
    out.push(line);
    const doc = /<<(-?)\s*(['"]?)([A-Za-z_][\w-]*)\2/.exec(line);
    if (doc !== null) { until = doc[3]; tabs = doc[1] === '-'; }
  }
  return out.join('\n');
}

/**
 * Where a path written for the shell is on this machine: Git Bash on Windows writes drives as `/e/GitHub`, which is
 * `E:/GitHub`. Other paths are as written.
 */
export function hostPath(word: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== 'win32') { return word; }
  const drive = /^\/([A-Za-z])(\/|$)/.exec(word);
  return drive === null ? word : `${(drive[1] ?? '').toUpperCase()}:/${word.slice(drive[0].length)}`;
}

/** Whether a word reads as a path (a `/` or `\\`, a leading `.`, or a file extension), not a plain word or text. */
function pathLike(word: string): boolean {
  return /[\\/]/.test(word) || word.startsWith('.') || /\.[A-Za-z0-9]{1,10}$/.test(word);
}

/** Whether a word could be a file path worth judging (a glob, a variable or `~` counts). */
function plausiblePath(word: string): boolean {
  if (word === '' || word.startsWith('-') || /^[a-z]+:\/\//i.test(word) || NOWHERE.has(word)) { return false; }
  return unknownWord(word) || !/[()<>|;&]/.test(word);
}

/** Paths that name no file: what is written there is thrown away. */
const NOWHERE: ReadonlySet<string> = new Set(['/dev/null', 'NUL', 'nul']);

/** Whether the shell makes a word into a path the line doesn't spell out: a variable, a substitution or `~`. */
export function unknownWord(word: string): boolean {
  return /[$`]/.test(word) || word.startsWith('~') || /[=:]~/.test(word);
}

/** Whether the shell expands a word as a glob. */
function isGlob(word: string): boolean {
  return /[*?[{]/.test(word);
}

/** Whether a path starts at a drive or the file system's top, not at the folder a command runs in. */
function isAbsolute(path: string): boolean {
  return path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path);
}

/**
 * The paths a shell glob expands to, as the shell does it: one folder level per `/`, a wildcard part matched against
 * the names in its folder (dot files included, to judge more rather than less), at most `limit` of them.
 */
async function expandGlob(start: string, word: string, limit: number): Promise<string[]> {
  const slashed = word.replaceAll('\\', '/');
  const drive = /^[A-Za-z]:\//.exec(slashed)?.[0];
  let folders = [drive ?? (slashed.startsWith('/') ? '/' : start)];
  const parts = slashed.slice(drive?.length ?? 0).split('/').filter((part) => part !== '' && part !== '.');
  for (const part of parts) {
    const next: string[] = [];
    for (const folder of folders) {
      if (next.length >= limit) { break; }
      if (!isGlob(part)) { next.push(join(folder, part)); continue; }
      const names = await readdir(folder).catch((): string[] => []);
      for (const name of names) {
        if (next.length >= limit) { break; }
        if (matchesDotted(name, part === '**' ? '*' : part)) { next.push(join(folder, name)); }
      }
    }
    folders = next;
  }
  return folders.map((path) => normalize(path));
}

/** What `commandFlags` needs: the roots, the rules, and how to tell an existing file. */
export interface CommandCheck {
  readonly guard: PathGuard;
  readonly rules: Sensitivity;
  /** The folder the command runs in (absolute); `undefined` for the first root. */
  readonly cwd: string | undefined;
  /** Whether a path is a file now. */
  readonly isFile: (path: string) => Promise<boolean>;
  /** How many files one glob may expand to. */
  readonly globLimit: number;
  /** The platform the shell runs on (Git Bash on Windows writes `/e/x` for `E:/x`); this one's when not given. */
  readonly platform?: NodeJS.Platform;
  readonly signal?: AbortSignal;
}

/**
 * The sensitivity flags of a command line, none `certain`. Each word is placed against the folder it runs in (after
 * any `cd` before it on the line), a glob expanded to the files it matches there, and every file there is judged by
 * name, gitignore and content (a read of a word that is no file is no read, as `npm run build`; a write may create
 * it). A word that leads to no flagged file is still judged by its name (`cat ~/.ssh/id_rsa`, a missing `.env`), so a
 * plainly sensitive name always shows. A word fs can't place in the roots (a variable, `~`, after a `cd` that can't be
 * followed, a path or glob that leads outside them) that no name rule flags gets an `unknown-path` flag, which asks.
 */
export async function commandFlags(check: CommandCheck, command: string): Promise<SensitivityFlag[]> {
  const out: SensitivityFlag[] = [];
  for (const path of commandPaths(command)) {
    // code given on the line: what it touches can't be told
    if (path.code === true) { out.push(codeFlag(path)); continue; }
    const where = path.lost === true || path.unknown === true ? undefined : await placed(check, path);
    const existing = await Promise.all((where ?? []).map(async (at) => ({ at, there: await check.isFile(at.path) })));
    // a plain word (`add`, `test`) is a path only when a file of that name is there
    if (path.bare === true && !existing.some(({ there }) => there)) { continue; }
    const judged: Judged[] = existing.filter(({ there }) => there || (path.access === 'write' && path.glob !== true)).map(({ at }) => ({
      at, access: path.access, certain: false, shown: path.glob === true ? (at.relative === '' ? at.root.name : at.relative) : path.word,
    }));
    const flags = await check.rules.flags(judged, check.signal);
    if (flags.length > 0) { out.push(...flags); continue; }
    const named = check.rules.named(path.word, path.access);
    if (named.length > 0 || where !== undefined) { out.push(...named); continue; }
    // a word that can't be placed: a variable or `~` is not known; a written path outside the folders is outside them
    if (path.lost === true || path.unknown === true || path.glob === true) { out.push(unknownPathFlag(path)); continue; }
    // a plain word with no file of that name inside the folders (`status`, `NOT IGNORED`) is no path
    if (pathLike(path.word)) { out.push(outsidePathFlag(path)); }
  }
  return out;
}

/** The flag of a command line's path that leads outside the roots: fs can't check what it is, so it asks. */
function outsidePathFlag(path: CommandPath): SensitivityFlag {
  return { path: path.word, kind: 'unknown-path', rule: OUTSIDE_PATH_RULE, access: path.access, action: 'ask', why: 'It is outside the folders fs works in, so fs can\'t check what it is.', certain: false };
}

/** The flag of code given on a command line (`node -e`, `python -c`): fs can't check what it reads or writes, so it asks. */
function codeFlag(path: CommandPath): SensitivityFlag {
  return { path: path.word, kind: 'unknown-path', rule: CODE_RULE, access: 'write', action: 'ask', why: 'It runs code given on the command line, so fs can\'t check which files it reads or writes.', certain: false };
}

/** The rule name of a flag for code given on a command line. */
export const CODE_RULE = 'unchecked-code';

/** The rule name of a flag for a path outside the roots (its kind is `unknown-path`, so older hubs show it too). */
export const OUTSIDE_PATH_RULE = 'outside-path';

/** The flag of a command line's path fs can't place in the roots: nothing about it can be checked, so it asks. */
function unknownPathFlag(path: CommandPath): SensitivityFlag {
  return { path: path.word, kind: 'unknown-path', rule: 'unknown-path', access: path.access, action: 'ask', why: 'fs can\'t tell where this path leads (a variable, ~, or a cd it can\'t follow).', certain: false };
}

/**
 * Where a command line's word leads in the roots: one place, or each file a glob expands to; `undefined` when it, or a
 * file its glob matches, is outside them.
 */
async function placed(check: CommandCheck, path: CommandPath): Promise<Located[] | undefined> {
  try {
    const host = (word: string) => hostPath(word, check.platform);
    const folder = path.folder === undefined ? check.cwd : check.guard.resolve(host(path.folder), { write: false, cwd: check.cwd }).path;
    if (path.glob !== true) { return [check.guard.resolve(host(path.word), { write: false, cwd: folder })]; }
    // a glob too costly to expand is a path fs can't tell
    if (globProblem(path.word) !== undefined) { return undefined; }
    const start = folder ?? check.guard.resolve('', { write: false }).root.folder;
    const found = (await expandGlob(start, host(path.word), check.globLimit)).map((file) => check.guard.locate(file));
    return found.every((at) => at !== undefined) ? found : undefined;
  } catch (error) {
    if (error instanceof FsProblem) { return undefined; }
    throw error;
  }
}
