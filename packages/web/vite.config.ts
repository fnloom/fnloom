/**
 * The web app's build. In dev it proxies the hub's HTTP API (`/api`), its WebSocket (`/ws`), files (`/_files`), systems' client bundles (`/clients`) and extensions' web bundles (`/extensions`) to
 * the hub, so the browser talks to one origin. Ports come from `webEnv` (`FNLOOM_PORT`, `FNLOOM_WEB_PORT`). The
 * build has two entries: the app (`index.html`) and its service worker (`sw/sw.ts`, written to `/sw.js`).
 */
import vue from '@vitejs/plugin-vue';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import { z } from 'zod';
import { webEnv } from './env.ts';

/** The version this build is (the repository's), and a new id for each build: the version handshake with the hub. */
const version = z.object({ version: z.string() }).parse(JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))).version;
const build = `${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;

/** Write `build.json` beside `index.html`, so the hub knows which build it serves (`updates/version.ts`). */
const buildFile: Plugin = {
  name: 'fnloom-build-file',
  apply: 'build',
  generateBundle() {
    this.emitFile({ type: 'asset', fileName: 'build.json', source: `${JSON.stringify({ build, version })}\n` });
  },
};

const { FNLOOM_PORT: hubPort, FNLOOM_WEB_PORT: webPort } = webEnv.parse();
const hub = `http://127.0.0.1:${hubPort}`;

export default defineConfig({
  plugins: [vue(), buildFile],
  define: { __FNLOOM_VERSION__: JSON.stringify(version), __FNLOOM_BUILD__: JSON.stringify(build) },
  resolve: { dedupe: ['vue', 'zod'] },
  server: {
    host: '0.0.0.0',
    port: webPort,
    strictPort: true,
    proxy: {
      '/api': { target: hub, changeOrigin: true },
      '/_files': { target: hub, changeOrigin: true },
      // systems' client bundles (renderers, visuals), which the hub serves
      '/clients': { target: hub, changeOrigin: true },
      // extensions' web bundles (`/extensions/<name>/<file>`), which the hub serves from each extension's package
      '/extensions': { target: hub, changeOrigin: true },
      // the redirect back from a provider's sign-in (a calendar): the hub answers it, then sends the person to /connect/<system>
      '/connect/callback': { target: hub, changeOrigin: true },
      // a dev sign-in link's redeem (`npm run dev:link`), which the hub answers while dev sign-in links are on
      '/dev-sign-in': { target: hub, changeOrigin: true },
      // SSO: a provider button's start, and the redirect back from the provider; the hub answers both. `xfwd` tells the
      // hub the host the browser used (X-Forwarded-Host), so a start here bounces to FNLOOM_URL, where the provider comes back
      '/auth/sso': { target: hub, changeOrigin: true, xfwd: true },
      // the sandbox page, which runs HTML with scripts under a policy of its own
      '/sandbox': { target: hub, changeOrigin: true },
      // the install manifest, which carries the hub's display name
      '/manifest.webmanifest': { target: hub, changeOrigin: true },
      '/ws': { target: hub.replace('http', 'ws'), ws: true },
    },
  },
  build: {
    outDir: 'dist', emptyOutDir: true, sourcemap: true,
    // the service worker is its own entry, at the root so its scope is the whole app
    rolldownOptions: {
      input: { index: fileURLToPath(new URL('index.html', import.meta.url)), sw: fileURLToPath(new URL('sw/sw.ts', import.meta.url)) },
      output: { entryFileNames: (chunk) => (chunk.name === 'sw' ? 'sw.js' : 'assets/[name]-[hash].js') },
    },
  },
});
