/**
 * The typechecks on TypeScript 7 (the Go compiler): the same project graph as `npm run typecheck:stock` (the root
 * tsconfig's references, vue-tsc on TypeScript 5.9), much faster and incremental. `npm run check` and releases run
 * the stock one too: these report everything it does (and, for `mapper`, a little more in templates).
 *
 * - `mapper` (`npm run typecheck`, the default): every project, `.vue` files included, by `tsc 7 -b --runExternalCode`
 *   with Vue's content mapper (Vue Language Tools 4, an alpha).
 * - `server` (`npm run typecheck:server`): `tsc 7 -b` over the projects without Vue only — core, sdk, hub, build,
 *   updater, cli, calendar-kit, every system's `shared` and `server` (and schedule's `typetests`) and `scripts`. A
 *   `.vue` import there reads as the SDK's shim (`packages/sdk/src/client-ui/vue-shim.d.ts`).
 * - `vue` (`npm run typecheck:bridge`, the fallback if the content mapper misbehaves): every project, Vue's included,
 *   by the repository's vue-tsc 3 on typescript-native-bridge (the classic TypeScript API with tsgo's checker
 *   in-process). Not incremental yet, so slower.
 *
 * Each mode builds into a folder of its own (`.types-<mode>/`), so its `.tsbuildinfo` stays warm beside the others':
 * a compiler that finds another version's build info rebuilds the project from nothing. The configs it builds are
 * written there too, each extending the project's own `tsconfig.json` with only its output folder changed (and, for
 * `server`, the SDK's `.vue` shim added). TypeScript 7 and the bridge are installed on their own in `tools/native-ts` (the
 * repository's TypeScript stays 5.9 for vue-tsc, typescript-eslint and the editor); the first run installs them.
 * Extra arguments go to the compiler (`npm run typecheck -- --verbose`).
 */
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const TOOLS = join(ROOT, 'tools', 'native-ts');

const Mode = z.enum(['server', 'vue', 'mapper']);
type Mode = z.infer<typeof Mode>;
const mode = Mode.parse(process.argv[2]);
const extra = process.argv.slice(3);

/** The parts of a tsconfig this reads (references and include; comments are not allowed in ours). */
const TsConfig = z.object({
  include: z.array(z.string()).optional(),
  references: z.array(z.object({ path: z.string() })).optional(),
});

/** A project of the graph: its folder relative to the root, its config, and the folders of its references. */
interface Project { dir: string; config: z.infer<typeof TsConfig>; references: string[] }

/** Every project the root tsconfig reaches, by folder (`packages/core`), references first. */
function graph(): Project[] {
  const seen = new Map<string, Project>();
  const order: Project[] = [];
  const visit = (dir: string): void => {
    if (seen.has(dir)) { return; }
    const file = join(ROOT, dir, 'tsconfig.json');
    const config = TsConfig.parse(JSON.parse(readFileSync(file, 'utf8')));
    const references = (config.references ?? []).map((ref) => toPosix(relative(ROOT, resolve(ROOT, dir, ref.path))));
    const project = { dir, config, references };
    seen.set(dir, project);
    for (const ref of references) { visit(ref); }
    order.push(project);
  };
  const root = TsConfig.parse(JSON.parse(readFileSync(join(ROOT, 'tsconfig.json'), 'utf8')));
  for (const ref of root.references ?? []) { visit(toPosix(ref.path)); }
  return order;
}

function toPosix(path: string): string {
  return path.replaceAll('\\', '/');
}

/** The SDK's `declare module '*.vue'`: without Vue, a `.vue` import in a project's TypeScript reads as a component of any props. */
const VUE_SHIM = join(ROOT, 'packages', 'sdk', 'src', 'client-ui', 'vue-shim.d.ts');

/** The web app, whose code is mostly `.vue`: `server` leaves out it and every project that builds on it. */
const WEB = 'packages/web';

/** The projects a mode checks: every one, or for `server` those that don't reach the web app. */
function selected(all: Project[]): Project[] {
  if (mode !== 'server') { return all; }
  const byDir = new Map(all.map((project) => [project.dir, project]));
  const reachesWeb = (dir: string): boolean => dir === WEB || (byDir.get(dir)?.references ?? []).some(reachesWeb);
  return all.filter((project) => !reachesWeb(project.dir) && project.dir !== `${WEB}/sw`);
}

