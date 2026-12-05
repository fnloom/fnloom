/**
 * Marketplace sources: where systems are found to install. The public source, `public`, asks the public marketplace
 * (fnloom.com's hub feed, `FNLOOM_MARKETPLACE_URL`); an extension adds others (`HubExtension.marketplaceSources`):
 * a company's private marketplace, or the paid systems an extension package carries. A source lists systems by a search;
 * each listing says how it installs (`MarketplaceInstall`, in @fnloom/core). A source with a capability is left out
 * while it is off; a listing with a capability is shown locked while it is off.
 */
import { reject } from '@ayepi/core';
import { MARKETPLACE_KEYS, MarketplaceListing, type CapabilityName, type MarketplaceListingInput } from '@fnloom/core';
import { z } from 'zod';

export { MARKETPLACE_KEYS, MarketplaceListing };

/** A listing with the source it came from. */
export type SourcedListing = MarketplaceListing & { readonly source: string };

/** A place systems are found. */
export interface MarketplaceSource {
  /** Its name, unique: `public`, `company`, `licensed`. */
  readonly name: string;
  /** The capability it needs (`marketplace.public`, `marketplace.private`); left out while off. */
  readonly capability: CapabilityName;
  /** Systems matching the words (every system when empty), at most `limit`. A listing that doesn't parse is skipped. */
  search(query: { readonly text: string; readonly limit: number }, signal?: AbortSignal): Promise<readonly MarketplaceListingInput[]>;
  /**
   * Its listing of exactly this name, or undefined when it lists none. Absent: the hub searches for the name and takes
   * the listing with exactly that name.
   */
  listing?(name: string, signal?: AbortSignal): Promise<MarketplaceListingInput | undefined>;
  /** The Ed25519 public keys (base64url) trusted for this source's `package` listings. None: its packages never install. */
  readonly keys?: readonly string[];
  /** How this source's package URLs are fetched (a private one adds its sign-in); the global fetch otherwise. */
  readonly fetch?: typeof fetch;
  /** The bytes of one of its `bundled` listings; the hub checks them against the listing's SHA-256. */
  bundled?(name: string, version: string, signal?: AbortSignal): Promise<Uint8Array>;
  /**
   * Whether this source wants to be the only one (a company's "install only from our private marketplace" policy):
   * while any source that is on answers true, only such sources are searched and installed from.
   */
  exclusive?(): boolean;
}


/** The hub feed's answer to a search. */
const FeedAnswer = z.object({ systems: z.array(z.unknown()) });

/** The hub feed's answer about one system (`/systems/<name>`). */
const FeedOne = z.object({ system: z.unknown() });

/** The most bytes of a feed answer the hub reads: 4 MB (a hundred listings are a few hundred KB). */
export const MAX_FEED_ANSWER = 4 * 1024 * 1024;

/** Read a response body, refused (`tooBig`, given the declared size when there is one) once it passes `limit` bytes. */
export async function readCapped(response: Response, limit: number, tooBig: (size?: number) => Error): Promise<Uint8Array> {
  const declared = Number(response.headers.get('content-length') ?? Number.NaN);
  if (Number.isFinite(declared) && declared > limit) throw tooBig(declared);
  if (response.body === null) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      throw tooBig();
    }
    chunks.push(value);
  }
  return new Uint8Array(Buffer.concat(chunks));
}

/** A feed answer as JSON, read at most `MAX_FEED_ANSWER` bytes. */
async function feedJson(response: Response): Promise<unknown> {
  const bytes = await readCapped(response, MAX_FEED_ANSWER, () => new Error(`the public marketplace answered more than ${String(MAX_FEED_ANSWER)} bytes`));
  return JSON.parse(new TextDecoder().decode(bytes));
}

