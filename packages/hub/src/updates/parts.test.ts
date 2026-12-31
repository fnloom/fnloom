import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import type { ReleaseManifest } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { checkFeed, checkProblem, FeedFileError } from './feed.ts';
import { signatureProblem, signedByAny, trustedKeys, type TrustedKey } from './keys.ts';
import { damage, isVerified, readCurrent, runtimeLaunch, stageRuntime, writeCurrent } from './stage.ts';
import { packTarGz, unpackTarGz, unpackTarGzFile } from './tar.ts';
import { loadControlKey, loadControlPublicKey, mintToken, verifyToken } from './tokens.ts';
import { callControl, callControlTls, controlAddress, ControlError, serveControl } from './wire.ts';
import { createServer as createNetServer, type Server as NetServer, type Socket as NetSocket } from 'node:net';
import { makeAuthority, makeHubCertificate } from '../api/tls.ts';

const temp = (name: string): string => mkdtempSync(join(tmpdir(), `fnloom-${name}-`));

/** A test release key (never a real one). */
function testKey(keyId = 'test-key'): { key: TrustedKey; sign: (bytes: Buffer) => string } {
  const pair = generateKeyPairSync('ed25519');
  return {
    key: { keyId, publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString() },
    sign: (bytes) => sign(null, bytes, pair.privateKey).toString('base64'),
  };
}

describe('release keys', () => {
  it('trusts only a known, current, unrevoked key with a right signature', () => {
    const { key, sign: signIt } = testKey();
    const bytes = Buffer.from('manifest');
    const sig = signIt(bytes);
    expect(signatureProblem(bytes, sig, 'test-key', [key], { now: 1 })).toBeUndefined();
    expect(signatureProblem(Buffer.from('changed'), sig, 'test-key', [key], { now: 1 })).toBe('the signature is wrong');
    expect(signatureProblem(bytes, sig, 'other', [key], { now: 1 })).toContain("isn't one");
    expect(signatureProblem(bytes, sig, 'test-key', [key], { now: 1, revoked: ['test-key'] })).toContain('revoked');
    expect(signatureProblem(bytes, sig, 'test-key', [{ ...key, notAfter: 0 }], { now: 1 })).toContain('no longer');
    expect(signatureProblem(bytes, 'garbage', 'test-key', [{ ...key, publicKey: 'nope' }], { now: 1 })).toBe('the signature is wrong');
    expect(signedByAny(bytes, sig, [key], { now: 1 })).toBe('test-key');
  });

  it('trusts the fnloom release key and adds extra keys from a file', () => {
    expect(trustedKeys('').map((k) => k.keyId)).toEqual(['fnloom-release-2026']);
    const dir = temp('keys');
    const { key } = testKey();
    writeFileSync(join(dir, 'keys.json'), JSON.stringify([key]));
    expect(trustedKeys(join(dir, 'keys.json')).map((k) => k.keyId)).toEqual(['fnloom-release-2026', key.keyId]);
  });
});

