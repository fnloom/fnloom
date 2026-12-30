import { join, resolve, sep } from 'node:path';
import { ActorId, InstanceName, LINK_PROTOCOL, MAIN_INSTANCE, PACKAGE_FORMAT, SystemName, type StoreMove, type StoreView, type SystemDataExport, type SystemPackageManifest } from '@fnloom/core';
import { readPackage, sealExport, unzip, zip } from '@fnloom/hub/package';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { COMMAND_LIST, findCommand, helpText, runCli, usageOf } from './cli.ts';
import { COMMANDS } from './commands.ts';
import { command, optionsOf, parseCommand, UsageError, type HubOptions } from './command.ts';
import { builtManifest, isExternal, isStale, readSystemJson } from '@fnloom/build';
import { npmSpec, storePlacement, STORE_URL_HISTORY, storeIgnored } from './commands/install.ts';
import { reportLines } from './commands/test.ts';
import { storeLines } from './commands/store.ts';
import { cases, fromNpm, rename, SDK_RANGE, within, withInstances } from './commands/new.ts';
import { instanceLine, systemLines } from './commands/manage.ts';
import { hubTarget } from './hub.ts';
import { FakeHub, putFolder, testIo } from './testing.ts';

const WORK = resolve(sep, 'work');
const NOTES = join(WORK, 'notes');
const MANIFEST: SystemPackageManifest = {
  format: PACKAGE_FORMAT, name: SystemName.parse('notes'), version: '1.2.0', description: 'Notes.', protocol: LINK_PROTOCOL,
  server: { entry: 'server/main.ts', external: { 'better-sqlite3': '^12.0.0' } }, client: { entry: 'client/index.ts' }, instances: 'many', runsOn: 'anywhere',
};
const text = (s: string) => new TextEncoder().encode(s);

/** A notes system folder in memory. */
function notesFolder(io: ReturnType<typeof testIo>, manifest: SystemPackageManifest = MANIFEST): void {
  putFolder(io.memory, NOTES, { 'system.json': JSON.stringify(manifest), 'shared/index.ts': '// contract', 'server/main.ts': '// server', 'client/index.ts': '// client' });
  io.built.names = ['notes'];
}

describe('arguments', () => {
  const demo = command({
    path: ['demo'], summary: 'Demo.', usage: '<name> [--flag] [--level <n>]',
    args: z.object({ positionals: z.tuple([z.string()]), values: z.object({ flag: z.boolean().default(false), level: z.string().optional() }) }),
    run: () => Promise.resolve(0),
  });

  it('configures parseArgs from the schema and checks the result with it', () => {
    expect(optionsOf(demo.args)).toEqual({ flag: { type: 'boolean' }, level: { type: 'string' } });
    expect(parseCommand(demo, ['x', '--flag', '--level', '3'])).toEqual({ positionals: ['x'], values: { flag: true, level: '3' } });
    expect(parseCommand(demo, ['x'])).toEqual({ positionals: ['x'], values: { flag: false } });
    expect(() => parseCommand(demo, [])).toThrow(UsageError);
    expect(() => parseCommand(demo, ['x', '--nope'])).toThrow(UsageError);
    expect(() => parseCommand(demo, ['x', 'y'])).toThrow(UsageError);
  });

  it('finds the longest command path, lists every command in help, and says how each is called', () => {
    expect(findCommand(['system', 'build', 'x'])?.command.path).toEqual(['system', 'build']);
    expect(findCommand(['system', 'fly'])).toBeUndefined();
    expect(usageOf({ path: ['system', 'list'], usage: '' })).toBe('harness system list');
    for (const c of COMMANDS) { expect(helpText()).toContain(c.summary); }
  });

  it('lists each command as its own module says, in the same order, and loads only the one that runs', async () => {
    // the list help and findCommand read is written out apart from the modules (so they load lazily): it must match them
    expect(COMMAND_LIST.map((c) => c.path.join(' '))).toEqual(COMMANDS.map((c) => c.path.join(' ')));
    for (const [i, entry] of COMMAND_LIST.entries()) {
      const loaded = await entry.load();
      expect(loaded).toBe(COMMANDS[i]);
      expect({ path: entry.path, usage: entry.usage, summary: entry.summary }).toEqual({ path: loaded.path, usage: loaded.usage, summary: loaded.summary });
    }
  });

  it('prints help, refuses unknown commands and bad usage, and reports failures', async () => {
    const io = testIo();
    expect(await runCli([], io)).toBe(0);
    expect(io.lines[0]).toContain('harness');
    expect(await runCli(['system', 'fly'], io)).toBe(2);
    expect(await runCli(['system', 'new'], io)).toBe(2);
    expect(io.warnings.at(-1)).toContain('usage: harness system new <name>');
    expect(await runCli(['system', 'build', 'missing'], io)).toBe(1);
    expect(io.warnings.at(-1)).toContain('has no system.json');
    expect(await runCli(['system', 'list'], io)).toBe(1);
    expect(io.warnings.at(-1)).toBe('this test has no hub');
  });

  it('reads --token - from stdin, and warns that a token typed on the command line can be seen', async () => {
    const io = testIo({ stdin: ['', 'from-stdin'] });
    const asked: HubOptions[] = [];
    const watched = { ...io, hub: (options: HubOptions) => { asked.push(options); return io.hub(options); } };
    expect(await runCli(['system', 'list', '--token', '-'], watched)).toBe(1);
    expect(asked.at(-1)?.token).toBe('from-stdin');
    expect(io.warnings).toEqual(['this test has no hub']);
    expect(await runCli(['system', 'list', '--token', 'typed'], watched)).toBe(1);
    expect(asked.at(-1)?.token).toBe('typed');
    expect(io.warnings.at(-2)).toBe('--token on the command line can be seen by other programs on this machine. Set FNLOOM_TOKEN instead, or pass --token - and give it on stdin.');
    expect(await runCli(['system', 'list', '--token', '-'], { ...testIo(), hub: watched.hub })).toBe(1);
  });
});

