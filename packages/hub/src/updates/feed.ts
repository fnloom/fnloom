/**
 * Finding updates: the channel index and the manifests on the path from this version, each verified against the
 * release keys this hub trusts (`keys.ts`), combined by the hub itself (`combinePath`). The check sends nothing about
 * the hub: it fetches public files with `User-Agent: fnloom-hub/<version>`. A base URL may be `file://` (a mirror in a
 * folder).
 *
 * What a hub has seen is sticky (`FeedSeen`, kept by the caller): a key once revoked stays revoked even when a later
 * (or replayed) index leaves it out, and an index older than the newest one seen (by `generatedAt` or `latest`) is
 * refused, so a mirror or a man in the middle can't serve a signed but stale list to hide a newer version or a
 * revocation.
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { ChannelIndex, combinePath, compareVersions, ReleaseManifest, type CombinedUpdate, type ReleaseChannel } from '@fnloom/core';
import { z } from 'zod';
import { signatureProblem, signedByAny, type TrustedKey } from './keys.ts';

/** How to fetch a URL (tests give their own). */
export type Fetcher = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<Response>;

/** What a check is made with. */
export interface FeedOptions {
  readonly baseUrl: string;
  readonly keys: readonly TrustedKey[];
  readonly version: string;
  readonly channel: ReleaseChannel;
  readonly now: number;
  readonly fetch?: Fetcher;
  readonly timeout?: number;
  /** What earlier checks of this channel saw (sticky revocations, the newest index). */
  readonly seen?: FeedSeen;
  /**
   * An organization's own signatures required as well as fnloom's: the index and each manifest must also carry a
   * co-signature (`<file>.cosig`) by one of these keys (found in `keys`), which the organization adds after its review.
   */
  readonly cosign?: readonly string[];
}

/** A file's co-signatures (`<file>.cosig`): each key's base64 Ed25519 signature over the file's exact bytes. */
export const CoSignatures = z.array(z.object({ keyId: z.string().min(1), signature: z.string().min(1) }));

/** Why a file lacks the co-signature an organization requires, or undefined (none required, or one is good). */
export async function cosignProblem(url: string, bytes: Buffer, options: FeedOptions): Promise<string | undefined> {
  const required = options.cosign ?? [];
  if (required.length === 0) return undefined;
  let list: z.infer<typeof CoSignatures>;
  try {
    list = CoSignatures.parse(JSON.parse((await fetchBytes(`${url}.cosig`, options)).toString('utf8')));
  } catch {
    return 'it has no co-signature from your organization';
  }
  const good = list.some((one) => required.includes(one.keyId) && signatureProblem(bytes, one.signature, one.keyId, options.keys, { now: options.now }) === undefined);
  return good ? undefined : "its co-signature isn't from a key your organization requires";
}

/** What a hub remembers of a channel's index between checks. */
export const FeedSeen = z.object({
  revokedKeys: z.array(z.string()).default([]),
  generatedAt: z.string().optional(),
  latest: z.string().optional(),
});
export type FeedSeen = z.infer<typeof FeedSeen>;

/** A verified manifest with its exact bytes. */
export interface VerifiedManifest {
  readonly manifest: ReleaseManifest;
  readonly bytes: Buffer;
  readonly signature: string;
  readonly sha256: string;
}

/** What a check found. */
export interface FeedResult {
  readonly index: ChannelIndex;
  /** What to remember for the next check. */
  readonly seen: FeedSeen;
  /** Absent: this hub is up to date. */
  readonly found?: { readonly combined: CombinedUpdate; readonly manifests: readonly VerifiedManifest[] };
}

/** A file's bytes from the feed. */
export async function fetchBytes(url: string, options: Pick<FeedOptions, 'fetch' | 'timeout' | 'version'>): Promise<Buffer> {
  if (url.startsWith('file:')) return readFile(fileURLToPath(url));
  const fetcher: Fetcher = options.fetch ?? ((u, init) => fetch(u, init));
  const response = await fetcher(url, { headers: { 'user-agent': `fnloom-hub/${options.version}` }, signal: AbortSignal.timeout(options.timeout ?? 30_000) });
  if (!response.ok) throw new Error(`${url} answered ${String(response.status)}`);
  return Buffer.from(await response.arrayBuffer());
}

/** Fetch and verify one version's manifest. */
export async function fetchManifest(version: string, options: FeedOptions, revoked: readonly string[] = []): Promise<VerifiedManifest> {
  const url = `${options.baseUrl.replace(/\/$/, '')}/releases/${version}/manifest.json`;
  const bytes = await fetchBytes(url, options);
  const signature = (await fetchBytes(`${url}.sig`, options)).toString('utf8');
  const manifest = ReleaseManifest.parse(JSON.parse(bytes.toString('utf8')));
  const problem = signatureProblem(bytes, signature, manifest.keyId, options.keys, { revoked, now: options.now });
  if (problem !== undefined) throw new Error(`fnloom ${version}'s release notes can't be trusted: ${problem}`);
  if (manifest.version !== version) throw new Error(`the release notes for ${version} are for ${manifest.version}`);
  const cosigned = await cosignProblem(url, bytes, options);
  if (cosigned !== undefined) throw new Error(`fnloom ${version}'s release notes aren't approved by your organization: ${cosigned}`);
  return { manifest, bytes, signature, sha256: createHash('sha256').update(bytes).digest('hex') };
}

/** Check the channel for a newer version and, when there is one, verify and combine the manifests on the path. */
export async function checkFeed(options: FeedOptions): Promise<FeedResult> {
  const base = options.baseUrl.replace(/\/$/, '');
  const url = `${base}/channels/${options.channel}.json`;
  const bytes = await fetchBytes(url, options);
  const signature = (await fetchBytes(`${url}.sig`, options)).toString('utf8');
  const index = ChannelIndex.parse(JSON.parse(bytes.toString('utf8')));
  const before = options.seen;
  const revoked = [...new Set([...(before?.revokedKeys ?? []), ...index.revokedKeys])];
  if (signedByAny(bytes, signature, options.keys, { revoked, now: options.now }) === undefined) {
    throw new Error('the list of versions can\'t be trusted: its signature is not from a key this hub trusts');
  }
  // when both times read as dates: an older one is a replay; a lower latest is one too
  const now = Date.parse(index.generatedAt);
  const then = before?.generatedAt === undefined ? Number.NaN : Date.parse(before.generatedAt);
  const older = (!Number.isNaN(now) && !Number.isNaN(then) && now < then) || (before?.latest !== undefined && compareVersions(index.latest, before.latest) < 0);
  const cosigned = await cosignProblem(url, bytes, options);
  if (cosigned !== undefined) throw new Error(`the list of versions isn't approved by your organization: ${cosigned}`);
  if (older) throw new Error('the list of versions is older than one this hub has already seen, so it isn\'t used');
  const seen: FeedSeen = { revokedKeys: revoked, generatedAt: index.generatedAt, latest: index.latest };
  if (compareVersions(index.latest, options.version) <= 0) return { index, seen };
  const versions = index.versions.map((v) => v.version)
    .filter((v) => compareVersions(v, options.version) > 0 && compareVersions(v, index.latest) <= 0)
    .filter((v) => options.channel === 'beta' || !v.includes('-'));
  const manifests: VerifiedManifest[] = [];
  for (const version of versions) manifests.push(await fetchManifest(version, options, revoked));
  const combined = combinePath({ from: options.version, to: index.latest, manifests: manifests.map((m) => m.manifest) });
  return { index, seen, found: { combined, manifests } };
}
