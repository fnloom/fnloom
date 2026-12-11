/**
 * Where fnloom.com sends a person back to after they sign in to a provider through it (fnloom Connect). fnloom.com
 * takes only an https return address, or plain http on the person's own computer (localhost, 127.0.0.1, [::1]): a
 * hub on a home network over plain http (`http://192.168.1.20:4420`, what a phone opens) is refused there. So:
 *
 * 1. `FNLOOM_URL` when it is https: an admin set the hub's public address (a reverse proxy, a real certificate).
 * 2. The address the browser started from, when it is https or this computer (the desktop app, a browser on the hub's
 *    computer): the binding cookie set there comes back with it.
 * 3. A browser on a plain http network address: the hub's https address on the same network (it answers https on
 *    the same port), the one with the browser's host first, so the binding cookie (scoped to the host) comes back.
 * 4. Nothing fits (https off, or no network address): undefined, and the person is told what to do instead (sign in
 *    with a code: `ProviderSignIns.beginCode`, where nothing redirects to the hub).
 */
import { isLoopbackHost } from '@fnloom/core';

/** Whether fnloom.com takes `url` as a return address: https, or http on this computer. */
export function acceptedReturn(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || (parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname));
  } catch {
    return false;
  }
}

/**
 * The origin fnloom.com should send the person back to, or undefined when the hub has none it would take. `origin`
 * is the hub's address as the browser that started the sign-in sees it; `httpsLinks` the hub's https addresses
 * (empty while https is off).
 */
export function fnloomReturnBase(hubUrl: string, origin: string | undefined, httpsLinks: readonly string[]): string | undefined {
  if (hubUrl.startsWith('https://')) return new URL(hubUrl).origin;
  const from = knownOrigin(origin, hubUrl, httpsLinks) ?? hubUrl;
  if (acceptedReturn(from)) return new URL(from).origin;
  let host: string | undefined;
  try { host = new URL(from).hostname; } catch { host = undefined; }
  const same = httpsLinks.find((link) => new URL(link).hostname === host);
  const link = same ?? httpsLinks[0];
  return link === undefined ? undefined : new URL(link).origin;
}

/**
 * The browser's origin when it names an address the hub knows as its own: `FNLOOM_URL`'s host, one of its https
 * addresses' hosts, or this computer. The origin comes from the request's Host header, which anyone can set, so an
 * unknown host is never used as a return address (undefined: the hub's own address is used instead).
 */
export function knownOrigin(origin: string | undefined, hubUrl: string, httpsLinks: readonly string[]): string | undefined {
  if (origin === undefined) return undefined;
  let url: URL;
  try { url = new URL(origin); } catch { return undefined; }
  if (url.username !== '' || url.password !== '' || (url.protocol !== 'http:' && url.protocol !== 'https:')) return undefined;
  const hosts = new Set<string>();
  for (const known of [hubUrl, ...httpsLinks]) { try { hosts.add(new URL(known).hostname); } catch { /* not an address */ } }
  return isLoopbackHost(url.hostname) || hosts.has(url.hostname) ? url.origin : undefined;
}

/** What a person on plain http is told when the hub has no return address fnloom.com takes. */
export const NO_SECURE_RETURN = 'fnloom.com can only send you back to this hub over https, or to the hub’s own computer. '
  + 'Sign in with a code instead: you sign in on fnloom.com, on this device or any other, and nothing has to open the hub’s address. '
  + 'Or connect from the computer the hub runs on.';