describe('system new', () => {
  it('names the template’s strings, paths and identifiers after the system', () => {
    expect(cases(SystemName.parse('notes-db'))).toEqual({ camel: 'notesDb', pascal: 'NotesDb', constant: 'NOTES_DB' });
    const source = [
      "export const template = system('template', {});",
      'export const templateEnv = env({ ...systemFields("template") });',
      'export type TemplateConfig = ConfigOf<(typeof template)[\'defs\']>;',
      '# template system',
      'npx tsx systems/template/server/main.ts && zip template-1.0.0.zip',
      '"name": "@fnloom/system-template"',
      'The template system’s renderers; a templates folder stays.',
      '  TEMPLATE_TIMEOUT: z.number().default(TEMPLATE_DEFAULT), TEMPLATES: 1,',
      '<template><p>{{ template }}</p></template>',
    ].join('\n');
    expect(rename(source, SystemName.parse('notes-db')).split('\n')).toEqual([
      "export const notesDb = system('notes-db', {});",
      'export const notesDbEnv = env({ ...systemFields("notes-db") });',
      'export type NotesDbConfig = ConfigOf<(typeof notesDb)[\'defs\']>;',
      '# notes-db system',
      'npx tsx systems/notes-db/server/main.ts && zip notes-db-1.0.0.zip',
      '"name": "@fnloom/system-notes-db"',
      'The notesDb system’s renderers; a templates folder stays.',
      '  NOTES_DB_TIMEOUT: z.number().default(NOTES_DB_DEFAULT), TEMPLATES: 1,',
      '<template><p>{{ notesDb }}</p></template>',
    ]);
  });

  it('copies a template folder with the name filled in, skipping build output, and refuses a folder that exists', async () => {
    const io = testIo();
    const from = join(WORK, 'tpl');
    putFolder(io.memory, from, {
      'system.json': '{ "name": "template" }', 'shared/index.ts': "system('template', {})", 'node_modules/x/index.js': 'x', 'dist/server/main.js': 'x', 'logo.png': 'binary-template',
      'client/vue-shim.d.ts': "declare module '*.vue' { const component: unknown; export default component; }",
    });
    expect(await runCli(['system', 'new', 'notes', '--from', 'tpl', '--dir', '.'], io)).toBe(0);
    // its system.json says how many instances it runs, even when the template didn't
    expect(JSON.parse(io.memory.text(join(NOTES, 'system.json')))).toEqual({ name: 'notes', instances: 'one' });
    expect(io.memory.text(join(NOTES, 'shared', 'index.ts'))).toBe("system('notes', {})");
    expect(io.memory.text(join(NOTES, 'logo.png'))).toBe('binary-template');
    // the declaration that lets tsc -b read a .vue import comes along as it is
    expect(io.memory.text(join(NOTES, 'client', 'vue-shim.d.ts'))).toBe("declare module '*.vue' { const component: unknown; export default component; }");
    expect([...io.memory.files.keys()].some((p) => p.includes(`notes${sep}node_modules`) || p.includes(`notes${sep}dist`))).toBe(false);
    expect(await runCli(['system', 'new', 'notes', '--from', 'tpl', '--dir', '.'], io)).toBe(1);
    expect(await runCli(['system', 'new', 'template', '--from', 'tpl'], io)).toBe(1);
    expect(await runCli(['system', 'new', 'other', '--from', 'nowhere'], io)).toBe(1);
    expect(await runCli(['system', 'new', 'Bad Name'], io)).toBe(2);
  });

  it('writes instances into system.json: the one asked for, else the template’s', async () => {
    const io = testIo();
    putFolder(io.memory, join(WORK, 'tpl'), { 'system.json': '{ "name": "template", "instances": "many", "protocol": 1 }' });
    expect(await runCli(['system', 'new', 'notes', '--from', 'tpl', '--dir', '.'], io)).toBe(0);
    expect(JSON.parse(io.memory.text(join(NOTES, 'system.json')))).toEqual({ name: 'notes', instances: 'many', protocol: 1 });
    expect(await runCli(['system', 'new', 'solo', '--from', 'tpl', '--dir', '.', '--instances', 'one'], io)).toBe(0);
    expect(JSON.parse(io.memory.text(join(WORK, 'solo', 'system.json')))).toMatchObject({ name: 'solo', instances: 'one' });
    expect(await runCli(['system', 'new', 'odd', '--from', 'tpl', '--dir', '.', '--instances', 'some'], io)).toBe(2);
    expect(JSON.parse(withInstances('{ "name": "x" }', undefined))).toEqual({ name: 'x', instances: 'one' });
  });

  it('rebases the paths that lead out of the template, so a system made anywhere builds', async () => {
    const io = testIo();
    const from = join(WORK, 'systems', 'template');
    putFolder(io.memory, from, {
      'system.json': '{ "name": "template" }',
      'tsconfig.json': JSON.stringify({
        extends: '../../tsconfig.base.json', compilerOptions: { rootDir: '.', outDir: '../../.types/system-template', tsBuildInfoFile: '../../.types/system-template.tsbuildinfo' },
        include: ['shared'], references: [{ path: '../../packages/core' }],
      }),
      'package.json': JSON.stringify({ name: '@fnloom/system-template', dependencies: { '@ayepi/env': 'file:../../../ayepi/packages/env', zod: '^4' } }),
    });
    expect(await runCli(['system', 'new', 'notes', '--from', 'systems/template', '--dir', 'elsewhere/deeper'], io)).toBe(0);
    const made = join(WORK, 'elsewhere', 'deeper', 'notes');
    expect(JSON.parse(io.memory.text(join(made, 'tsconfig.json')))).toEqual({
      extends: '../../../tsconfig.base.json', compilerOptions: { rootDir: '.', outDir: '../../../.types/system-notes', tsBuildInfoFile: '../../../.types/system-notes.tsbuildinfo' },
      include: ['shared'], references: [{ path: '../../../packages/core' }],
    });
    expect(JSON.parse(io.memory.text(join(made, 'package.json')))).toEqual({ name: '@fnloom/system-notes', dependencies: { '@ayepi/env': 'file:../../../../ayepi/packages/env', zod: '^4' } });
    // made where the template sits, nothing moves
    expect(await runCli(['system', 'new', 'other', '--from', 'systems/template', '--dir', 'systems'], io)).toBe(0);
    expect(JSON.parse(io.memory.text(join(WORK, 'systems', 'other', 'tsconfig.json')))).toMatchObject({ extends: '../../tsconfig.base.json' });
  });

  it('asks for the @fnloom packages from npm at this SDK\'s release when made outside the template\'s repository', async () => {
    const io = testIo();
    putFolder(io.memory, join(WORK, 'repo', 'systems', 'template'), {
      'system.json': '{ "name": "template" }',
      'package.json': JSON.stringify({ name: '@fnloom/system-template', dependencies: { '@fnloom/sdk': '^0.11.0 || 0.0.0', '@fnloom/core': '*', zod: '^4' }, devDependencies: { '@fnloom/local': 'file:../local', vite: '^8' } }),
    });
    expect(await runCli(['system', 'new', 'notes', '--from', 'repo/systems/template', '--dir', 'sandbox'], io)).toBe(0);
    expect(JSON.parse(io.memory.text(join(WORK, 'sandbox', 'notes', 'package.json')))).toEqual({
      name: '@fnloom/system-notes',
      dependencies: { '@fnloom/sdk': SDK_RANGE, '@fnloom/core': SDK_RANGE, zod: '^4' },
      devDependencies: { '@fnloom/local': 'file:../../repo/systems/local', vite: '^8' },
    });
    expect(io.lines.join('\n')).toContain('run npm install in sandbox');
    // made inside it, the workspaces link them: the ranges stay
    expect(await runCli(['system', 'new', 'jots', '--from', 'repo/systems/template', '--dir', 'repo/systems'], io)).toBe(0);
    expect(JSON.parse(io.memory.text(join(WORK, 'repo', 'systems', 'jots', 'package.json')))).toMatchObject({ dependencies: { '@fnloom/sdk': '^0.11.0 || 0.0.0', '@fnloom/core': '*' } });
    expect(SDK_RANGE).toMatch(/^\^\d+\.\d+\.\d+/);
    expect(JSON.parse(fromNpm('{ "name": "x" }'))).toEqual({ name: 'x' });
    expect([within(WORK, WORK), within(WORK, join(WORK, 'a')), within(join(WORK, 'a'), WORK), within(WORK, resolve(sep, 'workshop'))]).toEqual([true, true, false, false]);
  });
});

