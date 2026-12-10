/**
 * Dev sign-in links for a dev hub (`packages/hub/src/api/dev-sign-in.ts`), made from its data folder's dev-login key
 * without the password or the running hub: `npm run dev:link` (`scripts/dev-link.ts`) and the link `npm run dev`
 * prints once it is up.
 */
import { resolve } from 'node:path';
import { devLoginKey, devSignInLink, makeDevSignInToken, DEV_SIGN_IN_PATH } from '../packages/hub/src/api/dev-sign-in.ts';
import { lanAddresses, ROOT } from './stack.ts';

/** What to make a link for. */
export interface DevLinkOptions {
  /** The hub's data folder (`FNLOOM_DATA`), relative to the repository. */
  readonly data: string;
  readonly port: number;
  readonly email: string;
  readonly ttl?: number;
  readonly to?: string;
}

/** A made link, at each address the hub answers on. */
export interface DevLinks {
  /** The one to hand over: on this computer's LAN address (a phone on the Wi-Fi opens it), else localhost. */
  readonly link: string;
  readonly local: string;
  readonly lan: readonly string[];
  readonly https: readonly string[];
  readonly email: string;
  readonly expiresAt: number;
}

/** This computer's LAN addresses, the home network's (192.168.*) first. */
export function lanFirst(addresses: readonly string[] = lanAddresses()): string[] {
  const rank = (address: string): number => (address.startsWith('192.168.') ? 0 : address.startsWith('10.') ? 1 : 2);
  return [...addresses].sort((a, b) => rank(a) - rank(b));
}

/** Make a link with the data folder's key (made the first time). */
export function makeDevLinks(options: DevLinkOptions, addresses: readonly string[] = lanFirst()): DevLinks {
  const key = devLoginKey(resolve(ROOT, options.data));
  const { token, expiresAt } = makeDevSignInToken(key, {
    email: options.email, ...(options.ttl === undefined ? {} : { ttl: options.ttl }), ...(options.to === undefined ? {} : { to: options.to }),
  });
  const local = devSignInLink(`http://localhost:${options.port}`, token);
  const lan = addresses.map((address) => devSignInLink(`http://${address}:${options.port}`, token));
  // the hub answers https on the same port (its own certificate): on the main LAN address and this computer
  const https = [...addresses.slice(0, 1), 'localhost'].map((address) => devSignInLink(`https://${address}:${options.port}`, token));
  return { link: lan[0] ?? local, local, lan, https, email: options.email, expiresAt };
}

/** The lines that show a made link. */
export function devLinkLines(links: DevLinks): string[] {
  const until = new Date(links.expiresAt).toLocaleString();
  return [
    `Dev sign-in link for ${links.email} (works until ${until}; npm run dev:link -- --revoke kills every link):`,
    `  ${links.link}`,
    ...(links.link === links.local ? [] : [`  this computer: ${links.local}`]),
    ...links.lan.slice(1).map((one) => `  also:          ${one}`),
    ...links.https.map((one) => `  https:         ${one}`),
  ];
}

/** Whether the hub on `port` takes dev links: `on`, `off` (it answers 404), or `down` (nothing answers). */
export async function hubTakesDevLinks(port: number): Promise<'on' | 'off' | 'down'> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}${DEV_SIGN_IN_PATH}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(2_000),
    });
    return response.status === 404 ? 'off' : 'on';
  } catch {
    return 'down';
  }
}

/** A duration like `12h`, `30m`, `7d`, `90s` (a bare number is hours), in ms; undefined when it isn't one. */
export function parseTtl(text: string): number | undefined {
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)?$/.exec(text.trim());
  if (match === null) return undefined;
  const unit = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2] ?? 'h'] ?? 3_600_000;
  return Math.round(Number(match[1]) * unit);
}
