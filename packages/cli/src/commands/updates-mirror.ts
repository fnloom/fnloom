/**
 * `fnloom updates mirror --to <folder> [--channel stable|beta] [--platforms linux-x64,win32-x64] [--since <version>]
 * [--from <url>]`: copy fnloom's update files into a folder with the same layout as fnloom.com's update site, for an
 * internal web server or a folder hubs read (`FNLOOM_UPDATES_URL=file:///…`), so hubs that may not reach the internet
 * still update. Every file is checked before it is written: the channel index and each manifest against the release
 * keys (the bytes are copied unchanged, so their signatures stay valid), each artifact against the hashes in its
 * manifest. Copied: the channel index, each version's manifest, its installer and checker, and the runtime bundles of
 * the platforms named (default: this computer's). Hubs find the artifacts at `releases/<version>/<name>` first.
 *
 * `--cosign-key <private key PEM file> --cosign-id <key id>`: the organization co-signs what it copied after its own
 * review (`<file>.cosig` beside the index and each manifest), for hubs whose update policy requires that key.
 */
import { createPrivateKey, sign } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ChannelIndex, compareVersions, artifactFileName } from '@fnloom/core';
import { CoSignatures, downloadVerified, fetchBytes, fetchManifest, signedByAny, trustedKeys } from '@fnloom/hub/updates';
import { z } from 'zod';
import { command } from '../command.ts';

/** Which artifacts a mirror keeps for some platforms: the installer, the checker, and those platforms' runtimes. */
export function mirroredArtifact(id: string, platforms: readonly string[]): boolean {
  if (id === 'updater' || id === 'checker') return true;
  return id.startsWith('runtime-') && platforms.includes(id.slice('runtime-'.length));
}

export const updatesMirrorCommand = command({
  path: ['updates', 'mirror'],
  summary: 'Copy fnloom’s update files (checked against the release keys) into a folder hubs can update from.',
  usage: '--to <folder> [--channel stable|beta] [--platforms linux-x64,win32-x64] [--since <version>] [--from <url>]',
  args: z.object({
    positionals: z.array(z.string()).max(0),
    values: z.object({
      to: z.string().min(1), channel: z.enum(['stable', 'beta']).default('stable'), platforms: z.string().optional(), since: z.string().optional(), from: z.string().optional(),
      'cosign-key': z.string().optional(), 'cosign-id': z.string().optional(),
    }),
  }),
  async run({ values }, io) {
    const base = (values.from ?? io.env['FNLOOM_UPDATES_URL'] ?? 'https://fnloom.com/updates/v1').replace(/\/+$/, '');
    const keys = trustedKeys(io.env['FNLOOM_UPDATES_KEYS'] ?? '');
    const out = resolve(io.cwd, values.to);
    const platforms = (values.platforms ?? `${process.platform}-${process.arch}`).split(',').map((p) => p.trim()).filter((p) => p !== '');
    const options = { baseUrl: base, keys, version: 'mirror', channel: values.channel, now: Date.now() };
    const keyFile = values['cosign-key'];
    const keyId = values['cosign-id'];
    if ((keyFile === undefined) !== (keyId === undefined)) { io.out.warn('--cosign-key and --cosign-id go together'); return 1; }
    const signer = keyFile === undefined ? undefined : createPrivateKey(readFileSync(resolve(io.cwd, keyFile), 'utf8'));
    /** Add the organization's co-signature beside a copied file (keeping any others). */
    const cosign = (file: string, content: Buffer): void => {
      if (signer === undefined || keyId === undefined) return;
      const others = existsSync(`${file}.cosig`) ? CoSignatures.parse(JSON.parse(readFileSync(`${file}.cosig`, 'utf8'))).filter((one) => one.keyId !== keyId) : [];
      writeFileSync(`${file}.cosig`, `${JSON.stringify([...others, { keyId, signature: sign(null, content, signer).toString('base64') }])}\n`);
    };
    const indexUrl = `${base}/channels/${values.channel}.json`;
    const bytes = await fetchBytes(indexUrl, options);
    const signature = (await fetchBytes(`${indexUrl}.sig`, options)).toString('utf8');
    const index = ChannelIndex.parse(JSON.parse(bytes.toString('utf8')));
    if (signedByAny(bytes, signature, keys, { revoked: index.revokedKeys, now: options.now }) === undefined) {
      io.out.warn('the list of versions isn’t signed by a key you trust: nothing was copied');
      return 1;
    }
    const versions = index.versions.map((v) => v.version).filter((v) => values.since === undefined || compareVersions(v, values.since) >= 0);
    for (const version of versions) {
      const verified = await fetchManifest(version, options, index.revokedKeys);
      const dir = join(out, 'releases', version);
      mkdirSync(dir, { recursive: true });
      for (const artifact of verified.manifest.artifacts.filter((a) => mirroredArtifact(a.id, platforms))) {
        await downloadVerified(artifact, join(dir, artifactFileName(artifact)), { version: 'mirror' });
        io.out.line(`${version}: ${artifact.name}`);
      }
      // the manifest last, so a hub never finds a version whose files aren't there yet
      writeFileSync(join(dir, 'manifest.json'), verified.bytes);
      writeFileSync(join(dir, 'manifest.json.sig'), verified.signature);
      cosign(join(dir, 'manifest.json'), verified.bytes);
    }
    mkdirSync(join(out, 'channels'), { recursive: true });
    writeFileSync(join(out, 'channels', `${values.channel}.json`), bytes);
    writeFileSync(join(out, 'channels', `${values.channel}.json.sig`), signature);
    cosign(join(out, 'channels', `${values.channel}.json`), bytes);
    io.out.line(`mirrored ${String(versions.length)} version${versions.length === 1 ? '' : 's'} of the ${values.channel} channel into ${out}`);
    return 0;
  },
});