describe('system build', () => {
  it('typechecks, checks the contract name, bundles the server without its externals, builds the client and writes dist/system.json', async () => {
    const io = testIo();
    notesFolder(io);
    expect(await runCli(['system', 'build', 'notes'], io)).toBe(0);
    expect(io.built.calls).toEqual([
      `typecheck ${NOTES}`,
      `contract ${join(NOTES, 'shared/index.ts')}`,
      `server ${join(NOTES, 'server/main.ts')} -> ${join(NOTES, 'dist', 'server', 'main.js')} external=better-sqlite3`,
      `client ${join(NOTES, 'client/index.ts')} -> ${join(NOTES, 'dist', 'client')}`,
    ]);
    expect(await readSystemJson(io.files, join(NOTES, 'dist'))).toEqual(builtManifest(MANIFEST));
    expect(builtManifest(MANIFEST)).toMatchObject({ server: { entry: 'server/main.js' }, client: { entry: 'client/index.js' } });
  });

  it('stops on type errors and on a contract named otherwise', async () => {
    const io = testIo();
    notesFolder(io);
    io.built.problems = ['server/main.ts(1,1): error TS1005'];
    expect(await runCli(['system', 'build', 'notes'], io)).toBe(1);
    expect(io.warnings).toContain('  server/main.ts(1,1): error TS1005');
    expect(await runCli(['system', 'build', 'notes', '--skip-typecheck'], io)).toBe(0);
    io.built.names = ['jots'];
    expect(await runCli(['system', 'build', 'notes', '--skip-typecheck'], io)).toBe(1);
    expect(io.warnings.at(-1)).toBe('shared/index.ts exports "jots", but system.json names "notes"');
    io.built.names = [];
    expect(await runCli(['system', 'build', 'notes', '--skip-typecheck'], io)).toBe(1);
    expect(io.warnings.at(-1)).toBe('shared/index.ts exports no system contract');
  });

  it('says how many lines of the bundle the scan is concerned about', async () => {
    const io = testIo();
    notesFolder(io);
    io.built.bundleBody = "const run = eval('1');\n";
    expect(await runCli(['system', 'build', 'notes'], io)).toBe(0);
    expect(io.lines.at(-1)).toMatch(/^built notes .* 1 lines of concern in the scan\)$/);
  });

  it('refuses a system.json that is not JSON or not a manifest', async () => {
    const io = testIo();
    putFolder(io.memory, NOTES, { 'system.json': '{ nope' });
    expect(await runCli(['system', 'build', 'notes'], io)).toBe(1);
    expect(io.warnings.at(-1)).toContain('is not JSON');
    putFolder(io.memory, NOTES, { 'system.json': '{"name":"notes"}' });
    expect(await runCli(['system', 'build', 'notes'], io)).toBe(1);
    expect(io.warnings.at(-1)).toContain('version');
  });
});

