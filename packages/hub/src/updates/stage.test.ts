/**
 * Staging runtimes for real: downloads that resume after being cut off (and start again when the server ignores the
 * range, or when the file was damaged), a desktop-layout bundle linked and tried before it counts as verified, one that
 * fails its try removed, and old runtimes pruned without emptying what their links point at.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { downloadVerified, isVerified, pruneRuntimes, stageRuntime, writeCurrent } from './stage.ts';
import { packTarGz } from './tar.ts';

const dirs: string[] = [];
const temp = (name: string): string => { const dir = mkdtempSync(join(tmpdir(), `fnloom-${name}-`)); dirs.push(dir); return dir; };
const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>((done) => { server.closeAllConnections(); server.close(() => { done(); }); });
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const hashes = (bytes: Buffer) => ({ size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), sha512: createHash('sha512').update(bytes).digest('base64') });

/**
 * A server for one file: `cut` sends only the first bytes of the first full request and drops the connection; `ranges`
 * answers range requests with 206 (else the whole file again).
 */
async function serve(bytes: Buffer, options: { cut?: number; ranges?: boolean }): Promise<{ url: string; seen: Array<string | undefined> }> {
  const seen: Array<string | undefined> = [];
  let cut = options.cut;
  const server = createServer((request, response) => {
    const range = request.headers.range;
    seen.push(range);
    const start = range !== undefined && options.ranges === true ? Number(/bytes=(\d+)-/.exec(range)?.[1] ?? 0) : 0;
    if (start >= bytes.length && start > 0) { response.writeHead(416).end(); return; }
    const body = bytes.subarray(start);
    response.writeHead(start > 0 ? 206 : 200, { 'content-length': String(body.length), ...(start > 0 ? { 'content-range': `bytes ${String(start)}-${String(bytes.length - 1)}/${String(bytes.length)}` } : {}) });
    if (cut !== undefined) {
      const at = cut;
      cut = undefined;
      response.write(body.subarray(0, at), () => { setTimeout(() => { request.socket.destroy(); }, 200); });
      return;
    }
    response.end(body);
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  return { url: `http://127.0.0.1:${String(port)}/file.bin`, seen };
}

describe('resumable downloads', () => {
  const bytes = Buffer.from(Array.from({ length: 200_000 }, (_, i) => i % 251));

  it('carries on from where a cut download stopped, with a range request', async () => {
    const { url, seen } = await serve(bytes, { cut: 50_000, ranges: true });
    const dest = join(temp('dl'), 'file.bin');
    expect(await downloadVerified({ id: 'x', name: 'file.bin', url, mirrors: [], ...hashes(bytes) }, dest, { version: '1' })).toEqual({ size: bytes.length });
    expect(readFileSync(dest).equals(bytes)).toBe(true);
    expect(seen[0]).toBeUndefined();
    expect(seen[1]).toMatch(/^bytes=\d+-$/);
    expect(Number(/bytes=(\d+)-/.exec(seen[1] ?? '')?.[1])).toBeGreaterThan(0);
    expect(existsSync(`${dest}.part`)).toBe(false);
  });

  it('downloads a large artifact without holding it in memory, checking it as it is written', async () => {
    // 192 MB made on the fly from one 1 MB block: neither the server nor the test ever holds it whole
    const block = Buffer.from(Array.from({ length: 1024 * 1024 }, (_, i) => (i * 7) % 256));
    const blocks = 192;
    const sha256 = createHash('sha256');
    const sha512 = createHash('sha512');
    for (let i = 0; i < blocks; i += 1) { sha256.update(block); sha512.update(block); }
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'content-length': String(block.length * blocks) });
      let sent = 0;
      const more = (): void => {
        while (sent < blocks) {
          sent += 1;
          if (!response.write(block)) { response.once('drain', more); return; }
        }
        response.end();
      };
      more();
    });
    servers.push(server);
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const address = server.address();
    const url = `http://127.0.0.1:${String(typeof address === 'object' && address !== null ? address.port : 0)}/big.bin`;
    const dest = join(temp('dl-big'), 'big.bin');
    const before = process.memoryUsage();
    let peak = 0;
    const sample = setInterval(() => { const now = process.memoryUsage(); peak = Math.max(peak, now.heapUsed + now.arrayBuffers - before.heapUsed - before.arrayBuffers); }, 20);
    try {
      const got = await downloadVerified({ id: 'big', name: 'big.bin', url, mirrors: [], size: block.length * blocks, sha256: sha256.digest('hex'), sha512: sha512.digest('base64') }, dest, { version: '1' });
      expect(got).toEqual({ size: block.length * blocks });
    } finally {
      clearInterval(sample);
    }
    // far less than the 192 MB it downloaded. The sample also counts chunks already passed on but not yet collected:
    // V8 lets about 64 MB of those pile up before it collects (40–70 MB here, the same with 576 MB streamed), so the
    // limit is half the artifact: holding it whole would be over 192 MB
    expect(peak).toBeLessThan(96 * 1024 * 1024);
    rmSync(dest, { force: true });
  }, 300_000);

  it('starts again when the server sends the whole file instead of the range', async () => {
    const { url } = await serve(bytes, { cut: 30_000, ranges: false });
    const dest = join(temp('dl'), 'file.bin');
    await downloadVerified({ id: 'x', name: 'file.bin', url, mirrors: [], ...hashes(bytes) }, dest, { version: '1' });
    expect(readFileSync(dest).equals(bytes)).toBe(true);
  });

  it('resumes a part left by an earlier try, and throws a damaged part away for the mirror', async () => {
    const { url, seen } = await serve(bytes, { ranges: true });
    const dest = join(temp('dl'), 'file.bin');
    writeFileSync(`${dest}.part`, bytes.subarray(0, 120_000));
    await downloadVerified({ id: 'x', name: 'file.bin', url, mirrors: [], ...hashes(bytes) }, dest, { version: '1' });
    expect(readFileSync(dest).equals(bytes)).toBe(true);
    expect(seen).toEqual(['bytes=120000-']);
    // a part with wrong bytes: the first address's result is damaged, so it is deleted and the mirror starts afresh
    const bad = Buffer.from(bytes);
    bad[10] = 0;
    const broken = await serve(bad, { ranges: true });
    const good = await serve(bytes, { ranges: true });
    const second = join(temp('dl'), 'file.bin');
    await downloadVerified({ id: 'x', name: 'file.bin', url: broken.url, mirrors: [good.url], ...hashes(bytes) }, second, { version: '1' });
    expect(readFileSync(second).equals(bytes)).toBe(true);
    expect(good.seen).toEqual([undefined]);
    await expect(downloadVerified({ id: 'x', name: 'file.bin', url: broken.url, mirrors: [], ...hashes(bytes) }, join(temp('dl'), 'f.bin'), { version: '1' })).rejects.toThrow('damaged');
  });
});