const OUT = join(ROOT, `.types-${mode}`);
const projects = selected(graph());

/**
 * A new worktree starts from the main checkout's build of the same mode, when it has one: its paths are relative, so
 * the compiler only rechecks what differs between the two (a fresh checkout's newer file times cost a pass that
 * updates them, not a rebuild).
 */
function seedFromMainCheckout(): void {
  if (existsSync(OUT)) { return; }
  const common = spawnSync('git', ['rev-parse', '--git-common-dir'], { cwd: ROOT, encoding: 'utf8' });
  if (common.status !== 0) { return; }
  const main = dirname(resolve(ROOT, common.stdout.trim()));
  const from = join(main, `.types-${mode}`);
  if (resolve(main) === resolve(ROOT) || !existsSync(from)) { return; }
  cpSync(from, OUT, { recursive: true, preserveTimestamps: true });
  console.info('typecheck.native.seeded', { from });
}
seedFromMainCheckout();

/** Writes a file only when its text changed, so an unchanged config keeps its time and the build stays up to date. */
function writeIfChanged(file: string, text: string): void {
  if (existsSync(file) && readFileSync(file, 'utf8') === text) { return; }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

const configPath = (dir: string): string => join(OUT, 'configs', dir, 'tsconfig.json');
for (const project of projects) {
  const file = configPath(project.dir);
  const from = dirname(file);
  const rel = (path: string): string => toPosix(relative(from, path));
  const name = project.dir.replaceAll('/', '-');
  const config = {
    extends: rel(join(ROOT, project.dir, 'tsconfig.json')),
    compilerOptions: { outDir: rel(join(OUT, 'out', name)), tsBuildInfoFile: rel(join(OUT, 'out', `${name}.tsbuildinfo`)) },
    ...(mode === 'server' ? { files: [rel(VUE_SHIM)] } : {}),
    references: project.references.map((ref) => ({ path: rel(dirname(configPath(ref))) })),
    ...(mode === 'mapper' ? { contentMappers: [{ package: rel(join(TOOLS, 'node_modules', '@vue', 'content-mapper')), extensions: ['.vue'] }] } : {}),
  };
  writeIfChanged(file, `${JSON.stringify(config, null, 2)}\n`);
}
writeIfChanged(join(OUT, 'configs', 'tsconfig.json'), `${JSON.stringify({
  files: [],
  references: projects.filter((project) => !projects.some((other) => other.references.includes(project.dir)))
    .map((project) => ({ path: project.dir })),
}, null, 2)}\n`);

// TypeScript 7, its Vue content mapper and the bridge, installed beside the repository's TypeScript 5.9
if (!existsSync(join(TOOLS, 'node_modules', 'typescript', 'package.json'))) {
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const install = spawnSync(npm, ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: TOOLS, stdio: 'inherit', shell: process.platform === 'win32' });
  if (install.status !== 0) { process.exit(install.status ?? 1); }
}

const rootConfig = join(OUT, 'configs', 'tsconfig.json');
const started = performance.now();
const run = mode === 'vue'
  // vue-tsc keeps its JavaScript program (and its heap); the checker's memory is the bridge's, outside the heap
  ? spawnSync(process.execPath, ['--max-old-space-size=22528', join(TOOLS, 'vue-tsc-native.cjs'), '-b', rootConfig, ...extra], { cwd: ROOT, stdio: 'inherit' })
  : spawnSync(process.execPath, [join(TOOLS, 'node_modules', 'typescript', 'bin', 'tsc'), '-b', rootConfig, ...(mode === 'mapper' ? ['--runExternalCode'] : []), ...extra], {
    cwd: ROOT,
    stdio: 'inherit',
    // the content mapper takes `typescript` from each project's folder, where it is 5.9; this sends it to TypeScript 7
    env: mode === 'mapper' ? { ...process.env, NODE_OPTIONS: `${process.env['NODE_OPTIONS'] ?? ''} --require ${JSON.stringify(join(TOOLS, 'resolve-ts7.cjs'))}`.trim() } : process.env,
  });
console.info('typecheck.native', { mode, ok: run.status === 0, took: Math.round(performance.now() - started) });
process.exit(run.status ?? 1);