describe('test', () => {
  const report = {
    system: SystemName.parse('notes'), version: '1.0.0', ranAt: 1, duration: 2_300, passed: 3, failed: 1, skipped: 1,
    cases: [
      { file: 'server/notes.test.ts', name: 'notes > saves', status: 'failed' as const, duration: 5, error: 'expected 1 to be 2\n    at server/notes.test.ts:9:3' },
      { file: 'server/notes.test.ts', name: 'notes > titles', status: 'skipped' as const, duration: 0, real: true },
    ],
  };

  it("runs a folder's tests and prints the counts and each failure, failing when one failed", async () => {
    const io = testIo();
    io.tests.report = report;
    expect(await runCli(['test', 'notes', '--previews'], io)).toBe(1);
    expect(io.tests.runs).toEqual([{ dir: NOTES, options: { previews: true } }]);
    expect(io.lines[0]).toBe('notes 1.0.0 (notes): 3 passed, 1 failed, 1 skipped, 1 on a real model in 2.3 s');
    expect(io.lines.slice(1)).toEqual(['  failed: server/notes.test.ts > notes > saves', '    expected 1 to be 2', '    at server/notes.test.ts:9:3']);
  });

  it('prints the report as JSON, and says when a folder has no tests', async () => {
    const io = testIo();
    io.tests.report = { ...report, failed: 0, cases: [] };
    expect(await runCli(['test', '--json', '--filter', 'saves'], io)).toBe(0);
    expect(JSON.parse(io.lines[0] ?? '')).toMatchObject({ system: 'notes', failed: 0 });
    expect(io.tests.runs[0]?.options).toEqual({ previews: false, filters: ['saves'] });
    io.tests.report = undefined;
    expect(await runCli(['test', 'notes'], io)).toBe(0);
    expect(io.lines.at(-1)).toBe('notes has no tests.');
    expect(await runCli(['test', '--json'], io)).toBe(0);
    expect(io.lines.at(-1)).toBe('null');
  });

  it('counts the tests left out and points at the preview gallery', () => {
    const lines = reportLines({ ...report, more: 4, previews: [], cases: [{ file: 'a.test.ts', name: 'a', status: 'failed', duration: 1 }] }, '.', 'previews');
    expect(lines.slice(1)).toEqual(['  failed: a.test.ts > a', '  and 4 more tests', `previews: 0 shots in ${join('previews', 'gallery.html')}`]);
  });
});

describe('system pack', () => {
  it('builds a stale folder, then zips dist/ (its contract.json too) with every file hashed', async () => {
    const io = testIo();
    notesFolder(io);
    expect(await isStale(io.files, NOTES)).toBe(true);
    expect(await runCli(['system', 'pack', 'notes'], io)).toBe(0);
    const out = join(NOTES, 'notes-1.2.0.zip');
    const checked = readPackage(unzip(await io.files.read(out), 1e6));
    expect(checked.manifest).toMatchObject({ name: 'notes', version: '1.2.0', server: { entry: 'server/main.js' } });
    expect(checked.files.map((f) => f.path)).toEqual(['client/index.js', 'contract.json', 'server/main.js']);
    expect(io.lines.at(-1)).toContain('packed notes 1.2.0: 3 files');

    // a fresh dist/ packs again without building, to the same bytes
    io.built.calls.length = 0;
    expect(await isStale(io.files, NOTES)).toBe(false);
    expect(await runCli(['system', 'pack', 'notes', '--out', 'out.zip'], io)).toBe(0);
    expect(io.built.calls).toEqual([]);
    expect(await io.files.read(join(WORK, 'out.zip'))).toEqual(await io.files.read(out));

    // a source change makes it stale
    io.memory.now += 10;
    io.memory.put(join(NOTES, 'server', 'main.ts'), '// changed');
    expect(await isStale(io.files, NOTES)).toBe(true);
  });

  it('packs nothing when the build fails', async () => {
    const io = testIo();
    notesFolder(io);
    io.built.problems = ['bad'];
    expect(await runCli(['system', 'pack', 'notes'], io)).toBe(1);
    expect(await io.files.stat(join(NOTES, 'notes-1.2.0.zip'))).toBeUndefined();
  });
});

