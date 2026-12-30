import { X509Certificate } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, brotliDecompressSync, gunzipSync, gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { SystemName, type Manifest } from '@fnloom/core';
import { clientUrl } from './web/chat.ts';
import { APP_COLOURS, AuthorityRoute, ClientBuildRoute, WebAppRoute, webManifest, type FileRoute } from './serve.ts';
import { makeAuthority, type Authority } from './tls.ts';
import { testManifest } from './testing/rig.ts';

/** Serve some routes on a free local port; 404 when none answers. */
async function serveRoutes(routes: readonly FileRoute[]): Promise<{ url: string; close: () => Promise<void> }> {
  const server: Server = createServer((req, res) => {
    void (async () => {
      const path = new URL(req.url ?? '/', 'http://x').pathname;
      for (const route of routes) { if (await route.serve(req, res, path)) { return; } }
      res.writeHead(404).end('none');
    })();
  });
  await new Promise<void>((resolve) => { server.listen(0, '0.0.0.0', resolve); });
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise((resolve) => { server.close(() => { resolve(); }); }) };
}

/** A request as the bytes come over the wire (fetch would undo the compression). */
function rawRequest(url: string, headers: Record<string, string>, method = 'GET'): Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { headers, method }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => { chunks.push(chunk); });
      res.on('end', () => { resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }); });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

