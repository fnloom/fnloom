/**
 * The marketplace: where a hub finds systems to install. A source (the public marketplace at fnloom.com, a company's
 * private one, or the paid systems an extension package carries) lists systems; each listing says how it installs:
 *
 * - `package`: a sealed package zip (`harness system pack`) at a URL, with its size, SHA-256 and the marketplace's
 *   Ed25519 signature over its name, version, SHA-256 and size (`packageMessage`). The hub refuses one whose bytes,
 *   hash or signature don't check out, before the package's own checks (paths, manifest, file hashes) run.
 * - `bundled`: a package the source hands over itself (a company's private marketplace); the hub checks the bytes
 *   against the listed SHA-256.
 * - `license`: a paid system that comes with fnloom Pro or Enterprise, carried by an installed extension package.
 *   Locked on a hub without its capability; with it, it installs by name (`installSystem` with `{ carried }`).
 * - `npm` / `git`: a system the marketplace found in a public registry or repository but nobody packaged; listed with
 *   how to install it from the command line, never from the page (nothing signed it).
 */
import { z } from 'zod';
import { ApprovalPreview } from './approvals.ts';
import { CapabilityName } from './capabilities.ts';
import { RunsOn, SemVer } from './package.ts';
import { InstanceName, SystemName } from './primitives.ts';
import { InstanceMode } from './records/systems.ts';

const ED25519 = { name: 'Ed25519' } as const;

/**
 * The Ed25519 public keys of the public marketplace's package signer (32 raw bytes, base64url). The hub's
 * `FNLOOM_MARKETPLACE_KEYS` adds more (a mirror, a test). Until the first key is set here, packages from the public
 * marketplace install only on a hub that names the key in that setting.
 *
 * Release step (before the first release that installs from fnloom.com): in fnloom-site run
 * `npm run marketplace:key` once; it prints the public key (32 bytes, base64url, 43 characters). Paste it here as one
 * quoted string, `export const MARKETPLACE_KEYS: readonly string[] = ['<that key>'];`. The private half stays in the
 * site's `deploy/.secrets.env` (`MARKETPLACE_SIGNING_KEY`) and reaches the server with
 * `npm run marketplace -- <droplet-ip> --apply`. A new key goes beside the old one, never in its place, until every hub
 * has a release that knows the new one.
 */
export const MARKETPLACE_KEYS: readonly string[] = ['0DsPe4_9NJ536s4ppQ9heJQfkg3V3P9KTpJhZS2fiwk'];

/** The first line of every package signature's message: nothing else fnloom signs starts with it. */
export const PACKAGE_SIGNATURE_HEADING = 'fnloom-system-package';

/** A SHA-256, hex. */
export const Sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);

/** How a listing installs. */
export const MarketplaceInstall = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('package'),
    version: SemVer,
    /** Where the zip is, absolute. */
    url: z.url(),
    sha256: Sha256Hex,
    /** The zip's size in bytes. */
    size: z.number().int().min(1),
    /** The marketplace's Ed25519 signature over `packageMessage`, base64url. */
    signature: z.string().min(1),
  }),
  z.object({ type: z.literal('bundled'), version: SemVer, sha256: Sha256Hex }),
  z.object({ type: z.literal('license'), edition: z.enum(['pro', 'enterprise']) }),
  z.object({ type: z.literal('npm'), spec: z.string().min(1) }),
  z.object({ type: z.literal('git'), url: z.string().min(1) }),
]);
export type MarketplaceInstall = z.infer<typeof MarketplaceInstall>;

/** One system a source lists. Fields a source doesn't know default to nothing said. */
export const MarketplaceListing = z.object({
  /** The system's name. */
  name: SystemName,
  /** Its friendly name. */
  title: z.string().optional(),
  /** What it is, in a line. */
  description: z.string().default(''),
  /** Its latest version. */
  version: z.string().optional(),
  /** Who published it (a GitHub login on the public marketplace). */
  publisher: z.string().optional(),
  /** Whether the marketplace checked who the publisher is. */
  verifiedPublisher: z.boolean().default(false),
  /** Whether the source's people reviewed it by hand. */
  reviewed: z.boolean().default(false),
  /** A page about it. */
  homepage: z.url().optional(),
  categories: z.array(z.string()).default([]),
  /** How many times it was downloaded. */
  downloads: z.number().int().min(0).default(0),
  updatedAt: z.string().optional(),
  /** The capability it needs (a paid system's license capability); locked on a hub without it. */
  capability: CapabilityName.optional(),
  /** The edition it comes with, for a paid system. */
  edition: z.enum(['pro', 'enterprise']).optional(),
  /**
   * Where it belongs (its `system.json`'s `runsOn`): `machine` for one that works with the computer it runs on, which a
   * hub on a server doesn't install (`ListingBlock` `machine`); `anywhere` otherwise.
   */
  runsOn: RunsOn.default('anywhere'),
  install: MarketplaceInstall,
});
export type MarketplaceListing = z.infer<typeof MarketplaceListing>;
export type MarketplaceListingInput = z.input<typeof MarketplaceListing>;