describe('system install', () => {
  it('uploads a zip (and a data export) and installs it as a package, then waits for it to connect', async () => {
    const hub = new FakeHub({
      installPackage: (body) => ({ system: SystemName.parse('notes'), instance: InstanceName.parse(body.instance ?? MAIN_INSTANCE) }),
      instances: () => systemView().instances,
    });
    const io = testIo({ hub });
    io.memory.put(join(WORK, 'notes-1.2.0.zip'), text('zip'));
    io.memory.put(join(WORK, 'export.zip'), text('export'));
    io.memory.put(join(WORK, 'config.json'), '{"folder":"/notes"}');
    expect(await runCli(['system', 'install', 'notes-1.2.0.zip', '--instance', 'laptop', '--data', 'export.zip', '--config', 'config.json'], io)).toBe(0);
    expect(hub.uploads.map((u) => [u.name, u.mime])).toEqual([['notes-1.2.0.zip', 'application/zip'], ['export.zip', 'application/zip']]);
    expect(io.lines).toEqual(['installed notes@laptop', 'notes@laptop is connected']);
    expect(hub.called).toEqual(['installPackage', 'instances']);
    expect(hub.closed).toBe(1);
  });

  it('installs a zip alone (no instance, data or config) without starting it when asked', async () => {
    const fields: string[][] = [];
    const hub = new FakeHub({
      installPackage: (body) => { fields.push(Object.keys(body).sort()); return { system: SystemName.parse('notes'), instance: MAIN_INSTANCE }; },
    });
    const io = testIo({ hub });
    io.memory.put(join(WORK, 'notes-1.2.0.zip'), text('zip'));
    expect(await runCli(['system', 'install', 'notes-1.2.0.zip', '--no-start'], io)).toBe(0);
    expect(fields).toEqual([['autoStart', 'zip']]);
    expect(io.lines).toEqual([`installed notes@${MAIN_INSTANCE}`]);
    expect(hub.called).toEqual(['installPackage']);
  });

  it('installs a folder in place and an npm package by spec, and says when one needs config or has not connected', async () => {
    const sources: unknown[] = [];
    let status: 'needs-config' | 'disconnected' = 'needs-config';
    const hub = new FakeHub({
      installSystem: (body) => { sources.push(body.source); return { name: SystemName.parse('notes') }; },
      system: () => ({ ...systemView(), status }),
    });
    const io = testIo({ hub });
    notesFolder(io);
    expect(await runCli(['system', 'install', 'notes'], io)).toBe(0);
    expect(io.lines.at(-1)).toContain('needs config');
    status = 'disconnected';
    expect(await runCli(['system', 'install', '@x/notes@1.2.0', '--wait', '0'], io)).toBe(1);
    expect(io.warnings.at(-1)).toContain('has not connected yet (disconnected)');
    expect(await runCli(['system', 'install', 'notes', '--no-start'], io)).toBe(0);
    expect(sources).toEqual([{ path: NOTES }, { package: '@x/notes', version: '1.2.0' }, { path: NOTES }]);
    expect(await runCli(['system', 'install', 'notes', '--instance', 'laptop'], io)).toBe(1);
    expect(io.warnings.at(-1)).toBe('--instance and --data go with a package zip');
  });

  it('says where a store lives with --store: with the system, on the hub, or external from an environment variable', async () => {
    const bodies: unknown[] = [];
    const hub = new FakeHub({
      installSystem: (body) => { bodies.push(body.store); return { name: SystemName.parse('notes') }; },
      installPackage: (body) => { bodies.push(body.store); return { system: SystemName.parse('notes'), instance: MAIN_INSTANCE }; },
    });
    const url = 'postgres://notes:pw@db:5432/app';
    const io = testIo({ hub, env: { NOTES_DB: url } });
    notesFolder(io);
    io.memory.put(join(WORK, 'notes-1.2.0.zip'), text('zip'));
    expect(await runCli(['system', 'install', 'notes', '--no-start'], io)).toBe(0);
    expect(await runCli(['system', 'install', 'notes', '--no-start', '--store', 'hub'], io)).toBe(0);
    expect(await runCli(['system', 'install', 'notes-1.2.0.zip', '--no-start', '--store', 'system'], io)).toBe(0);
    expect(await runCli(['system', 'install', 'notes', '--no-start', '--store', 'external', '--store-engine', 'postgres', '--store-url-env', 'NOTES_DB', '--store-schema', 'notes'], io)).toBe(0);
    expect(bodies).toEqual([undefined, { placement: 'hub' }, { placement: 'system' }, { placement: 'external', engine: 'postgres', connection: url, schema: 'notes' }]);
    // the connection from the environment is never printed
    expect([...io.lines, ...io.warnings].join('\n')).not.toContain('pw@');
    expect(io.warnings).toEqual([]);
  });

  it('warns that a --store-url lands in shell history, and refuses --store flags that do not fit', async () => {
    const bodies: unknown[] = [];
    const hub = new FakeHub({ installSystem: (body) => { bodies.push(body.store); return { name: SystemName.parse('notes') }; } });
    const io = testIo({ hub });
    notesFolder(io);
    const url = 'sqlserver://sa:pw@db:1433/app?encrypt=true';
    expect(await runCli(['system', 'install', 'notes', '--no-start', '--store', 'external', '--store-engine', 'sqlserver', '--store-url', url, '--store-schema', 'notes'], io)).toBe(0);
    expect(io.warnings).toEqual([STORE_URL_HISTORY]);
    expect(bodies).toEqual([{ placement: 'external', engine: 'sqlserver', connection: url, schema: 'notes' }]);
    const refused = async (args: string[], why: string): Promise<void> => {
      expect(await runCli(['system', 'install', 'notes', '--no-start', ...args], io)).toBe(1);
      expect(io.warnings.at(-1)).toContain(why);
    };
    await refused(['--store', 'external', '--store-url-env', 'NOTES_DB', '--store-schema', 'notes'], 'needs --store-engine');
    await refused(['--store', 'external', '--store-engine', 'postgres', '--store-url-env', 'NOTES_DB', '--store-schema', 'notes'], 'NOTES_DB: that environment variable is not set');
    await refused(['--store', 'external', '--store-engine', 'postgres', '--store-url', url, '--store-url-env', 'X', '--store-schema', 'notes'], 'not both');
    await refused(['--store', 'external', '--store-engine', 'postgres', '--store-url', url], 'needs --store-schema');
    await refused(['--store', 'external', '--store-engine', 'postgres', '--store-url', url, '--store-schema', 'my-schema'], '--store-schema: A schema name');
    await refused(['--store', 'external', '--store-engine', 'postgres', '--store-schema', 'notes'], 'needs its connection');
    await refused(['--store', 'hub', '--store-schema', 'notes'], '--store hub takes no');
    await refused(['--store-engine', 'postgres'], 'go with --store external');
    // a value outside the choices is a usage error
    expect(await runCli(['system', 'install', 'notes', '--store', 'cloud'], io)).toBe(2);
    expect(await runCli(['system', 'install', 'notes', '--store', 'external', '--store-engine', 'mysql'], io)).toBe(2);
    expect(bodies).toHaveLength(1);
  });

  it('says --store was ignored once the system connects with a contract that keeps no store', async () => {
    let store: { description: string; vectors: boolean; engines: Array<'sqlite'> } | undefined;
    const hub = new FakeHub({
      installSystem: () => ({ name: SystemName.parse('notes') }),
      system: () => ({ ...systemView(), ...(store === undefined ? {} : { store }) }),
    });
    const io = testIo({ hub });
    notesFolder(io);
    expect(await runCli(['system', 'install', 'notes', '--store', 'hub'], io)).toBe(0);
    expect(io.warnings).toEqual([storeIgnored('notes')]);
    expect(storeIgnored('notes')).toBe('notes keeps no store of its own; --store was ignored');
    // one that keeps a store, or no --store at all: nothing to say
    store = { description: 'Notes.', vectors: false, engines: ['sqlite'] };
    expect(await runCli(['system', 'install', 'notes', '--store', 'hub'], io)).toBe(0);
    store = undefined;
    expect(await runCli(['system', 'install', 'notes'], io)).toBe(0);
    expect(io.warnings).toHaveLength(1);
  });

  it('reads the --store flags into a placement', () => {
    expect(storePlacement({}, {})).toEqual({ ok: true, warnings: [] });
    expect(storePlacement({ store: 'system' }, {})).toEqual({ ok: true, store: { placement: 'system' }, warnings: [] });
    expect(storePlacement({ store: 'external', 'store-engine': 'postgres', 'store-url-env': 'DB', 'store-schema': 's' }, { DB: 'postgres://x' }))
      .toEqual({ ok: true, store: { placement: 'external', engine: 'postgres', connection: 'postgres://x', schema: 's' }, warnings: [] });
  });

  it('reads npm specs', () => {
    expect(npmSpec('notes')).toEqual({ package: 'notes', version: 'latest' });
    expect(npmSpec('notes@2.0.0')).toEqual({ package: 'notes', version: '2.0.0' });
    expect(npmSpec('@x/notes')).toEqual({ package: '@x/notes', version: 'latest' });
    expect(npmSpec('@x/notes@')).toEqual({ package: '@x/notes', version: 'latest' });
  });
});