describe('tar', () => {
  it('packs and unpacks a folder, long names included', () => {
    const src = temp('tar-src');
    const long = 'a'.repeat(60);
    mkdirSync(join(src, long, long), { recursive: true });
    writeFileSync(join(src, long, long, 'file.txt'), 'deep');
    writeFileSync(join(src, 'run.sh'), '#!/bin/sh', { mode: 0o755 });
    const out = temp('tar-out');
    expect(unpackTarGz(packTarGz(src), out)).toBe(2);
    expect(readFileSync(join(out, long, long, 'file.txt'), 'utf8')).toBe('deep');
  });

  it('refuses entries outside the folder and links', () => {
    const header = (name: string, type: string): Buffer => {
      const block = Buffer.alloc(512);
      block.write(name, 0);
      block.write('0000644\0', 100);
      block.write('00000000000\0', 124);
      block.write(type, 156);
      return Buffer.concat([block, Buffer.alloc(1024)]);
    };
    expect(() => unpackTarGz(gzipSync(header('../evil.txt', '0')), temp('tar-bad'))).toThrow('outside');
    expect(() => unpackTarGz(gzipSync(header('link', '2')), temp('tar-link'))).toThrow('not allowed');
  });

  it('unpacks a file as a stream, by the same rules', async () => {
    const src = temp('tar-stream-src');
    const long = 'b'.repeat(70);
    mkdirSync(join(src, long, long), { recursive: true });
    writeFileSync(join(src, long, long, 'file.txt'), 'deep');
    writeFileSync(join(src, 'big.bin'), Buffer.alloc(3 * 1024 * 1024, 7));
    writeFileSync(join(src, 'empty.txt'), '');
    const archive = join(temp('tar-stream-file'), 'a.tar.gz');
    writeFileSync(archive, packTarGz(src));
    const out = temp('tar-stream-out');
    expect(await unpackTarGzFile(archive, out)).toBe(3);
    expect(readFileSync(join(out, long, long, 'file.txt'), 'utf8')).toBe('deep');
    expect(readFileSync(join(out, 'big.bin')).length).toBe(3 * 1024 * 1024);
    const evil = join(temp('tar-stream-evil'), 'e.tar.gz');
    const block = Buffer.alloc(512);
    block.write('../evil.txt', 0);
    block.write('0000644\0', 100);
    block.write('00000000000\0', 124);
    block.write('0', 156);
    writeFileSync(evil, gzipSync(Buffer.concat([block, Buffer.alloc(1024)])));
    await expect(unpackTarGzFile(evil, temp('tar-stream-bad'))).rejects.toThrow('outside');
    const bomb = join(temp('tar-stream-bomb'), 'b.tar.gz');
    writeFileSync(bomb, gzipSync(Buffer.alloc(8 * 1024 * 1024)));
    await expect(unpackTarGzFile(bomb, temp('tar-stream-bomb-out'), 1024 * 1024)).rejects.toThrow(/unpacks to more than 1 MB/);
  });

  it('refuses an archive that unpacks to more than its limit', () => {
    // 8 MB of zeros packs to a few KB
    const bomb = gzipSync(Buffer.alloc(8 * 1024 * 1024));
    expect(bomb.length).toBeLessThan(64 * 1024);
    expect(() => unpackTarGz(bomb, temp('tar-bomb'), 1024 * 1024)).toThrow(/unpacks to more than 1 MB/);
  });
});

describe('capability tokens', () => {
  it('mints with the shared control key and checks signature and expiry', () => {
    const data = temp('tokens');
    const { privateKey } = loadControlKey(data);
    expect(loadControlKey(data).publicKey.export({ type: 'spki', format: 'pem' })).toEqual(loadControlPublicKey(data).export({ type: 'spki', format: 'pem' }));
    const token = mintToken(privateKey, { update: 'u1', caps: ['read', 'backup'], iat: 1, exp: 100 });
    const ok = verifyToken(loadControlPublicKey(data), token, 50);
    expect(ok.ok && ok.claims.caps).toEqual(['read', 'backup']);
    expect(verifyToken(loadControlPublicKey(data), token, 100)).toEqual({ ok: false, why: 'the token has expired' });
    expect(verifyToken(loadControlKey(temp('other')).publicKey, token, 50).ok).toBe(false);
    expect(verifyToken(loadControlPublicKey(data), 'nope', 50)).toEqual({ ok: false, why: 'not a token' });
    const [body] = token.split('.');
    const forged = `${Buffer.from(JSON.stringify({ v: 1, update: 'u1', caps: ['db.write'], iat: 1, exp: 100 })).toString('base64url')}.${token.split('.')[1] ?? ''}`;
    expect(body).toBeDefined();
    expect(verifyToken(loadControlPublicKey(data), forged, 50).ok).toBe(false);
  });
});

