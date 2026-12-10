import { execFileSync } from 'node:child_process';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import type { SensitivityRule } from '@fnloom/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Located } from './index.ts';
import { RootGuard } from './paths.ts';
import { DEFAULT_SENSITIVITY_RULES, GIT_INTERNALS_RULE, GitIgnores, RUNS_CODE_RULES, Sensitivity, commandFlags, commandPaths, hostPath, rulesOf } from './sensitive.ts';
import { NodeExec } from './shell.ts';
import { NO_IGNORES, ignoring, tempFolder } from './testing.ts';

const exec = new NodeExec({ outputMax: 100_000, progressEvery: 1_000 });

describe('the default sensitivity rules', () => {
  const rules = new Sensitivity(DEFAULT_SENSITIVITY_RULES, NO_IGNORES);
  const named = (path: string) => rules.byName(path).map((rule) => rule.name);

  it.each([
    ['.env', 'env-files'], ['config/.env.local', 'env-files'], ['.envrc', 'env-files'],
    ['server.pem', 'key-files'], ['certs/.secret.key', 'key-files'], ['store.p12', 'key-files'],
    ['home/.ssh/id_rsa', 'ssh-keys'], ['id_ed25519.pub', 'ssh-keys'],
    ['.npmrc', 'credential-files'], ['.git-credentials', 'credential-files'], ['aws/credentials', 'credential-files'], ['gcp.credentials.json', 'credential-files'],
    ['vault/.env/anything.txt', 'env-files'],
  ])('flags %s by name (%s)', (path, rule) => {
    expect(named(path)).toEqual([rule]);
    expect(rules.hides(path)).toBe(true);
  });

  it('matches without case where the file system finds names without case', () => {
    const caseless = new Sensitivity(DEFAULT_SENSITIVITY_RULES, NO_IGNORES, { caseless: true });
    for (const path of ['.GIT/config', '.Git/hooks/pre-commit', 'PACKAGE.JSON', '.ENV', 'Server.PEM']) {
      expect(caseless.named(path, 'write'), path).toEqual([expect.objectContaining({ action: 'ask' })]);
    }
    expect(caseless.hides('.ENV.example')).toBe(false);
    expect(new Sensitivity(DEFAULT_SENSITIVITY_RULES, NO_IGNORES, { caseless: false }).named('.GIT/config', 'write')).toEqual([]);
  });

  it.each(['.env.example', '.env.sample', 'src/id_map.ts', 'README.md', 'keys.ts', 'credentialsHelper.ts'])('leaves %s alone', (path) => {
    expect(named(path)).toEqual([]);
    expect(rules.hides(path)).toBe(false);
  });

  it.each([
    ['-----BEGIN OPENSSH PRIVATE KEY-----\nabc', 'private-key-content'],
    ['aws = AKIAABCDEFGHIJKLMNOP', 'token-content'],
    [`const key = "sk-proj-${'a'.repeat(40)}";`, 'token-content'],
    [`token: ghp_${'A'.repeat(36)}`, 'token-content'],
    ['DB_PASSWORD="hunter2hunter2"', 'password-content'],
    ['password: \'correct horse\'', undefined],
    ['const password = process.env.PASSWORD;', undefined],
  ])('scans content: %s', (text, rule) => {
    expect(rules.byContent(text).map((r) => r.name)).toEqual(rule === undefined ? [] : [rule]);
  });
});

