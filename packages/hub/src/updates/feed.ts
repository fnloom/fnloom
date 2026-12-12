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
 *
 * One release on the path that can't be read (its manifest or signature missing, or a signature that doesn't check out)
 * doesn't fail the check: it is left out and named (`unavailable`), and the newest version reachable without it is
 * offered. It is never installed or trusted. When the path needs it (a stepping stone, or the index says it changes data
 * or asks for something to be done), the versions past it wait (`held` says why) until the feed has it.
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { ChannelIndex, combinePath, compareVersions, REFRESH_RANK, ReleaseManifest, steppingStonesOf, type ChannelVersion, type CombinedUpdate, type FrontendRefresh, type ReleaseChannel } from '@fnloom/core';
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

/** A release on the path that couldn't be used, and why (short, for Settings › Updates). */
export interface UnavailableRelease {
  readonly version: string;
  readonly why: string;
}

/** What a check found. */
export interface FeedResult {
  readonly index: ChannelIndex;
  /** What to remember for the next check. */
  readonly seen: FeedSeen;
  /** Absent: this hub is up to date, or can't reach any newer version yet (`held`). */
  readonly found?: { readonly combined: CombinedUpdate; readonly manifests: readonly VerifiedManifest[] };
  /** Releases on the path left out because they couldn't be read or verified. */
  readonly unavailable: readonly UnavailableRelease[];
  /** Why this hub can't update past a version yet (when a newer one than `found`, or any, is out of reach). */
  readonly held?: string;
}

/** A feed file that wasn't served: the server answered an error, or a mirror folder lacks it (404). */
export class FeedFileError extends Error {
  readonly url: string;
  readonly status: number;
  constructor(url: string, status: number) {
    super(`${url} answered ${String(status)}`);
    this.url = url;
    this.status = status;
  }
}

/** One release's manifest couldn't be used; `why` is the short reason shown on the page. */
export class ReleaseUnavailable extends Error {
  readonly version: string;
  readonly why: string;
  constructor(version: string, why: string, message: string) {
    super(message);
    this.version = version;
    this.why = why;
  }
}

/** Where a feed is, as a person would name it (`fnloom.com`, or `the update folder` for a mirror in a folder). */
export function feedSource(baseUrl: string): string {
  if (baseUrl.startsWith('file:')) return 'the update folder';
  try { return new URL(baseUrl).host; } catch { return 'the update server'; }
}

/** A file's bytes from the feed. */
export async function fetchBytes(url: string, options: Pick<FeedOptions, 'fetch' | 'timeout' | 'version'>): Promise<Buffer> {
  if (url.startsWith('file:')) {
    try {
      return await readFile(fileURLToPath(url));
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') throw new FeedFileError(url, 404);
      throw error;
    }
  }
  const fetcher: Fetcher = options.fetch ?? ((u, init) => fetch(u, init));
  const response = await fetcher(url, { headers: { 'user-agent': `fnloom-hub/${options.version}` }, signal: AbortSignal.timeout(options.timeout ?? 30_000) });
  if (!response.ok) throw new FeedFileError(url, response.status);
  return Buffer.from(await response.arrayBuffer());
}

/** A feed file that wasn't served, in a few words: what is missing where, or what the server answered. */
function missingFile(error: FeedFileError, what: string, source: string, are = false): string {
  return error.status === 404 ? `${what} ${are ? 'are' : 'is'} missing from ${source}` : `${source} answered ${String(error.status)} for ${what}`;
}