describe('system store', () => {
  const at = Date.UTC(2026, 10, 28, 19, 5);
  const view = (placement: StoreView['placement'], measure?: StoreView['measure'], file?: StoreView['file']): StoreView => ({
    system: 'schedule', instance: 'main', decl: { description: 'Timers.', vectors: false, engines: ['sqlite'] }, placement, holding: false, backups: [],
    status: { state: 'ready', engine: 'sqlite', migrations: { applied: [], pending: [] }, at },
    ...(measure === undefined ? {} : { measure }), ...(file === undefined ? {} : { file }),
  });
  const measure = { bytes: 118_784, tables: [{ name: 'timers', rows: 1 }, { name: 'work_runs', rows: 12 }], at };

  it('shows the size and tables wherever the store is, as the Storage panel does', () => {
    const tables = ['  tables (counted 2026-11-28T19:05:00.000Z):', '    timers     1 row', '    work_runs  12 rows'];
    expect(storeLines(view({ placement: 'system' }, measure))).toEqual(expect.arrayContaining(['  where: with the system', '  size: 116.0 KB', ...tables]));
    expect(storeLines(view({ placement: 'hub' }, measure, { bytes: 120_000, snapshots: [] }))).toEqual(expect.arrayContaining(['  where: on the hub', '  size: 117.2 KB', ...tables]));
    const external = storeLines(view({ placement: 'external', engine: 'postgres', schema: 'timers' }, { tables: measure.tables, at, more: true }));
    expect(external).toEqual(expect.arrayContaining(['  size: not measured for an external database', ...tables, '    and more, not counted']));
    expect(storeLines(view({ placement: 'system' }))).toContain('  size: not measured yet');
    expect(storeLines(view({ placement: 'system' }, { bytes: 4_096, tables: [], at }))).toEqual(expect.arrayContaining(['  size: 4.0 KB', '  tables: none']));
  });

  /** A move from the system to the hub in the given phase. */
  const move = (phase: StoreMove['phase'], more: Partial<StoreMove> = {}): StoreMove => ({
    move: 'move_abcdefgh', system: 'schedule', instance: 'main', from: { placement: 'system' }, to: { placement: 'hub' }, phase, runs: 'ask', running: [],
    progress: { tables: { done: 0, total: 0 }, rows: 0, bytes: { done: 0, total: 0 } }, startedAt: at, by: 'act_admin', backups: [], ...more,
  });
  const backup = { id: 'old-copy.db', system: 'schedule', instance: 'main', where: { placement: 'system' as const }, bytes: 2_048, at, reason: 'move' as const, orphaned: false };

  it('shows the store of an instance: its state, migrations, move and backups', async () => {
    const asked: unknown[] = [];
    const hub = new FakeHub({
      systemStore: (body) => {
        asked.push(body);
        return { ...view({ placement: 'hub' }), holding: true, status: { state: 'failed', error: 'disk full', engine: 'sqlite', migrations: { applied: [{ id: '1', checksum: 'c1', at }], pending: ['2', '3'] }, at }, move: move('copying'), backups: [backup, { ...backup, id: 'gone.db', bytes: undefined, orphaned: true }] };
      },
    });
    const io = testIo({ hub });
    expect(await runCli(['system', 'store', 'schedule', '--instance', 'laptop'], io)).toBe(0);
    expect(asked).toEqual([{ system: 'schedule', instance: 'laptop' }]);
    expect(io.lines).toEqual(expect.arrayContaining([
      '  state: failed (disk full), calls are held', '  migrations: 1 applied, pending 2, 3', '  move with the system → on the hub: copying', 'backups:',
      `  old-copy.db  with the system, 2.0 KB, left by a move, ${new Date(at).toISOString()}`, `  gone.db  with the system, kept when its instance was removed, ${new Date(at).toISOString()}`,
    ]));
    expect(hub.closed).toBe(1);
    // a store never opened yet, without backups
    const plain = new FakeHub({ systemStore: () => { const { status: _status, ...rest } = view({ placement: 'system' }); return rest; } });
    const io2 = testIo({ hub: plain });
    expect(await runCli(['system', 'store', 'schedule'], io2)).toBe(0);
    expect(io2.lines).toEqual(expect.arrayContaining(['  state: not opened yet', '  backups: none']));
  });

  it('moves a store and follows the move to its end, asking once about runs still going', async () => {
    const states = [
      move('draining', { running: ['run_1', 'run_2'] }), move('waiting', { running: ['run_1'] }), move('waiting', { running: ['run_1'] }),
      move('copying', { progress: { step: 'copying', tables: { done: 1, total: 2 }, table: 'timers', rows: 30, bytes: { done: 1_048_576, total: 3 * 1_048_576 } } }),
      move('done', { backups: [backup] }),
    ];
    const asked: unknown[] = [];
    const hub = new FakeHub({
      systemStoreMove: (body) => { asked.push(body); return move('draining', { running: ['run_1', 'run_2'] }); },
      systemStoreMoveState: () => ({ move: states.shift() }),
    });
    const io = testIo({ hub });
    expect(await runCli(['system', 'store', 'move', 'schedule', '--to', 'hub'], io)).toBe(0);
    expect(asked).toEqual([{ system: 'schedule', to: { placement: 'hub' }, runs: 'ask' }]);
    // each line once, as it changes
    expect(io.lines).toEqual([
      'move with the system → on the hub: draining, 2 runs still going',
      'move with the system → on the hub: waiting, 1 runs still going',
      'move with the system → on the hub: copying, copying, tables 1/2, 30 rows, 1.0 MB of 3.0 MB',
      'move with the system → on the hub: done',
      `old copy kept:  old-copy.db  with the system, 2.0 KB, left by a move, ${new Date(at).toISOString()}`,
    ]);
    expect(io.warnings).toEqual(['runs are still going after a minute: answer with `system store answer schedule cancel` (cancel them) or `... wait` (keep waiting)']);
  });

  it('moves a store to an external database with its URL from stdin or the environment, and says when it fails', async () => {
    const asked: unknown[] = [];
    const hub = new FakeHub({
      systemStoreMove: (body) => { asked.push(body); return move('copying'); },
      systemStoreMoveState: () => ({ move: move('failed', { error: 'the database refused the login' }) }),
    });
    const io = testIo({ hub, stdin: ['', 'postgres://db/notes'] });
    expect(await runCli(['system', 'store', 'move', 'schedule', '--to', 'external', '--engine', 'postgres', '--url', '-', '--schema', 'timers', '--instance', 'laptop', '--cancel-runs'], io)).toBe(1);
    expect(io.lines.at(-1)).toBe('move with the system → on the hub: failed, the database refused the login');
    const plain = testIo({ hub });
    const env = { ...plain, settings: { ...plain.settings, FNLOOM_STORE_URL: 'postgres://env/notes' } };
    expect(await runCli(['system', 'store', 'move', 'schedule', '--to', 'external', '--engine', 'sqlserver', '--schema', 'timers', '--keep-waiting'], env)).toBe(1);
    expect(asked).toEqual([
      { system: 'schedule', instance: 'laptop', to: { placement: 'external', engine: 'postgres', connection: 'postgres://db/notes', schema: 'timers' }, runs: 'cancel' },
      { system: 'schedule', to: { placement: 'external', engine: 'sqlserver', connection: 'postgres://env/notes', schema: 'timers' }, runs: 'wait' },
    ]);
  });

  it('refuses a move that is missing what it needs, and answers a waiting move', async () => {
    const answered: unknown[] = [];
    const hub = new FakeHub({ systemStoreMoveAnswer: (body) => { answered.push(body); return move('copying'); } });
    const io = testIo({ hub });
    expect(await runCli(['system', 'store', 'move', 'schedule', '--to', 'external', '--engine', 'postgres'], io)).toBe(2);
    expect(io.warnings.at(-1)).toBe('--to external needs --engine, --url (or FNLOOM_STORE_URL) and --schema');
    expect(await runCli(['system', 'store', 'move', 'schedule', '--to', 'hub', '--cancel-runs', '--keep-waiting'], io)).toBe(2);
    expect(io.warnings.at(-1)).toBe('give --cancel-runs or --keep-waiting, not both');
    expect(await runCli(['system', 'store', 'answer', 'schedule', 'cancel', '--instance', 'laptop'], io)).toBe(0);
    expect(answered).toEqual([{ system: 'schedule', instance: 'laptop', answer: 'cancel' }]);
    expect(io.lines.at(-1)).toBe('move with the system → on the hub: copying');
    expect(await runCli(['system', 'store', 'answer', 'schedule', 'wait'], io)).toBe(0);
    expect(answered.at(-1)).toEqual({ system: 'schedule', answer: 'wait' });
  });
});

