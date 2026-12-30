/**
 * Which addresses a fetch made for someone else may reach, and redirects followed by hand so every hop is checked.
 * The rules are `@aeye/resources`' (`vetAddress`, `isPrivateAddress`, `isLocalName`), so the hub's own URL imports,
 * the web system and the api system all apply the same ones: only http and https, and, unless private addresses are
 * allowed, no host that is or resolves to a private, loopback, link-local, shared (CGNAT), benchmarking,
 * documentation, multicast or reserved address, and no name that means this machine (`localhost`, `*.local`,
 * `*.internal`).
 *
 * A check resolves the host once and gives the address it checked (`AddressVerdict.address`). A fetch that connects
 * to that address (aeye's `pinnedConnect`, passed to `followRedirects` as `connect`, or aeye's `guardedFetch`, which
 * the hub's imports use) can't be moved elsewhere by a DNS answer that changes after the check (DNS rebinding); one
 * that goes through a plain `fetch` resolves the name again.
 */
import { AddressRefusedError, vetAddress, type FetchFn, type HostLookup, type PinnedConnect } from '@aeye/resources';
import { isIP } from 'node:net';

export { isLocalName, isPrivateAddress, pinnedConnect, systemLookup, type HostLookup, type PinnedConnect } from '@aeye/resources';

/** An address without the brackets a URL host puts around IPv6. */
function unbracketed(address: string): string {
  return address.startsWith('[') && address.endsWith(']') ? address.slice(1, -1) : address;
}

/** True when a link URL is plain `ws:` to another machine, so whatever rides it (an auto-pair secret too) can be read on the way. */
export function isPlainOffMachine(url: string): boolean {
  const parsed = URL.parse(url);
  if (parsed?.protocol !== 'ws:' && parsed?.protocol !== 'http:') { return false; }
  const host = unbracketed(parsed.hostname).toLowerCase();
  return !(host === 'localhost' || host.endsWith('.localhost') || host === '::1' || (isIP(host) === 4 && host.startsWith('127.')));
}

/** Why a URL may not be fetched: not http(s); a private address or local name; a name that didn't resolve. */
export type AddressRefusal = 'not-http' | 'private' | 'unresolved';

/**
 * Whether a URL may be fetched; a refusal says why (and, for `unresolved`, what the lookup threw). An allowed URL
 * carries the address its host was checked at (absent when private addresses are allowed: nothing was looked up).
 */
export type AddressVerdict =
  | { readonly ok: true; readonly address?: string }
  | { readonly ok: false; readonly refusal: AddressRefusal; readonly cause?: unknown };

/** What an address check needs. */
export interface AddressRules {
  readonly lookup: HostLookup;
  /** Let private addresses and local names through (http and https are still the only schemes). */
  readonly allowPrivate: boolean;
}

/**
 * Whether `url` may be fetched under `rules` (aeye's `vetAddress`). A literal address and a local name are judged
 * without DNS; a name is looked up once and refused when any of its addresses is private, when it resolves to
 * nothing, or when the lookup fails.
 */
export async function addressVerdict(url: URL, rules: AddressRules, signal?: AbortSignal): Promise<AddressVerdict> {
  try {
    const address = await vetAddress(url, rules, signal);
    return address === undefined ? { ok: true } : { ok: true, address };
  } catch (error) {
    if (!(error instanceof AddressRefusedError)) throw error;
    return { ok: false, refusal: error.refusal, ...(error.cause === undefined ? {} : { cause: error.cause }) };
  }
}

/** The statuses that redirect. */
export const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

/** The errors a redirect chain fails with, so each caller names them its own way. */
export interface RedirectProblems {
  /** A redirect without a location that parses against `at`. */
  noLocation(at: URL): unknown;
  /** More than `limit` redirects from `start`. */
  tooMany(start: URL, limit: number): unknown;
  /** What to throw when the fetch at `at` threw `error` (default: `error` itself). */
  failed?(error: unknown, at: URL): unknown;
}

/** How `followRedirects` fetches. */
export interface RedirectOptions {
  /** The fetch underneath; it is always called with `redirect: 'manual'`. Not used when `connect` is given. */
  readonly fetch?: FetchFn;
  /**
   * Sends each hop to the address its check gave (aeye's `pinnedConnect()`), so the connection goes where the check
   * looked: no DNS rebinding. A hop whose check gave no address (private addresses allowed) resolves as usual.
   */
  readonly connect?: PinnedConnect;
  /** Checked before every hop is requested; throws to refuse it. It may give the address it checked, for `connect`. */
  check(url: URL, signal?: AbortSignal): Promise<string | undefined | void>;
  /** The most redirects followed. */
  readonly redirects: number;
  readonly problems: RedirectProblems;
}

/** The response a redirect chain ended at (not a redirect), and the URL it came from. */
export interface FollowedResponse {
  readonly response: Response;
  readonly url: URL;
}

/** The fetch a chain goes through without `connect`. */
function fetchOf(options: RedirectOptions): FetchFn {
  if (options.fetch === undefined) throw new TypeError('followRedirects needs fetch or connect');
  return options.fetch;
}

/** Fetch `input`, following redirects by hand: every hop is checked first, and a redirect's body is dropped. */
export async function followRedirects(input: string, init: RequestInit, options: RedirectOptions): Promise<FollowedResponse> {
  const start = new URL(input);
  const signal = init.signal ?? undefined;
  let url = start;
  for (let hop = 0; ; hop += 1) {
    const address = await options.check(url, signal);
    signal?.throwIfAborted();
    let response: Response;
    try {
      response = options.connect === undefined ? await fetchOf(options)(url.href, { ...init, redirect: 'manual' }) : await options.connect(url, address ?? undefined, { ...init, redirect: 'manual' });
    } catch (error) {
      throw options.problems.failed === undefined ? error : options.problems.failed(error, url);
    }
    if (!REDIRECT_STATUSES.has(response.status)) { return { response, url }; }
    void response.body?.cancel().catch(() => undefined);
    const location = response.headers.get('location');
    if (location === null || !URL.canParse(location, url)) { throw options.problems.noLocation(url); }
    if (hop >= options.redirects) { throw options.problems.tooMany(start, options.redirects); }
    url = new URL(location, url);
  }
}