/** A runtime with the desktop layout: `fnloom/` holding packages the links point at; this Node.js runs it. */
function desktopBundle(version: string, packageVersion = version): Buffer {
  const dir = temp('bundle');
  writeFileSync(join(dir, 'runtime.json'), JSON.stringify({ format: 1, version }));
  const pkg = join(dir, 'fnloom');
  mkdirSync(join(pkg, 'scripts'), { recursive: true });
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'fnloom', version: packageVersion, dependencies: {} }));
  for (const name of ['core', 'hub']) {
    mkdirSync(join(pkg, 'packages', name), { recursive: true });
    writeFileSync(join(pkg, 'packages', name, 'package.json'), JSON.stringify({ name: `@fnloom/${name}`, version: packageVersion }));
  }
  return packTarGz(dir);
}

describe('staging a desktop-layout runtime', () => {
  const stage = async (data: string, version: string, bytes: Buffer): Promise<string> => {
    const file = join(temp('src'), 'r.tar.gz');
    writeFileSync(file, bytes);
    return stageRuntime({ data, version, artifact: { id: 'r', name: 'r.tar.gz', url: `file:///${file.replace(/\\/g, '/')}`, mirrors: [], ...hashes(bytes) }, manifestSha256: 'm', hubVersion: '1' });
  };

  it('links its packages, tries it, and only then marks it verified', async () => {
    const data = temp('data');
    const path = await stage(data, '2.0.0', desktopBundle('2.0.0'));
    expect(isVerified(path, 'm')).toBe(true);
    expect(JSON.parse(readFileSync(join(path, 'fnloom', 'node_modules', '@fnloom', 'core', 'package.json'), 'utf8'))).toMatchObject({ name: '@fnloom/core' });
  });

  it('removes one whose try fails (it says another version)', async () => {
    const data = temp('data');
    await expect(stage(data, '2.0.0', desktopBundle('2.0.0', '1.9.9'))).rejects.toThrow(/not 2\.0\.0/);
    expect(existsSync(join(data, 'runtimes', '2.0.0'))).toBe(false);
  });

  it('prunes runtimes no longer needed, never emptying what their links point at', async () => {
    const data = temp('data');
    const runtimes = join(data, 'runtimes');
    const outside = temp('outside');
    writeFileSync(join(outside, 'keep.txt'), 'kept');
    for (const version of ['1.0.0', '1.1.0', '1.2.0', '1.3.0']) {
      const scope = join(runtimes, version, 'fnloom', 'node_modules', '@fnloom');
      mkdirSync(scope, { recursive: true });
      symlinkSync(outside, join(scope, 'core'), 'junction');
    }
    mkdirSync(join(runtimes, '0.9.0.staging'));
    writeCurrent(data, { version: '1.2.0', path: join(runtimes, '1.2.0'), manifestSha256: 'm', since: 1, previous: { version: '1.1.0', path: join(runtimes, '1.1.0') } });
    expect(pruneRuntimes(data, ['1.3.0']).sort()).toEqual(['0.9.0.staging', '1.0.0']);
    expect(existsSync(join(runtimes, '1.1.0'))).toBe(true);
    expect(existsSync(join(runtimes, '1.3.0'))).toBe(true);
    expect(readFileSync(join(outside, 'keep.txt'), 'utf8')).toBe('kept');
  });
});