describe('system export-data', () => {
  it('asks the hub for an export and downloads it, with secrets only when confirmed', async () => {
    const exported = zip(sealExport({ info: exportInfo(false), data: [{ path: 'a.md', bytes: text('# a') }] }));
    const asked: unknown[] = [];
    const hub = new FakeHub({
      exportSystemData: (body) => { asked.push(body); return { hash: 'a'.repeat(64), size: exported.length, mime: 'application/zip', url: '/files/export' }; },
    });
    hub.downloads.set('/files/export', exported);
    const io = testIo({ hub });
    expect(await runCli(['system', 'export-data', 'notes', '--instance', 'laptop'], io)).toBe(0);
    expect(await io.files.read(join(WORK, 'notes-laptop-data.zip'))).toEqual(exported);
    expect(await runCli(['system', 'export-data', 'notes', '--with-secrets'], io)).toBe(1);
    expect(io.warnings.at(-1)).toContain('--yes');
    expect(await runCli(['system', 'export-data', 'notes', '--with-secrets', '--yes', '--out', 'x.zip'], io)).toBe(0);
    expect(asked).toEqual([{ system: 'notes', instance: 'laptop', withSecrets: false }, { system: 'notes', instance: 'main', withSecrets: true }]);
  });
});

describe('managing installed systems', () => {
  it('lists systems with their instances, starts, stops, upgrades and uninstalls', async () => {
    const removed: string[] = [];
    const started: unknown[] = [];
    const hub = new FakeHub({
      systems: () => [systemView()],
      startSystem: (body) => { started.push(body); return { ok: true }; },
      stopSystem: (body) => { started.push(body); return { ok: true }; },
      upgradeSystem: () => ({ from: '1.0.0', to: '1.1.0' }),
      instances: () => systemView().instances,
      removeInstance: (body) => { removed.push(body.instance); return { ok: true }; },
    });
    const io = testIo({ hub });
    expect(await runCli(['system', 'list'], io)).toBe(0);
    expect(io.lines[0]).toContain('2 instances, 1 connected');
    expect(io.lines[1]).toContain('laptop');
    expect(await runCli(['system', 'start', 'notes'], io)).toBe(0);
    expect(await runCli(['system', 'stop', 'notes', '--instance', 'laptop'], io)).toBe(0);
    expect(io.lines.at(-1)).toBe('stopped notes@laptop');
    expect(started).toEqual([{ system: 'notes' }, { system: 'notes', instance: 'laptop' }]);
    expect(await runCli(['system', 'upgrade', 'notes', '--version', '1.1.0'], io)).toBe(0);
    expect(io.lines.at(-1)).toBe('upgraded notes from 1.0.0 to 1.1.0');
    expect(await runCli(['system', 'uninstall', 'notes', '--instance', 'desk'], io)).toBe(0);
    expect(await runCli(['system', 'uninstall', 'notes'], io)).toBe(0);
    expect(removed).toEqual(['desk', 'laptop', 'desk']);
    expect(await runCli(['system', 'uninstall', 'notes', '--instance', 'attic'], io)).toBe(1);
    const empty = testIo({ hub: new FakeHub({ systems: () => [] }) });
    expect(await runCli(['system', 'list'], empty)).toBe(0);
    expect(empty.lines).toEqual(['no systems yet']);
  });

  it('reports what the hub refused', async () => {
    const io = testIo({ hub: new FakeHub({ startSystem: () => { throw new Error('notes is not installed'); } }) });
    expect(await runCli(['system', 'start', 'notes'], io)).toBe(1);
    expect(io.warnings.at(-1)).toContain('notes is not installed');
  });

  it('draws instance lines', () => {
    const [laptop] = systemView().instances;
    if (laptop === undefined) { throw new Error('no instance'); }
    expect(instanceLine(laptop)).toMatch(/laptop\s+connected\s+1\.2\.0 \(installed, running\)/);
    expect(systemLines({ ...systemView(), instances: [] })).toHaveLength(1);
  });
});