describe('Sensitivity', () => {
  let tmp: Awaited<ReturnType<typeof tempFolder>>;
  let guard: RootGuard;
  const at = (path: string): Located => guard.resolve(path, { write: false });

  beforeEach(async () => {
    tmp = await tempFolder();
    guard = new RootGuard([{ path: tmp.path, name: 'work', writable: true, index: 'none' }]);
    await mkdir(`${tmp.path}/src`, { recursive: true });
    await writeFile(`${tmp.path}/src/app.ts`, 'export const a = 1;\n');
    await writeFile(`${tmp.path}/src/config.ts`, 'export const apiKey = "abcdefgh12345678";\n');
    await writeFile(`${tmp.path}/.env`, 'X=1\n');
  });
  afterEach(() => tmp.cleanup());

  it('flags reads that ask, every write, and the content a write would put there', async () => {
    const rules = new Sensitivity(DEFAULT_SENSITIVITY_RULES, NO_IGNORES);
    const flags = await rules.flags([
      { at: at('.env'), access: 'read', certain: true },
      { at: at('src/app.ts'), access: 'read', certain: true },
      { at: at('src/config.ts'), access: 'read', certain: true },
      { at: at('src/new.ts'), access: 'write', certain: true, text: '-----BEGIN RSA PRIVATE KEY-----' },
    ]);
    expect(flags).toEqual([
      { path: '.env', kind: 'env', rule: 'env-files', access: 'read', action: 'ask', why: 'Env files hold keys and passwords.', certain: true },
      expect.objectContaining({ path: 'src/config.ts', rule: 'password-content', action: 'ask' }),
      expect.objectContaining({ path: 'src/new.ts', rule: 'private-key-content', access: 'write', action: 'ask' }),
    ]);
  });

  it('picks the strictest rule, and a configured list replaces the defaults', async () => {
    const list: SensitivityRule[] = [
      { name: 'secrets-folder', kind: 'credential', match: { type: 'glob', glob: 'src/*' }, except: ['src/app.ts'], read: 'refuse', write: 'refuse', why: 'Not for agents.' },
      { name: 'ts', kind: 'credential', match: { type: 'glob', glob: '*.ts' }, read: 'allow', write: 'ask', why: 'Allowed.' },
    ];
    const rules = new Sensitivity(list, NO_IGNORES);
    const flags = await rules.flags([{ at: at('src/config.ts'), access: 'read', certain: true }, { at: at('src/app.ts'), access: 'read', certain: true }, { at: at('.env'), access: 'read', certain: true }]);
    expect(flags.map((f) => [f.path, f.rule, f.action])).toEqual([['src/config.ts', 'secrets-folder', 'refuse'], ['src/app.ts', 'ts', 'allow']]);
    expect([...await rules.hidden([at('src/config.ts'), at('src/app.ts')], { content: false })]).toEqual([at('src/config.ts').path]);
  });

  it('flags gitignored files from git, and judges words it can only read by name', async () => {
    const rules = new Sensitivity(DEFAULT_SENSITIVITY_RULES, ignoring([at('src/app.ts').path]));
    expect((await rules.flags([{ at: at('src/app.ts'), access: 'write', certain: false }]))[0]).toMatchObject({ kind: 'gitignored', access: 'write', action: 'ask', certain: false });
    expect(rules.named('~/.ssh/id_rsa', 'read')).toEqual([expect.objectContaining({ path: '~/.ssh/id_rsa', rule: 'ssh-keys', certain: false })]);
    expect(rules.named('*.md', 'read')).toEqual([]);
  });

  it('leaves the files of a root git ignores as a whole alone (a root chosen inside a data folder)', async () => {
    const rules = new Sensitivity(DEFAULT_SENSITIVITY_RULES, ignoring([at('src/app.ts').root.folder, at('src/app.ts').path]));
    expect(await rules.flags([{ at: at('src/app.ts'), access: 'read', certain: true }])).toEqual([]);
    expect(await rules.hidden([at('src/app.ts')], { content: false })).toEqual(new Set());
  });

  it('asks the real git which files it ignores, per work tree', async () => {
    execFileSync('git', ['init', '-q'], { cwd: tmp.path });
    await writeFile(`${tmp.path}/.gitignore`, 'dist/\n*.log\n');
    await mkdir(`${tmp.path}/dist`, { recursive: true });
    await writeFile(`${tmp.path}/dist/out.js`, '');
    await writeFile(`${tmp.path}/debug.log`, '');
    const ignores = new GitIgnores(exec, 10_000);
    const found = await ignores.ignored([at('dist/out.js').path, at('debug.log').path, at('src/app.ts').path]);
    expect([...found].sort()).toEqual([at('debug.log').path, at('dist/out.js').path]);
    expect(await new GitIgnores(exec, 10_000).ignored([`${tmp.path}/../outside.txt`])).toEqual(new Set());
  });

  it('refuses a content pattern that does not compile, in words an admin can act on', () => {
    expect(() => new Sensitivity([{ name: 'bad', kind: 'token', match: { type: 'content', pattern: '(' }, read: 'ask', write: 'ask', why: 'x' }], NO_IGNORES)).toThrow(/"bad" has a pattern/);
  });
});