describe('the control wire', () => {
  it('answers one JSON line per request, refusing what is not a request', async () => {
    const data = temp('wire');
    const server = await serveControl(controlAddress(data, 'test'), (request) => Promise.resolve(
      request.command === 'boom' ? { id: request.id, ok: false, error: { code: 'NO', message: 'refused' } } : { id: request.id, ok: true, result: { echo: request.args } },
    ));
    try {
      await expect(callControl(server.address, { id: '1', token: 't', command: 'echo', args: { a: 1 } })).resolves.toEqual({ echo: { a: 1 } });
      await expect(callControl(server.address, { id: '2', token: 't', command: 'boom' })).rejects.toThrow('refused');
      await expect(callControl(server.address, { id: '3', token: '', command: 'x' })).rejects.toBeInstanceOf(ControlError);
    } finally {
      await server.close();
    }
    await expect(callControl(server.address, { id: '4', token: 't', command: 'echo' }, 2_000)).rejects.toThrow();
    // no address (a hub that hasn't said where its control endpoint is), or one no socket can open: a rejection, never a throw
    await expect(callControl('', { id: '5', token: 't', command: 'echo' })).rejects.toMatchObject({ code: 'UNREACHABLE' });
    await expect(callControl('127.0.0.1:99999', { id: '6', token: 't', command: 'echo' }, 2_000)).rejects.toBeInstanceOf(ControlError);
    expect(controlAddress('/data', 'hub', 'win32')).toMatch(/^\\\\\.\\pipe\\fnloom-hub-/);
    expect(controlAddress('/d', 'hub', 'linux')).toMatch(/run[\\/]hub-.*\.sock$/);
    expect(controlAddress(`/${'x'.repeat(120)}`, 'hub', 'linux')).toContain('fnloom-hub-');
  });
});

/** A raw endpoint on `address` (a pipe or socket path, or `host:0` over TLS) that answers every line with `answer`. */
async function rawEndpoint(listen: (server: NetServer) => Promise<string>, make: (onSocket: (socket: NetSocket) => void) => NetServer, answer: (socket: NetSocket) => void): Promise<{ address: string; close: () => Promise<void> }> {
  const sockets = new Set<NetSocket>();
  const server = make((socket) => {
    sockets.add(socket);
    socket.on('error', () => undefined);
    socket.once('data', () => { answer(socket); });
  });
  const address = await listen(server);
  return { address, close: () => new Promise<void>((resolve) => { for (const socket of sockets) socket.destroy(); server.close(() => { resolve(); }); }) };
}

describe('the control clients', () => {
  /** What an endpoint might write back. */
  const answers: ReadonlyArray<[string, (socket: NetSocket) => void, string]> = [
    ['garbage', (socket) => { socket.write('garbage\n'); }, 'BAD_ANSWER'],
    ['JSON that is no control response', (socket) => { socket.write('{"hello":1}\n'); }, 'BAD_ANSWER'],
    ['a close without an answer', (socket) => { socket.end(); }, 'UNREACHABLE'],
  ];

  it('turn an answer that is not one, or no answer, into a refused call instead of a crash', async () => {
    const data = temp('wire-raw');
    for (const [what, answer, code] of answers) {
      const path = controlAddress(data, `raw-${String(answers.findIndex((one) => one[0] === what))}`);
      const endpoint = await rawEndpoint((server) => new Promise((resolve) => { server.listen(path, () => { resolve(path); }); }), (on) => createNetServer(on), answer);
      try {
        await expect(callControl(endpoint.address, { id: '1', token: 't', command: 'echo' }, 5_000), what).rejects.toMatchObject({ code });
      } finally {
        await endpoint.close();
      }
    }
  });

  it('read a whole answer sent a byte at a time, characters split across chunks too', async () => {
    const data = temp('wire-split');
    const path = controlAddress(data, 'split');
    const line = Buffer.from(`${JSON.stringify({ id: '1', ok: true, result: { word: 'café ☕' } })}\n`, 'utf8');
    const endpoint = await rawEndpoint((server) => new Promise((resolve) => { server.listen(path, () => { resolve(path); }); }), (on) => createNetServer(on), (socket) => {
      const send = (at: number): void => { if (at < line.length) { socket.write(line.subarray(at, at + 1), () => { setTimeout(() => { send(at + 1); }, 1); }); } };
      send(0);
    });
    try {
      await expect(callControl(endpoint.address, { id: '1', token: 't', command: 'echo' }, 10_000)).resolves.toEqual({ word: 'café ☕' });
    } finally {
      await endpoint.close();
    }
  });

  it('over TLS too: garbage from the control port is a refused call', async () => {
    const { createServer: createTlsServer } = await import('node:tls');
    const ca = makeAuthority('fnloom.test');
    const server = makeHubCertificate(ca, { ips: ['127.0.0.1'], names: ['localhost'] }, Date.now(), true);
    const client = makeHubCertificate(ca, { ips: [], names: ['precheck.fnloom.test'] }, Date.now(), true);
    const endpoint = await rawEndpoint(
      (tls) => new Promise((resolve) => { tls.listen(0, '127.0.0.1', () => { const bound = tls.address(); resolve(`127.0.0.1:${String(typeof bound === 'object' && bound !== null ? bound.port : 0)}`); }); }),
      (on) => createTlsServer({ cert: server.cert, key: server.key, ca: ca.cert, requestCert: true, rejectUnauthorized: true, minVersion: 'TLSv1.3' }, on),
      (socket) => { socket.write('not json at all\n'); },
    );
    try {
      await expect(callControlTls(endpoint.address, { ...client, ca: ca.cert }, { id: '1', token: 't', command: 'instance.health' }, 5_000)).rejects.toMatchObject({ code: 'BAD_ANSWER' });
    } finally {
      await endpoint.close();
    }
  });
});