describe('the build seams', () => {
  it('leaves Node, the externals and the build tools out of a server bundle', () => {
    expect(isExternal('node:fs', [])).toBe(true);
    expect(isExternal('fs', [])).toBe(true);
    expect(isExternal('better-sqlite3', ['better-sqlite3'])).toBe(true);
    expect(isExternal('better-sqlite3/lib/x', ['better-sqlite3'])).toBe(true);
    expect(isExternal('vite', [])).toBe(true);
    expect(isExternal('@fnloom/sdk/build', [])).toBe(true);
    expect(isExternal('@fnloom/sdk/server', [])).toBe(false);
    expect(isExternal('zod', ['better-sqlite3'])).toBe(false);
  });

  it('finds the hub from options, then settings', () => {
    const io = testIo();
    expect(hubTarget(io.settings, {})).toEqual({ url: 'http://127.0.0.1:4300', token: undefined, admin: undefined, addressGiven: true });
    expect(hubTarget({ ...io.settings, FNLOOM_ADMIN_EMAIL: 'a@b.c', FNLOOM_ADMIN_PASSWORD: 'p' }, { hub: 'http://h:1/', token: 't' }))
      .toEqual({ url: 'http://h:1', token: 't', admin: { email: 'a@b.c', password: 'p' }, addressGiven: true });
  });
});

/** A system view as the hub's `systems` answers, with two instances. */
function systemView() {
  const instance = (name: string, status: 'connected' | 'disconnected', installed: boolean) => ({
    system: SystemName.parse('notes'), instance: InstanceName.parse(name), description: '', status, keyFingerprint: 'fp', version: '1.2.0', manifestHash: 'h',
    ...(installed ? {
      installed: {
        name: SystemName.parse('notes'), instance: InstanceName.parse(name), source: { zip: 'a'.repeat(64), file: 'notes-1.2.0.zip' }, dir: '/s/notes',
        command: { run: 'node', args: [], env: {} }, version: '1.2.0', autoStart: true, restart: { policy: 'on-failure' as const, backoff: 1, maxPerHour: 1 },
        status: 'running' as const, installedBy: 'act_admin', installedAt: 1,
      },
    } : {}),
  });
  return {
    name: SystemName.parse('notes'), description: 'Notes.', status: 'connected' as const, enabled: { functions: true, renderers: true }, version: '1.2.0', manifestHash: 'h',
    actor: 'act_notes', keyFingerprint: 'fp', counts: { fns: 2, context: 0, types: 0, parts: 0, instances: 2, pending: 0, refusals: 0 }, instanceMode: 'many' as const, needsConfig: false, instances: [instance('laptop', 'connected', true), instance('desk', 'disconnected', false)],
  };
}

/** An export's info. */
function exportInfo(withSecrets: boolean): SystemDataExport {
  return { format: PACKAGE_FORMAT, system: SystemName.parse('notes'), instance: InstanceName.parse('laptop'), version: '1.2.0', exportedAt: 1, exportedBy: ActorId.parse('act_admin'), withSecrets };
}