describe('rulesOf', () => {
  it('turns an old secrets list into rules, keeping the gitignored and content defaults', () => {
    const rules = rulesOf({ secrets: ['vault', '!vault/public.txt'] });
    expect(rules.filter((rule) => rule.match.type === 'glob' && rule.kind !== 'runs-code')).toEqual([expect.objectContaining({ name: 'secret vault', match: { type: 'glob', glob: 'vault' }, except: ['vault/public.txt'] })]);
    expect(rules.some((rule) => rule.match.type === 'gitignored')).toBe(true);
    expect(rulesOf({})).toBe(DEFAULT_SENSITIVITY_RULES);
    expect(rules.filter((rule) => rule.kind === 'runs-code')).toEqual(RUNS_CODE_RULES);
    // an admin's own list, even an empty one, still asks before writes into .git
    expect(rulesOf({ sensitive: [], secrets: ['x'] })).toEqual([GIT_INTERNALS_RULE]);
  });
});

describe('commandPaths', () => {
  it.each([
    ['cat .env', [{ word: '.env', access: 'read' }]],
    ['echo "KEY=1" > .env.local', [{ word: '.env.local', access: 'write' }]],
    ['rm -f secrets/a.pem && git status', [{ word: 'secrets/a.pem', access: 'write' }]],
    ['FOO=1 node "my file.js" 2>&1 | tee out.log', [{ word: 'my file.js', access: 'read' }, { word: 'out.log', access: 'write' }]],
    ['ls *.pem $HOME https://x.y/z', [{ word: '*.pem', access: 'read', glob: true }, { word: '$HOME', access: 'read', unknown: true }]],
    ['cd sub && cat .env; cd ../b && rm x', [{ word: '.env', access: 'read', folder: 'sub' }, { word: 'x', access: 'write', folder: 'sub/../b' }]],
    ['cd && cat .env', [{ word: '.env', access: 'read', lost: true }]],
    ['cd - && cat .env', [{ word: '.env', access: 'read', lost: true }]],
  ])('finds the paths in %s', (command, expected) => {
    expect(commandPaths(command)).toEqual(expected);
  });
});

describe('commandPaths: words that are not paths', () => {
  it.each([
    ['git add client/src/main.js && git status', [{ word: 'client/src/main.js', access: 'read' }]],
    ['echo "=== procs ===" && echo NOT IGNORED', []],
    ['printf "%s\n" hello', []],
    ['npm test', []],
    ['npm run build', []],
    ['git check-ignore -v docs/plan.md', [{ word: 'docs/plan.md', access: 'read' }]],
  ])('finds only the real paths in %s', (command, expected) => {
    const found = commandPaths(command).map(({ bare: _bare, ...rest }) => rest);
    expect(found).toEqual(expected);
  });

  it('marks a plain word as bare, so it counts only when a file of that name exists', () => {
    expect(commandPaths('cat README')).toEqual([{ word: 'README', access: 'read', bare: true }]);
    expect(commandPaths('node cli.ts')).toEqual([{ word: 'cli.ts', access: 'read' }]);
  });
});

