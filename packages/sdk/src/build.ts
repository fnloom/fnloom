/**
 * `@fnloom/sdk/build`: building a system's client renderers into the bundle the hub serves to the chat.
 *
 * `buildClient({ entry, outDir })` runs a Vite library build of `client/index.ts` (Vue single-file components
 * included) into `outDir/index.js`. The modules in `SHARED_IMPORTS` stay external: `vue`, `@fnloom/sdk` (and its
 * `sync`, `client` and `client-ui` parts), `@fnloom/core`, `zod` and `@aeye/gin`. Every import of them reads the
 * chat's own copies from the shared-modules global (`shareModules` in `@fnloom/sdk/client`), so renderers share the
 * chat's Vue, the SDK's injection keys and one copy of the contracts, and a bundle carries only the system's own code
 * (`scripts/system-bundles.test.ts` keeps each under a size budget). Their CSS is folded into `index.js` (`inlineCss`), so loading the entry styles them. Pass `outDir` as `serve`'s `client` option and the system uploads it on connect.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import vue from '@vitejs/plugin-vue';
import { build, type Plugin } from 'vite';
import { readClientBundle, type ClientBundle } from './server/assets.ts';

export { PREVIEW_INDEX, PreviewIndex } from './testing/shots.ts';

/**
 * The modules a bundle takes from the chat, and the key each lives under in the shared-modules global. A bundle built
 * with more of them than an older app shares can't load there; the hub versions a system is built for
 * (`hubRangeFor`) keep it off older hubs, never starting below `SHARED_IMPORTS_HUB` (sdk-version.ts). Adding a module
 * here means raising `SHARED_IMPORTS_HUB` to the next minor, which `npm run release:version` then requires.
 */
export const SHARED_IMPORTS = [
  'vue', '@fnloom/sdk', '@fnloom/sdk/sync', '@fnloom/sdk/client', '@fnloom/sdk/client-ui', '@fnloom/sdk/client-ui/state', '@fnloom/core', 'zod', '@aeye/gin',
] as const;

/** A module a bundle takes from the chat. */
export type SharedImport = (typeof SHARED_IMPORTS)[number];

const VIRTUAL = '\0harness-shared:';

/** The names a module exports, as a bundle may import them. */
function namesOf(module: object): string[] {
  return Object.keys(module).filter((name) => name !== 'default' && /^[A-Za-z_$][\w$]*$/.test(name));
}

/**
 * The single-file components `@fnloom/sdk/client-ui` exports (`export { default as Name } from './Name.vue'`), read
 * from its source: Node can't import the `.vue` files to list them.
 */
export async function clientUiComponents(): Promise<string[]> {
  const source = await readFile(join(import.meta.dirname, 'client-ui', 'index.ts'), 'utf8');
  return [...source.matchAll(/export \{ default as (\w+) \} from '\.\/[\w-]+\.vue';/g)].map((m) => m[1] ?? '').filter((name) => name !== '');
}

/** The export names of a shared module, read from the copy this build would otherwise bundle. */
export async function exportNames(id: SharedImport): Promise<string[]> {
  switch (id) {
    case 'vue': return namesOf(await import('vue'));
    // the sync declarations build gin types: a bundle's own copy of them wouldn't match the chat's gin
    case '@fnloom/sdk/sync': return namesOf(await import('./sync/shapes.ts'));
    case '@fnloom/sdk/client': return namesOf(await import('./client-runtime.ts'));
    case '@fnloom/sdk/client-ui/state': return namesOf(await import('./client-ui/state.ts'));
    case '@fnloom/sdk/client-ui': return [...namesOf(await import('./client-ui/state.ts')), ...await clientUiComponents()];
    case '@fnloom/core': return namesOf(await import('@fnloom/core'));
    case 'zod': return namesOf(await import('zod'));
    case '@aeye/gin': return namesOf(await import('@aeye/gin'));
    case '@fnloom/sdk': return namesOf(await import('./index.ts'));
  }
}