describe('WebAppRoute compression', () => {
  const dir = mkdtempSync(join(tmpdir(), 'harness-web-packed-'));
  const script = `export const words = [${Array.from({ length: 300 }, (_, i) => `"word ${String(i)}"`).join(',')}];\n`;
  let site: Awaited<ReturnType<typeof serveRoutes>>;
  beforeAll(async () => {
    mkdirSync(join(dir, 'assets'));
    writeFileSync(join(dir, 'index.html'), `<!doctype html><title>Harness</title>${'<link rel="modulepreload" href="/assets/chunk.js">'.repeat(40)}`);
    writeFileSync(join(dir, 'assets', 'app-1.js'), script);
    // the build's copies: marked so a test can tell which file was sent
    writeFileSync(join(dir, 'assets', 'app-1.js.br'), brotliCompressSync(Buffer.from(`${script}//br`)));
    writeFileSync(join(dir, 'assets', 'app-1.js.gz'), gzipSync(Buffer.from(`${script}//gz`)));
    writeFileSync(join(dir, 'assets', 'plain-2.js'), script);
    writeFileSync(join(dir, 'assets', 'icon.png'), Buffer.alloc(4000));
    site = await serveRoutes([new WebAppRoute(dir, { identity: () => Promise.resolve({ name: 'Family Desk', source: 'setting' as const, version: '1.0.0' }) }, 'http://hub.test')]);
  });
  afterAll(async () => {
    await site.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('serves a script\'s brotli copy to a browser that takes brotli, its gzip copy to one that takes gzip, else the file', async () => {
    const br = await rawRequest(`${site.url}/assets/app-1.js`, { 'accept-encoding': 'gzip, deflate, br' });
    expect(br.headers['content-encoding']).toBe('br');
    expect(br.headers.vary).toBe('Accept-Encoding');
    expect(br.headers['content-type']).toContain('text/javascript');
    expect(br.headers['cache-control']).toContain('immutable');
    expect(Number(br.headers['content-length'])).toBe(br.body.length);
    expect(brotliDecompressSync(br.body).toString('utf8')).toBe(`${script}//br`);
    const gz = await rawRequest(`${site.url}/assets/app-1.js`, { 'accept-encoding': 'gzip, deflate' });
    expect(gz.headers['content-encoding']).toBe('gzip');
    expect(gunzipSync(gz.body).toString('utf8')).toBe(`${script}//gz`);
    const plain = await rawRequest(`${site.url}/assets/app-1.js`, {});
    expect(plain.headers['content-encoding']).toBeUndefined();
    expect(plain.body.toString('utf8')).toBe(script);
    const head = await rawRequest(`${site.url}/assets/app-1.js`, { 'accept-encoding': 'br' }, 'HEAD');
    expect(head.headers['content-encoding']).toBe('br');
    expect(head.headers['content-length']).toBe(String(br.body.length));
    expect(head.body.length).toBe(0);
  });

  it('serves a file without copies as it is, saying it varies, and pictures without Vary', async () => {
    const plain = await rawRequest(`${site.url}/assets/plain-2.js`, { 'accept-encoding': 'br' });
    expect(plain.headers['content-encoding']).toBeUndefined();
    expect(plain.headers.vary).toBe('Accept-Encoding');
    expect(plain.body.toString('utf8')).toBe(script);
    const picture = await rawRequest(`${site.url}/assets/icon.png`, { 'accept-encoding': 'br' });
    expect(picture.headers['content-encoding']).toBeUndefined();
    expect(picture.headers.vary).toBeUndefined();
  });

  it('compresses the app page as it is made, with the hub\'s name in it', async () => {
    const page = await rawRequest(`${site.url}/chat`, { 'accept-encoding': 'br' });
    expect(page.headers['content-encoding']).toBe('br');
    expect(page.headers['content-security-policy']).toContain("script-src 'self'");
    const html = brotliDecompressSync(page.body).toString('utf8');
    expect(html).toContain('<title>Family Desk</title>');
    expect(Number(page.headers['content-length'])).toBe(page.body.length);
    const plain = await rawRequest(`${site.url}/chat`, {});
    expect(plain.headers['content-encoding']).toBeUndefined();
    expect(plain.body.toString('utf8')).toBe(html);
  });
});

describe('WebAppRoute after an update', () => {
  it('serves a hashed file of the version before from its build, and nothing else from there', async () => {
    const now = mkdtempSync(join(tmpdir(), 'harness-web-now-'));
    const before = mkdtempSync(join(tmpdir(), 'harness-web-before-'));
    mkdirSync(join(now, 'assets'));
    mkdirSync(join(before, 'assets'));
    writeFileSync(join(now, 'index.html'), '<!doctype html><title>now</title>');
    writeFileSync(join(before, 'index.html'), '<!doctype html><title>before</title>');
    writeFileSync(join(before, 'assets', 'mermaid-ab12.js'), 'old chunk');
    writeFileSync(join(before, 'old.txt'), 'not an asset');
    const served = await serveRoutes([new WebAppRoute(now, { identity: () => Promise.resolve({ name: 'Hub', source: 'default' as const, version: '2' }) }, 'http://hub.test', before)]);
    try {
      expect(await (await fetch(`${served.url}/assets/mermaid-ab12.js`)).text()).toBe('old chunk');
      expect((await fetch(`${served.url}/assets/missing-99.js`)).status).toBe(404);
      expect((await fetch(`${served.url}/old.txt`)).status).toBe(404);
      expect(await (await fetch(`${served.url}/`)).text()).toContain('<title>Hub</title>');
    } finally {
      await served.close();
      rmSync(now, { recursive: true, force: true });
      rmSync(before, { recursive: true, force: true });
    }
  });
});

describe('WebAppRoute', () => {
  const dir = mkdtempSync(join(tmpdir(), 'harness-web-'));
  let site: Awaited<ReturnType<typeof serveRoutes>>;
  /** The display name the route reads on every request. */
  let hubName = 'Acme <Ops>';
  beforeAll(async () => {
    mkdirSync(join(dir, 'assets'));
    writeFileSync(join(dir, 'index.html'), '<!doctype html><title>Harness</title><meta name="apple-mobile-web-app-title" content="Harness">');
    writeFileSync(join(dir, 'assets', 'app-1a2b.js'), 'console.log(1)');
    writeFileSync(join(tmpdir(), 'harness-outside.txt'), 'secret');
    site = await serveRoutes([new WebAppRoute(dir, { identity: () => Promise.resolve({ name: hubName, source: 'setting' as const, version: '1.0.0' }) }, 'http://hub.test')]);
  });
  afterAll(async () => {
    await site.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('serves files with their type, caching hashed assets for good', async () => {
    const res = await fetch(`${site.url}/assets/app-1a2b.js`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/javascript');
    expect(res.headers.get('cache-control')).toContain('immutable');
    expect(await res.text()).toBe('console.log(1)');
  });

  it('answers app routes with index.html, checked again each time', async () => {
    for (const path of ['/', '/sessions/ses_1', '/admin/systems?tab=pairing']) {
      const res = await fetch(`${site.url}${path}`);
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('no-cache');
      expect(await res.text()).toContain('<title>Acme &lt;Ops&gt;</title>');
    }
  });

  it('names the page and the install manifest after the hub, read on every request', async () => {
    hubName = 'Family Desk';
    const page = await (await fetch(`${site.url}/`)).text();
    expect(page).toContain('<title>Family Desk</title>');
    expect(page).toContain('name="apple-mobile-web-app-title" content="Family Desk"');
    expect(page).not.toContain('Harness');
    const manifest = await fetch(`${site.url}/manifest.webmanifest`);
    expect(manifest.headers.get('content-type')).toContain('application/manifest+json');
    expect(await manifest.json()).toMatchObject({ name: 'Family Desk', short_name: 'Family Desk', start_url: '/' });
    hubName = 'Acme <Ops>';
  });

  it('leaves missing files and paths outside the folder alone', async () => {
    expect((await fetch(`${site.url}/assets/missing.js`)).status).toBe(404);
    expect((await fetch(`${site.url}/..%2f..%2fharness-outside.txt`)).status).toBe(404);
    expect((await fetch(`${site.url}/%E0%A4%A`)).status).toBe(200);
  });

  it('only serves reads', async () => {
    expect((await fetch(`${site.url}/`, { method: 'POST' })).status).toBe(404);
    const head = await fetch(`${site.url}/assets/app-1a2b.js`, { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(head.headers.get('content-length')).toBe('14');
  });
});

describe('the install manifest', () => {
  /** The web app's public folder, where the icons and screenshots the manifest names are committed. */
  const PUBLIC = fileURLToPath(new URL('../../../web/public/', import.meta.url));
  const manifest = WebManifest.parse(JSON.parse(webManifest('Family Desk')));

  it('has what browsers need to offer Install, on desktop and phones', () => {
    expect(manifest).toMatchObject({
      id: '/', name: 'Family Desk', short_name: 'Family Desk', start_url: '/', scope: '/', display: 'standalone',
      display_override: ['window-controls-overlay', 'standalone'], theme_color: APP_COLOURS.theme, background_color: APP_COLOURS.background,
    });
    expect(manifest.description).toContain('Family Desk');
    const png = manifest.icons.filter((icon) => icon.type === 'image/png');
    expect(png.map((icon) => `${icon.sizes} ${icon.purpose}`)).toEqual(['192x192 any', '512x512 any', '512x512 maskable']);
    expect(manifest.screenshots.map((shot) => shot.form_factor)).toEqual(['wide', 'narrow']);
    expect(manifest.shortcuts.map((shortcut) => [shortcut.name, shortcut.url])).toEqual([['New chat', '/chat'], ['Inbox', '/inbox']]);
  });

  it('names only pictures that are there, at the sizes it says', () => {
    for (const image of [...manifest.icons, ...manifest.screenshots]) {
      const file = join(PUBLIC, image.src);
      expect(existsSync(file), image.src).toBe(true);
      if (image.type !== 'image/png') { continue; }
      // a PNG's width and height are the first two numbers of its IHDR chunk
      const bytes = readFileSync(file);
      expect(`${String(bytes.readUInt32BE(16))}x${String(bytes.readUInt32BE(20))}`, image.src).toBe(image.sizes);
    }
    expect(existsSync(join(PUBLIC, 'icons', 'apple-touch-icon.png'))).toBe(true);
    expect(existsSync(join(PUBLIC, 'offline.html'))).toBe(true);
  });
});

describe('AuthorityRoute', () => {
  const ca = makeAuthority('studio');
  let authority: Authority | undefined;
  let site: Awaited<ReturnType<typeof serveRoutes>>;
  beforeAll(async () => { site = await serveRoutes([new AuthorityRoute(() => authority, 'studio')]); });
  afterAll(async () => { await site.close(); });

  it('serves the hub\'s own authority to install, as DER and PEM, and 404 when there is none', async () => {
    expect((await fetch(`${site.url}/harness-ca.crt`)).status).toBe(404);
    const x = new X509Certificate(ca.cert);
    authority = { name: 'Harness on studio', pem: ca.cert, der: x.raw, fingerprint: x.fingerprint256 };
    const der = await fetch(`${site.url}/harness-ca.crt`);
    expect(der.headers.get('content-type')).toBe('application/x-x509-ca-cert');
    expect(der.headers.get('content-disposition')).toContain('harness-studio-ca.crt');
    expect(new X509Certificate(Buffer.from(await der.arrayBuffer())).fingerprint256).toBe(x.fingerprint256);
    expect(await (await fetch(`${site.url}/harness-ca.pem`)).text()).toBe(ca.cert);
    expect((await fetch(`${site.url}/other.crt`)).status).toBe(404);
    expect((await fetch(`${site.url}/harness-ca.crt`, { method: 'HEAD' })).headers.get('content-length')).toBe(String(x.raw.length));
  });
});

/** The parts of the manifest checked here. */
const Image = z.object({ src: z.string(), sizes: z.string(), type: z.string(), purpose: z.string().optional(), form_factor: z.string().optional() });
const WebManifest = z.object({
  id: z.string(), name: z.string(), short_name: z.string(), description: z.string(), start_url: z.string(), scope: z.string(), display: z.string(),
  display_override: z.array(z.string()), theme_color: z.string(), background_color: z.string(),
  icons: z.array(Image), screenshots: z.array(Image), shortcuts: z.array(z.object({ name: z.string(), url: z.string() })),
});

/** A client build's script over the size worth compressing. */
const BIG_SCRIPT = `export default [${Array.from({ length: 400 }, (_, i) => String(i * 7)).join(',')}];`;

describe('ClientBuildRoute', () => {
  const fs = SystemName.parse('fs');
  const fileHash = 'b'.repeat(64);
  const bigHash = 'c'.repeat(64);
  const manifest = { client: { entry: 'index.js', hash: 'build1', files: [{ path: 'chunks/view.js', size: 6, hash: fileHash }, { path: 'index.js', size: BIG_SCRIPT.length, hash: bigHash }] } };
  let site: Awaited<ReturnType<typeof serveRoutes>>;
  /** Whether the lifecycle says the build is approved (the real rule is tested in `link/client-approval.test.ts`). */
  let approved = true;
  beforeAll(async () => {
    const route = new ClientBuildRoute({
      lifecycle: () => ({ servedClient: (system, hash) => { const client = parseManifest(manifest).client; return Promise.resolve(approved && system === fs && client?.hash === hash ? client : undefined); } }),
      content: {
        open: (hash) => Promise.resolve(hash === fileHash
          ? { stream: new Blob(['view()']).stream(), size: 6, mime: 'application/octet-stream' }
          : hash === bigHash ? { stream: new Blob([BIG_SCRIPT]).stream(), size: BIG_SCRIPT.length, mime: 'application/octet-stream' } : undefined),
      },
    });
    site = await serveRoutes([route]);
  });
  afterAll(async () => { await site.close(); });

  it('serves a file of the current build by its path, cached for good', async () => {
    const res = await fetch(`${site.url}${clientUrl(fs, 'build1', 'chunks/view.js')}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/javascript');
    expect(res.headers.get('cache-control')).toContain('immutable');
    expect(res.headers.get('etag')).toBe(`"${fileHash}"`);
    expect(await res.text()).toBe('view()');
  });

  it('serves nothing while the build is not approved', async () => {
    approved = false;
    try { expect((await fetch(`${site.url}${clientUrl(fs, 'build1', 'chunks/view.js')}`)).status).toBe(404); } finally { approved = true; }
  });

  it('says not modified when the browser has it', async () => {
    const res = await fetch(`${site.url}${clientUrl(fs, 'build1', 'chunks/view.js')}`, { headers: { 'if-none-match': `"${fileHash}"` } });
    expect(res.status).toBe(304);
  });

  it('compresses a large file as it goes out, tagged as the compressed bytes, and says not modified for that tag', async () => {
    const url = `${site.url}${clientUrl(fs, 'build1', 'index.js')}`;
    const br = await rawRequest(url, { 'accept-encoding': 'gzip, br' });
    expect(br.status).toBe(200);
    expect(br.headers['content-encoding']).toBe('br');
    expect(br.headers.etag).toBe(`"${bigHash}.br"`);
    expect(br.headers.vary).toBe('Accept-Encoding');
    expect(br.headers['content-length']).toBeUndefined();
    expect(brotliDecompressSync(br.body).toString('utf8')).toBe(BIG_SCRIPT);
    const gz = await rawRequest(url, { 'accept-encoding': 'gzip' });
    expect(gz.headers.etag).toBe(`"${bigHash}.gzip"`);
    expect(gunzipSync(gz.body).toString('utf8')).toBe(BIG_SCRIPT);
    const plain = await rawRequest(url, {});
    expect(plain.headers.etag).toBe(`"${bigHash}"`);
    expect(plain.body.toString('utf8')).toBe(BIG_SCRIPT);
    expect((await rawRequest(url, { 'accept-encoding': 'br', 'if-none-match': `"${bigHash}.br"` })).status).toBe(304);
  });

  it('refuses another build, an unknown file or system, and bad paths, without falling through to the app', async () => {
    expect((await fetch(`${site.url}/clients/fs/old/chunks/view.js`)).status).toBe(404);
    expect((await fetch(`${site.url}/clients/fs/build1/nope.js`)).status).toBe(404);
    expect((await fetch(`${site.url}/clients/other/build1/chunks/view.js`)).status).toBe(404);
    expect((await fetch(`${site.url}/clients/Bad!/x/y`)).status).toBe(404);
    expect((await fetch(`${site.url}/clients/fs/build1/%E0%A4%A`)).status).toBe(404);
    expect((await fetch(`${site.url}/clients/fs`)).status).toBe(404);
  });
});

/** Only the client part of a manifest matters to the route; the rest is filled with empty sections. */
function parseManifest(part: { client: NonNullable<Manifest['client']> }): Manifest {
  return testManifest(SystemName.parse('fs'), part);
}