describe('commandPaths: the commands of the approval cards that listed words as files (Phase 1 item 2)', () => {
  it.each([
    // s175337: the test output kept in /tmp and read back; `npm test` is a subcommand, the grep pattern no path
    ['cd /e/GitHub/hitl && npm test 2>&1 | tail -60 > /tmp/t.txt; grep -E "pass |fail |tests " /tmp/t.txt | head -20',
      [{ word: '/tmp/t.txt', access: 'write', folder: '/e/GitHub/hitl' }, { word: '/tmp/t.txt', access: 'read', folder: '/e/GitHub/hitl' }]],
    // s175400 (reconstructed: the screenshot shows only the card's rows): echo text and a grep pattern are no files
    ['tail -5 /tmp/t.txt; echo "=== procs ==="; tasklist | grep node', [{ word: '/tmp/t.txt', access: 'read' }]],
    // s175635 (reconstructed from the card's rows): git subcommands and echo text are no files
    ['cd /e/GitHub/hitl && ls .hitl && cat .hitl/../.gitignore; echo "=== is .hitl tracked? ==="; git check-ignore -v .hitl || echo "NOT IGNORED"; git status --short .hitl',
      [{ word: '.hitl', access: 'read', folder: '/e/GitHub/hitl' }, { word: '.hitl/../.gitignore', access: 'read', folder: '/e/GitHub/hitl' }, { word: '.hitl', access: 'read', folder: '/e/GitHub/hitl' }, { word: '.hitl', access: 'read', folder: '/e/GitHub/hitl' }]],
    // s175834: a here-document's text is input, not words; a commit message no file
    ['cd /e/GitHub/hitl && cat > /tmp/msg.txt <<\'EOF\'\n0.8.0: worktrees, wherever they are\n\nEvery git worktree of a served project (another folder, another drive, ...)\nEOF\ngit commit -F /tmp/msg.txt && git commit -m "Release 0.8.0"',
      [{ word: '/tmp/msg.txt', access: 'write', folder: '/e/GitHub/hitl' }, { word: '/tmp/msg.txt', access: 'read', folder: '/e/GitHub/hitl' }]],
    // node -e runs code: what it touches can't be told, so it is flagged as unchecked
    ['export PATH="/c/Users/me/AppData/Local/Programs/MinGit/cmd:$PATH" && sleep 25 && node -e "console.log(1)"', [{ word: 'node -e', access: 'write', code: true }]],
  ])('%s', (command, expected) => {
    expect(commandPaths(command).map(({ bare: _bare, ...rest }) => rest)).toEqual(expected);
  });
});

describe('hostPath', () => {
  it('reads Git Bash drives on Windows only', () => {
    expect(hostPath('/e/GitHub/hitl', 'win32')).toBe('E:/GitHub/hitl');
    expect(hostPath('/c', 'win32')).toBe('C:/');
    expect(hostPath('/tmp/t.txt', 'win32')).toBe('/tmp/t.txt');
    expect(hostPath('/e/GitHub/hitl', 'linux')).toBe('/e/GitHub/hitl');
  });
});

describe('commandFlags on the commands of the approval cards (Phase 1 item 2)', () => {
  let tmp: Awaited<ReturnType<typeof tempFolder>>;
  let guard: RootGuard;
  /** The project folder as the shell writes it: Git Bash's `/e/...` on Windows. */
  let project: string;

  beforeEach(async () => {
    tmp = await tempFolder();
    // the folder fs works in is the one above the project, as E:/GitHub is above E:/GitHub/hitl
    guard = new RootGuard([{ path: tmp.path, name: 'github', writable: true, index: 'none' }]);
    const hitl = `${tmp.path}/hitl`.replaceAll('\\', '/');
    await mkdir(`${hitl}/client/src`, { recursive: true });
    await mkdir(`${hitl}/.hitl`, { recursive: true });
    for (const file of ['README.md', 'package.json', 'package-lock.json', 'client/src/changes.js', 'client/src/main.js', '.gitignore', '.hitl/notes.json']) { await writeFile(`${hitl}/${file}`, '{}\n'); }
    project = process.platform === 'win32' ? `/${hitl[0]?.toLowerCase() ?? 'c'}${hitl.slice(2)}` : hitl;
  });
  afterEach(() => tmp.cleanup());

  const flagsOf = async (command: string) => (await commandFlags({
    guard, rules: new Sensitivity(DEFAULT_SENSITIVITY_RULES, NO_IGNORES), cwd: undefined, globLimit: 100,
    isFile: (path) => stat(path).then((info) => info.isFile(), () => false),
  }, command)).map((flag) => [flag.path, flag.access, flag.rule, flag.action]);

  it('s175653: git add of files inside the folders lists no file it can check and no subcommand', async () => {
    expect(await flagsOf(`cd ${project} && git add README.md client/src/changes.js client/src/main.js package.json package-lock.json && git status`)).toEqual([
      ['package.json', 'read', 'package-scripts', 'allow'], ['package-lock.json', 'read', 'package-scripts', 'allow'],
    ]);
  });

  it('s175337: a cd into the folders is followed, and /tmp is outside them, not "not known"', async () => {
    expect(await flagsOf(`cd ${project} && npm test 2>&1 | tail -60 > /tmp/t.txt; grep -E "pass |fail |tests " /tmp/t.txt | head -20`))
      .toEqual([['/tmp/t.txt', 'write', 'outside-path', 'ask'], ['/tmp/t.txt', 'read', 'outside-path', 'ask']]);
  });

  // reconstructed command (the screenshot shows only the card's rows)
  it('s175400: echo text and a pattern are no files', async () => {
    expect(await flagsOf('tail -5 /tmp/t.txt; echo "=== procs ==="; tasklist | grep node')).toEqual([['/tmp/t.txt', 'read', 'outside-path', 'ask']]);
  });

  // reconstructed command (the screenshot shows only the card's rows)
  it('s175635: words that exist count; subcommands, echo text and words with no file do not', async () => {
    expect(await flagsOf(`cd ${project} && ls .hitl && cat .hitl/../.gitignore; echo "=== is .hitl tracked? ==="; git check-ignore -v .hitl || echo "NOT IGNORED"; git status --short .hitl`)).toEqual([]);
  });

  it('a variable or ~ is still a path it can\'t tell, and a missing file inside the folders is nothing', async () => {
    expect(await flagsOf('cat $HOME/notes.txt; ls ~')).toEqual([['$HOME/notes.txt', 'read', 'unknown-path', 'ask'], ['~', 'read', 'unknown-path', 'ask']]);
    expect(await flagsOf(`cd ${project} && cat missing.txt docs/plan.md`)).toEqual([]);
  });
});