/** A source's listing of exactly this name (`MarketplaceSource.listing`, else a search for it), refused when it lists none. */
export async function findListing(source: MarketplaceSource, name: string, signal?: AbortSignal): Promise<SourcedListing> {
  let raw: readonly MarketplaceListingInput[];
  try {
    raw = source.listing === undefined ? await source.search({ text: name, limit: 100 }, signal) : [await source.listing(name, signal)].flatMap((one) => (one === undefined ? [] : [one]));
  } catch (error) {
    throw reject(502, 'SOURCE_FAILED', `couldn't ask ${source.name}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const listing = parsedListings(raw).find((one) => one.name === name);
  if (listing === undefined) throw reject(404, 'NOT_LISTED', `${source.name} doesn't list ${name}`);
  return { ...listing, source: source.name };
}

/** Listings that parse, in order; the rest are left out (a newer marketplace may list kinds this hub doesn't know). */
export function parsedListings(raw: readonly unknown[]): MarketplaceListing[] {
  return raw.flatMap((one) => {
    const parsed = MarketplaceListing.safeParse(one);
    return parsed.success ? [parsed.data] : [];
  });
}

/**
 * The public marketplace: `GET <url>/systems?q=<words>&limit=<n>` answers `{ systems: [listing] }`. Answers are kept
 * for `ttl` ms by query, so the Browse systems page typing doesn't ask again for the same words.
 */
export function publicMarketplaceSource(options: {
  readonly url: string; readonly keys?: readonly string[]; readonly fetch?: typeof fetch; readonly clock?: () => number; readonly ttl?: number;
}): MarketplaceSource {
  const clock = options.clock ?? Date.now;
  const ttl = options.ttl ?? 5 * 60_000;
  const kept = new Map<string, { readonly at: number; readonly systems: readonly MarketplaceListing[] }>();
  const base = options.url.replace(/\/+$/, '');
  const get = options.fetch ?? ((input, init) => fetch(input, init));
  return {
    name: 'public',
    capability: 'marketplace.public',
    keys: [...MARKETPLACE_KEYS, ...(options.keys ?? [])],
    fetch: get,
    async search(query, signal) {
      const text = query.text.trim().toLowerCase();
      const key = `${text}\n${String(query.limit)}`;
      const hit = kept.get(key);
      if (hit !== undefined && clock() - hit.at <= ttl) return hit.systems;
      const url = `${base}/systems?${new URLSearchParams({ q: text, limit: String(query.limit) }).toString()}`;
      const response = await get(url, { ...(signal === undefined ? {} : { signal }), headers: { accept: 'application/json' } });
      if (!response.ok) throw new Error(`the public marketplace answered ${String(response.status)}`);
      const systems = parsedListings(FeedAnswer.parse(await feedJson(response)).systems).slice(0, query.limit);
      if (kept.size > 200) kept.clear();
      kept.set(key, { at: clock(), systems });
      return systems;
    },
    async listing(name, signal) {
      const response = await get(`${base}/systems/${encodeURIComponent(name)}`, { ...(signal === undefined ? {} : { signal }), headers: { accept: 'application/json' } });
      if (response.status === 404) return undefined;
      if (!response.ok) throw new Error(`the public marketplace answered ${String(response.status)}`);
      const [listing] = parsedListings([FeedOne.parse(await feedJson(response)).system]);
      return listing?.name === name ? listing : undefined;
    },
  };
}

/** The marketplace sources, in the order they were added. */
export class Marketplace {
  readonly #sources: MarketplaceSource[] = [];
  readonly #has: (capability: CapabilityName) => boolean;

  constructor(sources: readonly MarketplaceSource[] = [], has: (capability: CapabilityName) => boolean = () => true) {
    this.#has = has;
    for (const source of sources) this.add(source);
  }

  /** Add a source; refused for a taken name. */
  add(source: MarketplaceSource): void {
    if (this.#sources.some((one) => one.name === source.name)) throw new Error(`a marketplace source named ${source.name} is already registered`);
    this.#sources.push(source);
  }

  /** The sources that are on: only the exclusive ones while any is (`MarketplaceSource.exclusive`). */
  sources(): readonly MarketplaceSource[] {
    const on = this.#sources.filter((one) => this.#has(one.capability));
    const exclusive = on.filter((one) => one.exclusive?.() === true);
    return exclusive.length > 0 ? exclusive : on;
  }

  /** A source that is on, by name. */
  source(name: string): MarketplaceSource | undefined {
    return this.sources().find((one) => one.name === name);
  }

  /** Whether a capability is on here. */
  has(capability: CapabilityName): boolean {
    return this.#has(capability);
  }

  /** Search every source that is on; a source that fails is left out of the answer, with its problem. */
  async search(query: { readonly text: string; readonly limit: number }, signal?: AbortSignal): Promise<{ readonly listings: readonly SourcedListing[]; readonly problems: ReadonlyArray<{ readonly source: string; readonly problem: string }> }> {
    const answers = await Promise.all(this.sources().map(async (source) => {
      try {
        return { listings: parsedListings(await source.search(query, signal)).map((one) => ({ ...one, source: source.name })) };
      } catch (error) {
        return { listings: [], problem: { source: source.name, problem: error instanceof Error ? error.message : String(error) } };
      }
    }));
    return { listings: answers.flatMap((one) => one.listings), problems: answers.flatMap((one) => (one.problem === undefined ? [] : [one.problem])) };
  }
}