/** One published version of a system (the public marketplace's `/systems/<name>`). */
export const MarketplaceVersion = z.object({
  version: SemVer,
  publishedAt: z.string(),
  sha256: Sha256Hex,
  size: z.number().int().min(1),
  signature: z.string().min(1),
  url: z.url(),
  yanked: z.boolean().default(false),
});
export type MarketplaceVersion = z.infer<typeof MarketplaceVersion>;

/** Why a listing can't be installed from the page here, if it can't. */
export const ListingBlock = z.enum([
  /** It needs a capability this hub doesn't have (a paid system). */
  'locked',
  /** Nobody packaged it: install it from the command line. */
  'source-only',
  /**
   * It works with the computer it runs on (`runsOn: machine`) and this hub runs on a server (`FNLOOM_RUNS_ON`): it runs
   * on a person's own computer instead, with `fnloom system run <name> --hub <this hub's URL>`.
   */
  'machine',
]);
export type ListingBlock = z.infer<typeof ListingBlock>;

/** A listing as the Browse systems page shows it: where it came from, whether it is installed, and what stops it. */
export const MarketplaceListingView = MarketplaceListing.extend({
  /** The source's name (`public`, `company`, `licensed`). */
  source: z.string(),
  /** The version installed here, when it is: its `main` instance's, else that of the first instance the hub runs. */
  installed: z.string().optional(),
  /**
   * The instance `installed` is of. An upgrade from the page names it, so it moves the installed system (an upgrade
   * moves every instance) rather than adding another instance.
   */
  instance: InstanceName.optional(),
  /** How many instances of it the hub runs (0 when it isn't installed). */
  instances: z.number().int().min(0).default(0),
  /** One instance or many, when it is installed: another instance of a `many` system is added on its page. */
  instanceMode: InstanceMode.optional(),
  /** A newer version than the installed one is listed. */
  update: z.boolean().default(false),
  blocked: ListingBlock.optional(),
});
export type MarketplaceListingView = z.infer<typeof MarketplaceListingView>;

/** The publisher fnloom's own systems are listed under on the public marketplace. */
export const FIRST_PARTY_PUBLISHER = 'fnloom';

/**
 * Whether a listing is one of fnloom's own systems, which the Setup guide puts live as soon as it connects instead of
 * leaving it for review: a package the marketplace lists as published by fnloom, a publisher it verified
 * (`verifiedPublisher`), and signed, so its SHA-256 and the marketplace's signature are checked before it installs; or
 * a paid system that fnloom's license package carries (`license`), installed only from that package. This is the trust
 * `fnloom start` and `fnloom system install <premade>` give the premade systems the harness ships, which they put
 * live as they pair. A package a company hands over (`bundled`), one nobody packaged (`npm`, `git`) and anyone
 * else's waits for an admin's review as before.
 */
export function firstPartyListing(listing: Pick<MarketplaceListing, 'publisher' | 'verifiedPublisher' | 'install'>): boolean {
  if (listing.install.type === 'license') return true;
  return listing.install.type === 'package' && listing.publisher === FIRST_PARTY_PUBLISHER && listing.verifiedPublisher;
}

/**
 * Where a hub runs (`FNLOOM_RUNS_ON`): on a person's own `computer` (a desktop or `fnloom start` hub), or on a
 * `server` (fnloom Enterprise's container), where systems that work with the computer they run on aren't installed
 * from the marketplace.
 */
export const HubRunsOn = z.enum(['computer', 'server']);
export type HubRunsOn = z.infer<typeof HubRunsOn>;

/** This hub, as the marketplace pages need it: where it runs, and the URL a system on another computer reaches it at. */
export const MarketplaceHubView = z.object({
  runsOn: HubRunsOn,
  /** The hub's public URL (`FNLOOM_PUBLIC_URL`, else `FNLOOM_URL`), for `fnloom system run <name> --hub <url>`. */
  url: z.string(),
});
export type MarketplaceHubView = z.infer<typeof MarketplaceHubView>;

/** A source as the page shows it. */
export const MarketplaceSourceView = z.object({ name: z.string(), capability: CapabilityName });
export type MarketplaceSourceView = z.infer<typeof MarketplaceSourceView>;