describe('commandPaths: folder options, nested shells, code and in-place writers (review of Phase 1 item 2)', () => {
  it.each([
    // a folder option moves that one command; a path-like word is never taken as a subcommand
    ['git -C /e/GitHub/hitl status --short .hitl', [{ word: '.hitl', access: 'read', folder: '/e/GitHub/hitl' }]],
    ['npm --prefix packages/web run build && cat README.md', [{ word: 'README.md', access: 'read' }]],
    ['npm --prefix=packages/web test -- src/a.test.ts', [{ word: 'src/a.test.ts', access: 'read', folder: 'packages/web' }]],
    ['git ./scripts/x.sh', [{ word: './scripts/x.sh', access: 'read' }]],
    // a shell's -c line is read for paths, under the folder it runs in
    ['cd sub && bash -c "cat .env && rm out.log"', [{ word: '.env', access: 'read', folder: 'sub' }, { word: 'out.log', access: 'write', folder: 'sub' }]],
    ['sh -lc "cd a && cat b.txt"', [{ word: 'b.txt', access: 'read', folder: 'a' }]],
    // code on the line is flagged as unchecked
    ['python3 -c "open(\'x\').write(\'y\')"', [{ word: 'python3 -c', access: 'write', code: true }]],
    // in-place editors, find -delete and xargs rm write
    ['sed -i "s/a/b/" src/a.ts', [{ word: 'src/a.ts', access: 'write' }]],
    ['sed -i.bak -e "s/a/b/" src/a.ts', [{ word: 'src/a.ts', access: 'write' }]],
    ['perl -pi -e "s/a/b/" src/a.ts', [{ word: 'perl -e', access: 'write', code: true }, { word: 'src/a.ts', access: 'write' }]],
    ['find dist -name "*.map" -delete', [{ word: 'dist', access: 'write' }]],
    ['find src -name "*.ts"', [{ word: 'src', access: 'read' }]],
    ['find build -type f -exec rm {} ";"', [{ word: 'build', access: 'write' }]],
    ['ls *.log | xargs rm -f', [{ word: '*.log', access: 'read', glob: true }, { word: 'xargs rm', access: 'write', unknown: true }]],
  ])('%s', (command, expected) => {
    expect(commandPaths(command).map(({ bare: _bare, ...rest }) => rest)).toEqual(expected);
  });
});