/** A test feed in a folder: a channel index and manifests, signed with a test key. */
function feedFolder(versions: ReadonlyArray<{ version: string; artifacts?: ReleaseManifest['artifacts']; fromAtLeast?: string; destructive?: boolean }>, signer = testKey()): { base: string; key: TrustedKey; dir: string } {
  const dir = temp('feed');
  const write = (path: string, bytes: Buffer): void => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, bytes); writeFileSync(`${path}.sig`, signer.sign(bytes)); };
  for (const { version, artifacts = [], fromAtLeast = '0.0.1' } of versions) {
    const manifest = {
      format: 1, product: 'fnloom', version, channel: 'stable', date: '2026-12-04T00:00:00Z', keyId: signer.key.keyId, notes: { title: `fnloom ${version}` },
      update: { fromAtLeast, rolling: true, frontendRefresh: 'soft', apiEpoch: 1, apiAccepts: [1], schema: { epoch: 1, readsFrom: 1, minReader: 1 }, systems: { protocol: { min: 1, max: 2 } }, runtime: { nodeRange: '>=22' } },
      artifacts,
    };
    write(join(dir, 'releases', version, 'manifest.json'), Buffer.from(JSON.stringify(manifest)));
  }
  const latest = versions.at(-1)?.version ?? '0.0.1';
  const index = { format: 1, channel: 'stable', latest, versions: versions.map(({ version, fromAtLeast = '0.0.1', destructive = false }) => ({ version, date: '2026-12-04', fromAtLeast, rolling: true, frontendRefresh: 'soft', destructive, actions: 0, title: version })), generatedAt: '2026-12-04' };
  write(join(dir, 'channels', 'stable.json'), Buffer.from(JSON.stringify(index)));
  return { base: pathToFileURL(dir).href, key: signer.key, dir };
}