/** The Browse systems page's answer: the listings and any source that failed. */
export const MarketplaceSearchView = z.object({
  listings: z.array(MarketplaceListingView),
  sources: z.array(MarketplaceSourceView),
  problems: z.array(z.object({ source: z.string(), problem: z.string() })),
  /** This hub: where it runs and its URL (absent from a hub older than `runsOn`). */
  hub: MarketplaceHubView.optional(),
});
export type MarketplaceSearchView = z.infer<typeof MarketplaceSearchView>;

/** Which listing a review is of: its source, its name and the instance it would install as (`main` when absent). */
export const MarketplaceReviewRequest = z.object({
  source: z.string().min(1),
  name: SystemName,
  /** The instance to install as (`main` when absent). */
  instance: InstanceName.optional(),
});
export type MarketplaceReviewRequest = z.infer<typeof MarketplaceReviewRequest>;

/**
 * What an admin sees before a listing installs (`marketplaceReview`), as on an install approval card: what it is and
 * where it came from, what it asks to do, what its contract adds over the one the hub has, the scan of its code, and
 * the instance it would replace. The install then names the SHA-256 reviewed, so only those bytes install.
 */
export const MarketplaceReview = z.object({
  source: z.string(),
  name: SystemName,
  instance: InstanceName,
  /** The version it installs. */
  version: z.string(),
  /** The SHA-256 of the package reviewed; absent for a paid system an extension package carries. */
  sha256: Sha256Hex.optional(),
  /** The paired instance it would take over (one the hub doesn't run): installing needs `replace`. */
  replaces: z.object({ version: z.string(), status: z.string() }).optional(),
  preview: ApprovalPreview,
});
export type MarketplaceReview = z.infer<typeof MarketplaceReview>;

/** What an install from the marketplace asks for, once its review was seen. */
export const MarketplaceInstallRequest = MarketplaceReviewRequest.extend({
  /** The SHA-256 of the package the admin reviewed (`MarketplaceReview.sha256`); a package installs only with it. */
  sha256: Sha256Hex.optional(),
  /** Take over the paired instance the review said it replaces. */
  replace: z.boolean().optional(),
});
export type MarketplaceInstallRequest = z.infer<typeof MarketplaceInstallRequest>;

/** What a package signature covers. */
export interface SignedPackage {
  readonly name: string;
  readonly version: string;
  /** The zip's SHA-256, hex. */
  readonly sha256: string;
  /** The zip's size in bytes. */
  readonly size: number;
}

/** The message a marketplace signs for a package: one field a line, under a heading nothing else fnloom signs uses. */
export function packageMessage(signed: SignedPackage): string {
  return [PACKAGE_SIGNATURE_HEADING, 'v1', signed.name, signed.version, signed.sha256, String(signed.size)].join('\n');
}

/** Bytes as base64url, unpadded. */
function base64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** base64url (or base64) text as bytes; undefined when it isn't. */
function fromBase64(text: string): Uint8Array<ArrayBuffer> | undefined {
  const plain = text.trim().replace(/-/g, '+').replace(/_/g, '/');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(plain)) return undefined;
  try {
    const binary = atob(plain + '='.repeat((4 - (plain.length % 4)) % 4));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return undefined;
  }
}

/** Sign a package (a marketplace and tests; a hub never signs): base64url. */
export async function signPackage(signed: SignedPackage, privateKey: CryptoKey): Promise<string> {
  return base64Url(new Uint8Array(await crypto.subtle.sign(ED25519, privateKey, new TextEncoder().encode(packageMessage(signed)))));
}

/** Import a marketplace public key: 32 raw bytes, base64url or base64. */
export async function importMarketplaceKey(publicKey: string): Promise<CryptoKey> {
  const raw = fromBase64(publicKey);
  if (raw?.length !== 32) throw new Error('a marketplace key is 32 bytes of base64url (an Ed25519 public key)');
  return crypto.subtle.importKey('raw', raw, ED25519, false, ['verify']);
}

/** Whether one of the keys signed this package; a key that doesn't read is skipped. */
export async function verifyPackage(signed: SignedPackage, signature: string, keys: readonly (string | CryptoKey)[]): Promise<boolean> {
  const bytes = fromBase64(signature);
  if (bytes?.length !== 64) return false;
  const message = new TextEncoder().encode(packageMessage(signed));
  for (const key of keys) {
    try {
      const imported = typeof key === 'string' ? await importMarketplaceKey(key) : key;
      if (await crypto.subtle.verify(ED25519, imported, bytes, message)) return true;
    } catch {
      // a key that doesn't read can't have signed it
    }
  }
  return false;
}

/** The SHA-256 of some bytes, hex. */
export async function sha256Of(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(bytes)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}
