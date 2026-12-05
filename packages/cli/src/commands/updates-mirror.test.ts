import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { checkFeed } from '@fnloom/hub/updates';
import { testIo } from '../testing.ts';
import { mirroredArtifact, updatesMirrorCommand } from './updates-mirror.ts';

const pair = generateKeyPairSync('ed25519');
const hashes = (bytes: Buffer) => ({ size: bytes.length, sha512: createHash('sha512').update(bytes).digest('base64') });
const signed = (path: string, bytes: Buffer, good = true): void => {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, bytes);
  writeFileSync(`${path}.sig`, sign(null, good ? bytes : Buffer.from('other'), pair.privateKey).toString('base64'));
};

/** A feed with one version: an installer, a checker and two runtimes. */
function feed(goodIndex = true): { url: string; keys: string } {
  const dir = mkdtempSync(join(tmpdir(), 'fnloom-mirror-feed-'));
  const file = (name: string, body: string) => { const bytes = Buffer.from(body); writeFileSync(join(dir, name), bytes); return { name, url: pathToFileURL(join(dir, name)).href, mirrors: [], ...hashes(bytes) }; };
  const artifacts = [
    { id: 'updater', ...file('updater.mjs', 'export {};') },
    { id: 'checker', ...file('check.mjs', 'export {};') },
    { id: 'runtime-linux-x64', ...file('rt-linux.tar.gz', 'linux') },
    { id: 'runtime-win32-x64', ...file('rt-win.tar.gz', 'windows') },
  ];
  const manifest = {
    format: 1, product: 'fnloom', version: '1.1.0', channel: 'stable', date: 'x', keyId: 'mirror-test', notes: { title: 'New' },
    update: { fromAtLeast: '1.0.0', rolling: true, frontendRefresh: 'soft', apiEpoch: 1, apiAccepts: [1], schema: { epoch: 1, readsFrom: 0, minReader: 1 }, systems: { protocol: { min: 1, max: 2 } }, runtime: { nodeRange: '>=22' } },
    artifacts,
  };
  signed(join(dir, 'releases', '1.1.0', 'manifest.json'), Buffer.from(JSON.stringify(manifest)));
  const index = { format: 1, channel: 'stable', latest: '1.1.0', versions: [{ version: '1.1.0', date: 'x', fromAtLeast: '1.0.0', rolling: true, frontendRefresh: 'soft', destructive: false, actions: 0, title: 'New' }], generatedAt: 'x' };
  signed(join(dir, 'channels', 'stable.json'), Buffer.from(JSON.stringify(index)), goodIndex);
  const keys = join(dir, 'keys.json');
  writeFileSync(keys, JSON.stringify([{ keyId: 'mirror-test', publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString() }]));
  return { url: pathToFileURL(dir).href, keys };
}

describe('fnloom updates mirror', () => {
  it('keeps the installer, the checker and the runtimes of the platforms asked for', () => {
    expect(mirroredArtifact('updater', [])).toBe(true);
    expect(mirroredArtifact('runtime-linux-x64', ['linux-x64'])).toBe(true);
    expect(mirroredArtifact('runtime-win32-x64', ['linux-x64'])).toBe(false);
    expect(mirroredArtifact('npm', ['linux-x64'])).toBe(false);
  });

  it('copies a checked channel into the update site layout, byte for byte', async () => {
    const { url, keys } = feed();
    const to = mkdtempSync(join(tmpdir(), 'fnloom-mirror-out-'));
    const io = testIo({ env: { FNLOOM_UPDATES_KEYS: keys } });
    const code = await updatesMirrorCommand.run({ positionals: [], values: { to, channel: 'stable', platforms: 'linux-x64', from: url } }, io);
    expect(code).toBe(0);
    expect(readFileSync(join(to, 'releases', '1.1.0', 'rt-linux.tar.gz'), 'utf8')).toBe('linux');
    expect(existsSync(join(to, 'releases', '1.1.0', 'rt-win.tar.gz'))).toBe(false);
    expect(existsSync(join(to, 'releases', '1.1.0', 'check.mjs'))).toBe(true);
    expect(existsSync(join(to, 'releases', '1.1.0', 'manifest.json.sig'))).toBe(true);
    expect(existsSync(join(to, 'channels', 'stable.json.sig'))).toBe(true);
  });

  it("co-signs what it copies with the organization's key, which a hub that requires it then accepts", async () => {
    const { url, keys } = feed();
    const org = generateKeyPairSync('ed25519');
    const dir = mkdtempSync(join(tmpdir(), 'fnloom-mirror-org-'));
    writeFileSync(join(dir, 'org.pem'), org.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
    const to = join(dir, 'mirror');
    const io = testIo({ env: { FNLOOM_UPDATES_KEYS: keys } });
    expect(await updatesMirrorCommand.run({ positionals: [], values: { to, channel: 'stable', from: url, 'cosign-key': join(dir, 'org.pem'), 'cosign-id': 'acme' } }, io)).toBe(0);
    const trusted = [...z.array(z.object({ keyId: z.string(), publicKey: z.string() })).parse(JSON.parse(readFileSync(keys, 'utf8'))), { keyId: 'acme', publicKey: org.publicKey.export({ type: 'spki', format: 'pem' }).toString() }];
    const options = { baseUrl: pathToFileURL(to).href, keys: trusted, version: '1.0.0', channel: 'stable' as const, now: Date.now(), cosign: ['acme'] };
    expect((await checkFeed(options)).found?.combined.to).toBe('1.1.0');
    await expect(checkFeed({ ...options, baseUrl: url })).rejects.toThrow('approved by your organization');
    await expect(checkFeed({ ...options, cosign: ['other'] })).rejects.toThrow('approved by your organization');
  });

  it('copies nothing from a list of versions it can’t trust', async () => {
    const { url, keys } = feed(false);
    const to = mkdtempSync(join(tmpdir(), 'fnloom-mirror-bad-'));
    const io = testIo({ env: { FNLOOM_UPDATES_KEYS: keys } });
    expect(await updatesMirrorCommand.run({ positionals: [], values: { to, channel: 'stable', from: url } }, io)).toBe(1);
    expect(existsSync(join(to, 'channels'))).toBe(false);
  });
});