/**
 * The module a bundle gets in place of a shared one: each export read from the chat's copy. Each name goes through a
 * local alias, since an export may be a reserved word (zod's `enum`, `function`, `null`).
 */
export function sharedModuleCode(source: SharedImport, names: readonly string[]): string {
  return [
    `const shared = globalThis[Symbol.for('harness.shared')];`,
    `const m = shared && shared[${JSON.stringify(source)}];`,
    `if (!m) throw new Error(${JSON.stringify(`The chat has not shared ${source} with system renderers (call shareModules first).`)});`,
    ...(names.length === 0 ? [] : [
      `const ${names.map((name, i) => `s$${String(i)} = m[${JSON.stringify(name)}]`).join(', ')};`,
      `export { ${names.map((name, i) => `s$${String(i)} as ${name}`).join(', ')} };`,
    ]),
    `export default m.default ?? m;`,
  ].join('\n');
}

/** A Vite plugin that turns imports of the shared modules into reads of the chat's copies. */
export function sharedModules(): Plugin {
  return {
    name: 'harness-shared-modules',
    enforce: 'pre',
    resolveId(source) {
      return SHARED_IMPORTS.some((id) => id === source) ? `${VIRTUAL}${source}` : null;
    },
    async load(id) {
      if (!id.startsWith(VIRTUAL)) { return null; }
      const source = SHARED_IMPORTS.find((name) => name === id.slice(VIRTUAL.length));
      if (source === undefined) { return null; }
      return sharedModuleCode(source, await exportNames(source));
    },
  };
}

/**
 * A Vite plugin that moves the bundle's CSS into its entry chunk, which adds it to the page as a `<style>` when it
 * loads. The chat loads a system's build by its entry alone, so renderers' styles must travel with it.
 */
export function inlineCss(): Plugin {
  return {
    name: 'harness-inline-css',
    apply: 'build',
    enforce: 'post',
    generateBundle(_options, bundle) {
      const sheets = Object.values(bundle).flatMap((file) => (file.type === 'asset' && file.fileName.endsWith('.css') ? [file] : []));
      const entry = Object.values(bundle).find((file) => file.type === 'chunk' && file.isEntry);
      if (sheets.length === 0 || entry?.type !== 'chunk') { return; }
      const css = sheets.map((sheet) => (typeof sheet.source === 'string' ? sheet.source : new TextDecoder().decode(sheet.source))).join('\n');
      for (const sheet of sheets) { Reflect.deleteProperty(bundle, sheet.fileName); }
      entry.code = `if (typeof document !== 'undefined') { const style = document.createElement('style'); style.dataset['harnessClient'] = ''; style.textContent = ${JSON.stringify(css)}; document.head.append(style); }\n${entry.code}`;
    },
  };
}

/** What `buildClient` takes. */
export interface BuildClientOptions {
  /** The client entry: a module whose default export is `client(contract, renderers)`. */
  entry: string;
  /** Where the bundle goes (emptied first). */
  outDir: string;
  /** Minify the output. Default true. */
  minify?: boolean;
  /** Source maps. Default false. */
  sourcemap?: boolean;
}

/** Build a system's client bundle; returns it as `serve` would upload it. */
export async function buildClient(options: BuildClientOptions): Promise<ClientBundle> {
  await build({
    configFile: false,
    logLevel: 'warn',
    plugins: [sharedModules(), vue(), inlineCss()],
    // a library build leaves `process.env.NODE_ENV` as it is, and the browser has no `process`: libraries that read it
    // (ECharts) would throw when the bundle loads
    define: { 'process.env.NODE_ENV': JSON.stringify('production') },
    build: {
      outDir: options.outDir,
      emptyOutDir: true,
      minify: options.minify ?? true,
      sourcemap: options.sourcemap ?? false,
      lib: { entry: options.entry, formats: ['es'], fileName: () => 'index.js', cssFileName: 'index' },
    },
  });
  return readClientBundle(options.outDir);
}