/** Fetch and verify one version's manifest; any failure is a `ReleaseUnavailable` (with its short reason). */
export async function fetchManifest(version: string, options: FeedOptions, revoked: readonly string[] = []): Promise<VerifiedManifest> {
  const url = `${options.baseUrl.replace(/\/$/, '')}/releases/${version}/manifest.json`;
  const source = feedSource(options.baseUrl);
  const fail = (why: string, message: string = `fnloom ${version}: ${why}`): never => { throw new ReleaseUnavailable(version, why, message); };
  const get = async (file: string, what: string, are = false): Promise<Buffer> => {
    try {
      return await fetchBytes(file, options);
    } catch (error) {
      if (error instanceof FeedFileError) return fail(missingFile(error, what, source, are), `fnloom ${version}: ${error.message}`);
      return fail(`${source} couldn't be reached`, `fnloom ${version}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const bytes = await get(url, 'its release notes', true);
  const signature = (await get(`${url}.sig`, 'its signature')).toString('utf8');
  let manifest: ReleaseManifest;
  try {
    manifest = ReleaseManifest.parse(JSON.parse(bytes.toString('utf8')));
  } catch {
    return fail("its release notes can't be read");
  }
  const problem = signatureProblem(bytes, signature, manifest.keyId, options.keys, { revoked, now: options.now });
  if (problem !== undefined) fail(`its release notes can't be trusted: ${problem}`, `fnloom ${version}'s release notes can't be trusted: ${problem}`);
  if (manifest.version !== version) fail(`its release notes are for ${manifest.version}`, `the release notes for ${version} are for ${manifest.version}`);
  const cosigned = await cosignProblem(url, bytes, options);
  if (cosigned !== undefined) fail(`its release notes aren't approved by your organization: ${cosigned}`, `fnloom ${version}'s release notes aren't approved by your organization: ${cosigned}`);
  return { manifest, bytes, signature, sha256: createHash('sha256').update(bytes).digest('hex') };
}

/** Why a whole check failed, in a few words (a file the feed didn't serve is named, not shown as its address). */
export function checkProblem(error: unknown, baseUrl: string): string {
  if (error instanceof FeedFileError) {
    const what = error.url.endsWith('.sig') ? 'the signature of the list of versions' : 'the list of versions';
    return missingFile(error, what, feedSource(baseUrl));
  }
  return error instanceof Error ? error.message : String(error);
}

/**
 * The newest version reachable from `from` with the manifests that verified, and why a newer one isn't (`held`). A
 * release that couldn't be read may be gone past only when the channel index (signed) says it is no stepping stone
 * and changes no data and asks nothing: its rolling and refresh then still count, from the index, and the update
 * names it among its warnings.
 */
export function reachable(from: string, index: ChannelIndex, manifests: readonly VerifiedManifest[], unavailable: readonly UnavailableRelease[], source: string): { found?: { combined: CombinedUpdate; manifests: VerifiedManifest[] }; held?: string } {
  const entries = new Map<string, ChannelVersion>(index.versions.map((v) => [v.version, v]));
  const missing = new Map(unavailable.map((u) => [u.version, u]));
  const notAvailable = (version: string): string => `${version} isn't available from ${source} right now, so this hub can't update past it yet.`;
  const targets = manifests.map((m) => m.manifest.version).sort((a, b) => compareVersions(b, a));
  let held: string | undefined;
  for (const to of targets) {
    const usable = manifests.filter((m) => compareVersions(m.manifest.version, to) <= 0);
    const crossed = [...missing.keys()].filter((v) => compareVersions(v, to) < 0).sort(compareVersions);
    // the stepping stones over the whole path, a missing release standing in with its index entry
    const steps = [
      ...usable.map((m) => ({ version: m.manifest.version, fromAtLeast: m.manifest.update.fromAtLeast })),
      ...crossed.map((v) => ({ version: v, fromAtLeast: entries.get(v)?.fromAtLeast ?? v })),
    ].sort((a, b) => compareVersions(a.version, b.version));
    let stones: string[];
    try {
      stones = steppingStonesOf(from, steps);
    } catch {
      held ??= `fnloom ${to} needs ${steps.at(-1)?.fromAtLeast ?? to} or later, and no version on the way can take this hub (${from}) there.`;
      continue;
    }
    const needed = crossed.find((v) => {
      const entry = entries.get(v);
      return stones.includes(v) || entry === undefined || entry.destructive || entry.actions > 0;
    });
    if (needed !== undefined) {
      held ??= notAvailable(needed);
      continue;
    }
    const combined = combinePath({ from, to, manifests: usable.map((m) => m.manifest) });
    if (crossed.length === 0) return { found: { combined, manifests: usable }, ...(held === undefined ? {} : { held }) };
    const skipped = crossed.map((v) => entries.get(v)).filter((e): e is ChannelVersion => e !== undefined);
    const adjusted: CombinedUpdate = {
      ...combined,
      rolling: combined.rolling && skipped.every((e) => e.rolling),
      rollingWhy: [...combined.rollingWhy, ...skipped.filter((e) => !e.rolling).map((e) => ({ version: e.version, why: "This version can't run beside the one before it." }))],
      frontendRefresh: skipped.reduce<FrontendRefresh>((worst, e) => (REFRESH_RANK[e.frontendRefresh] > REFRESH_RANK[worst] ? e.frontendRefresh : worst), combined.frontendRefresh),
      warnings: [...combined.warnings, ...crossed.map((v) => `${v}'s release notes couldn't be checked (${missing.get(v)?.why ?? 'unavailable'}), so they aren't shown; this update goes past it.`)],
    };
    return { found: { combined: adjusted, manifests: usable }, ...(held === undefined ? {} : { held }) };
  }
  if (held === undefined && missing.size > 0) {
    const versions = [...missing.keys()].sort(compareVersions);
    held = versions.length === 1 ? notAvailable(versions[0] ?? '') : `Newer versions (${versions.join(', ')}) aren't available from ${source} right now, so this hub can't update yet.`;
  }
  return held === undefined ? {} : { held };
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
  if (compareVersions(index.latest, options.version) <= 0) return { index, seen, unavailable: [] };
  const versions = index.versions.map((v) => v.version)
    .filter((v) => compareVersions(v, options.version) > 0 && compareVersions(v, index.latest) <= 0)
    .filter((v) => options.channel === 'beta' || !v.includes('-'));
  const manifests: VerifiedManifest[] = [];
  const unavailable: UnavailableRelease[] = [];
  for (const version of versions) {
    try {
      manifests.push(await fetchManifest(version, options, revoked));
    } catch (error) {
      if (!(error instanceof ReleaseUnavailable)) throw error;
      unavailable.push({ version, why: error.why });
    }
  }
  return { index, seen, unavailable, ...reachable(options.version, index, manifests, unavailable, feedSource(options.baseUrl)) };
}