describe('the feed', () => {
  it('finds a newer version, verifying the index and every manifest on the path', async () => {
    const feed = feedFolder([{ version: '1.0.0' }, { version: '1.1.0' }, { version: '1.2.0-beta.1' }, { version: '1.2.0' }]);
    const result = await checkFeed({ baseUrl: feed.base, keys: [feed.key], version: '1.0.0', channel: 'stable', now: 1 });
    expect(result.found?.combined.versions).toEqual(['1.1.0', '1.2.0']);
    expect(result.found?.manifests[0]?.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect((await checkFeed({ baseUrl: feed.base, keys: [feed.key], version: '1.2.0', channel: 'stable', now: 1 })).found).toBeUndefined();
  });

  it('refuses an index with a bad signature, and never uses a manifest with one', async () => {
    const feed = feedFolder([{ version: '1.1.0' }]);
    await expect(checkFeed({ baseUrl: feed.base, keys: [testKey().key], version: '1.0.0', channel: 'stable', now: 1 })).rejects.toThrow("can't be trusted");
    writeFileSync(join(feed.dir, 'releases', '1.1.0', 'manifest.json.sig'), testKey().sign(Buffer.from('x')));
    const result = await checkFeed({ baseUrl: feed.base, keys: [feed.key], version: '1.0.0', channel: 'stable', now: 1 });
    expect(result.found).toBeUndefined();
    expect(result.unavailable).toEqual([{ version: '1.1.0', why: "its release notes can't be trusted: the signature is wrong" }]);
    expect(result.held).toBe("1.1.0 isn't available from the update folder right now, so this hub can't update past it yet.");
  });

  it('goes past an old release whose signature is missing, naming it, when nothing on the path needs it', async () => {
    const feed = feedFolder([{ version: '1.1.0' }, { version: '1.2.0' }, { version: '1.3.0' }]);
    rmSync(join(feed.dir, 'releases', '1.1.0', 'manifest.json.sig'));
    const result = await checkFeed({ baseUrl: feed.base, keys: [feed.key], version: '1.0.0', channel: 'stable', now: 1 });
    expect(result.unavailable).toEqual([{ version: '1.1.0', why: 'its signature is missing from the update folder' }]);
    expect(result.held).toBeUndefined();
    expect(result.found?.combined.to).toBe('1.3.0');
    expect(result.found?.combined.versions).toEqual(['1.2.0', '1.3.0']);
    expect(result.found?.manifests.map((m) => m.manifest.version)).toEqual(['1.2.0', '1.3.0']);
    expect(result.found?.combined.warnings.join(' ')).toContain("1.1.0's release notes couldn't be checked");
  });

  it('goes past a release signed by a key it does not trust, and never uses it', async () => {
    const feed = feedFolder([{ version: '1.1.0' }, { version: '1.2.0' }]);
    const manifest = readFileSync(join(feed.dir, 'releases', '1.2.0', 'manifest.json'));
    writeFileSync(join(feed.dir, 'releases', '1.1.0', 'manifest.json.sig'), testKey().sign(readFileSync(join(feed.dir, 'releases', '1.1.0', 'manifest.json'))));
    const result = await checkFeed({ baseUrl: feed.base, keys: [feed.key], version: '1.0.0', channel: 'stable', now: 1 });
    expect(result.unavailable.map((u) => u.version)).toEqual(['1.1.0']);
    expect(result.found?.combined.to).toBe('1.2.0');
    expect(result.found?.manifests.map((m) => m.bytes.equals(manifest))).toEqual([true]);
  });

  it('stops before a missing release the path needs, saying so, and offers the newest one before it', async () => {
    // 1.3.0 updates only from 1.2.0, the stepping stone, whose manifest is missing
    const feed = feedFolder([{ version: '1.1.0' }, { version: '1.2.0' }, { version: '1.3.0', fromAtLeast: '1.2.0' }]);
    rmSync(join(feed.dir, 'releases', '1.2.0', 'manifest.json'));
    const result = await checkFeed({ baseUrl: feed.base, keys: [feed.key], version: '1.0.0', channel: 'stable', now: 1 });
    expect(result.unavailable).toEqual([{ version: '1.2.0', why: 'its release notes are missing from the update folder' }]);
    expect(result.held).toBe("1.2.0 isn't available from the update folder right now, so this hub can't update past it yet.");
    expect(result.found?.combined.to).toBe('1.1.0');
    // already past what is reachable: nothing found, the reason kept
    const stuck = await checkFeed({ baseUrl: feed.base, keys: [feed.key], version: '1.1.0', channel: 'stable', now: 1 });
    expect(stuck.found).toBeUndefined();
    expect(stuck.held).toContain("1.2.0 isn't available");
  });

  it("doesn't go past a missing release that changes data, by the index's word", async () => {
    const feed = feedFolder([{ version: '1.1.0', destructive: true }, { version: '1.2.0' }]);
    rmSync(join(feed.dir, 'releases', '1.1.0', 'manifest.json'));
    const result = await checkFeed({ baseUrl: feed.base, keys: [feed.key], version: '1.0.0', channel: 'stable', now: 1 });
    expect(result.found).toBeUndefined();
    expect(result.held).toContain("1.1.0 isn't available");
  });

  it('says plainly when this hub is too old for every version, without failing the check', async () => {
    const feed = feedFolder([{ version: '1.1.0', fromAtLeast: '1.0.5' }]);
    const result = await checkFeed({ baseUrl: feed.base, keys: [feed.key], version: '0.0.0', channel: 'stable', now: 1 });
    expect(result.found).toBeUndefined();
    expect(result.held).toBe('fnloom 1.1.0 needs 1.0.5 or later, and no version on the way can take this hub (0.0.0) there.');
  });

  it('names a whole check failure in a few words, never the address', () => {
    expect(checkProblem(new FeedFileError('https://fnloom.com/updates/v1/channels/stable.json.sig', 404), 'https://fnloom.com/updates/v1')).toBe('the signature of the list of versions is missing from fnloom.com');
    expect(checkProblem(new FeedFileError('https://fnloom.com/updates/v1/channels/stable.json', 503), 'https://fnloom.com/updates/v1')).toBe('fnloom.com answered 503 for the list of versions');
  });

  it('remembers revoked keys and the newest list, refusing an older one served later', async () => {
    const signer = testKey();
    const feed = feedFolder([{ version: '1.1.0' }], signer);
    const indexFile = join(feed.dir, 'channels', 'stable.json');
    const index = z.record(z.string(), z.unknown()).parse(JSON.parse(readFileSync(indexFile, 'utf8')));
    const rewrite = (change: Record<string, unknown>): void => {
      const bytes = Buffer.from(JSON.stringify({ ...index, ...change }));
      writeFileSync(indexFile, bytes);
      writeFileSync(`${indexFile}.sig`, signer.sign(bytes));
    };
    // a newer list revokes an old key and names 1.1.0
    rewrite({ generatedAt: '2026-12-05T00:00:00Z', revokedKeys: ['old-key'] });
    const first = await checkFeed({ baseUrl: feed.base, keys: [feed.key], version: '1.0.0', channel: 'stable', now: 1 });
    expect(first.seen).toEqual({ revokedKeys: ['old-key'], generatedAt: '2026-12-05T00:00:00Z', latest: '1.1.0' });
    // a list from before (a replay) is refused, even signed
    rewrite({ generatedAt: '2026-12-01T00:00:00Z', revokedKeys: [] });
    await expect(checkFeed({ baseUrl: feed.base, keys: [feed.key], version: '1.0.0', channel: 'stable', now: 1, seen: first.seen })).rejects.toThrow('older than one');
    // a list whose newest version went down is refused too
    rewrite({ generatedAt: '2026-12-06T00:00:00Z', latest: '1.0.5', revokedKeys: [] });
    await expect(checkFeed({ baseUrl: feed.base, keys: [feed.key], version: '1.0.0', channel: 'stable', now: 1, seen: first.seen })).rejects.toThrow('older than one');
    // a later list that leaves the revocation out doesn't bring the key back
    rewrite({ generatedAt: '2026-12-07T00:00:00Z', revokedKeys: [] });
    const later = await checkFeed({ baseUrl: feed.base, keys: [feed.key], version: '1.0.0', channel: 'stable', now: 1, seen: first.seen });
    expect(later.seen.revokedKeys).toEqual(['old-key']);
    // and signing with a key once revoked stays refused
    await expect(checkFeed({ baseUrl: feed.base, keys: [feed.key], version: '1.0.0', channel: 'stable', now: 1, seen: { ...first.seen, revokedKeys: [signer.key.keyId] } })).rejects.toThrow("can't be trusted");
  });

  it('fetches over http with a plain user agent and says what failed', async () => {
    const seen: string[] = [];
    const fetcher = (url: string, init: { headers: Record<string, string> }): Promise<Response> => { seen.push(init.headers['user-agent'] ?? ''); return Promise.resolve(new Response('', { status: url.endsWith('.json') ? 500 : 200 })); };
    await expect(checkFeed({ baseUrl: 'https://example.test/updates/v1/', keys: [], version: '1.0.0', channel: 'stable', now: 1, fetch: fetcher })).rejects.toThrow('answered 500');
    expect(seen).toEqual(['fnloom-hub/1.0.0']);
  });
});

describe('staging a runtime', () => {
  const bundle = (version: string): Buffer => {
    const dir = temp('bundle');
    writeFileSync(join(dir, 'runtime.json'), JSON.stringify({ format: 1, version, hub: ['{root}/hub.mjs'], node: 'bin/node', web: 'web', env: { A: '1' } }));
    writeFileSync(join(dir, 'hub.mjs'), '');
    return packTarGz(dir);
  };
  const artifactOf = (bytes: Buffer, url: string) => ({
    id: 'runtime-x', name: 'r.tar.gz', url, mirrors: [], size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'), sha512: createHash('sha512').update(bytes).digest('base64'),
  });

  it('downloads, checks, unpacks and marks a runtime verified, and resolves how to start it', async () => {
    const data = temp('stage');
    const bytes = bundle('2.0.0');
    const file = join(temp('dl'), 'r.tar.gz');
    writeFileSync(file, bytes);
    const path = await stageRuntime({ data, version: '2.0.0', artifact: artifactOf(bytes, pathToFileURL(file).href), manifestSha256: 'm', hubVersion: '1.0.0' });
    expect(isVerified(path, 'm')).toBe(true);
    expect(isVerified(path, 'other')).toBe(false);
    // already staged: used as it is
    expect(await stageRuntime({ data, version: '2.0.0', artifact: artifactOf(bytes, 'file:///nowhere'), manifestSha256: 'm', hubVersion: '1.0.0' })).toBe(path);
    const launch = runtimeLaunch(path);
    expect(launch.args).toEqual([`${path}/hub.mjs`]);
    expect(launch.node).toBe(join(path, 'bin', 'node'));
    expect(launch.env).toEqual({ A: '1' });
    writeCurrent(data, { version: '2.0.0', path, manifestSha256: 'm', since: 1 });
    expect(readCurrent(data)?.version).toBe('2.0.0');
    expect(readCurrent(temp('none'))).toBeUndefined();
  });

  it('refuses a damaged download, a bundle for another version, and leaves nothing behind', async () => {
    const data = temp('stage-bad');
    const bytes = bundle('2.0.0');
    const file = join(temp('dl'), 'r.tar.gz');
    writeFileSync(file, bytes);
    const artifact = artifactOf(bytes, pathToFileURL(file).href);
    await expect(stageRuntime({ data, version: '2.0.0', artifact: { ...artifact, sha512: 'wrong', size: undefined }, manifestSha256: 'm', hubVersion: '1' })).rejects.toThrow('damaged');
    await expect(stageRuntime({ data, version: '3.0.0', artifact, manifestSha256: 'm', hubVersion: '1' })).rejects.toThrow('is for 2.0.0');
    expect(existsSync(join(data, 'runtimes', '3.0.0'))).toBe(false);
    // an artifact name is a plain file name, never a path out of the downloads folder
    for (const name of ['../escape.tar.gz', 'a/b.tar.gz', 'C:\\x.tar.gz', 'ghcr.io/fnloom/fnloom:1']) {
      await expect(stageRuntime({ data, version: '2.0.0', artifact: { ...artifact, name }, manifestSha256: 'n', hubVersion: '1' })).rejects.toThrow('plain file name');
    }
    expect(existsSync(join(data, 'updates', 'escape.tar.gz.part'))).toBe(false);
    expect(damage(bytes, { ...artifact, sha512: undefined, sha256: undefined })).toContain('no hash');
    expect(damage(bytes, { ...artifact, size: 1 })).toContain('size');
    expect(damage(bytes, { ...artifact, sha512: undefined, sha256: 'x' })).toContain('checksum');
  });
});
