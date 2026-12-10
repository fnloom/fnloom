/**
 * Dev sign-in links: for development only, a link that signs a person in without their password, so a developer can
 * hand one to whoever is trying the dev hub (`npm run dev:link`, and the link `npm run dev` prints when it is up).
 *
 * The switch: `FNLOOM_DEV_LOGIN_LINKS=true` (off by default; `npm run dev` and `npm run live` turn it on). A hub that
 * looks like a real install never takes it (`devSignInSwitch`): a release build (its package.json has a `released`
 * day), `FNLOOM_RUNS_ON=server`, or `NODE_ENV=production` force it off with an error in the log. While off,
 * `DEV_SIGN_IN_PATH` doesn't exist (404, like any unknown path).
 *
 * The link is the sign-in page with the token in the fragment (`/sign-in#dev=<token>`, never sent to a server, so it
 * stays out of logs and Referer). The token is a compact JWE (RFC 7516): `alg: dir`, `enc: A256GCM`, encrypted with
 * the dev-login key kept in the data folder (`DEV_LOGIN_FILE`, made the first time it is needed, never shared between
 * data folders). Its header's `kid` is `<hub>.<key id>`: the hub id is the data folder's own (a link from another
 * hub's folder is refused as such), the key id says which key made it (rotating the key, `npm run dev:link --
 * --revoke`, refuses every link made before). Inside: the person's sign-in email, issued-at and expiry (seconds), a
 * unique id, the hub id, and where to go after. A link works again and again until it expires (12 hours by default, 7
 * days at most), unlike the one-tap phone link, and each use opens a normal sign-in session; a person turned off is
 * refused.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { z } from 'zod';
import type { Logger } from '@ayepi/log';
import type { HubStore } from '../store/index.ts';
import type { Authenticator } from './index.ts';
import { addressFrom, proxyTrust } from './client-address.ts';
import { findUserByEmail, normalEmail } from './identities.ts';
import type { FileRoute } from './serve.ts';

/** Where the sign-in page posts a dev link's token. */
export const DEV_SIGN_IN_PATH = '/dev-sign-in';
/** The fragment key that carries a dev link's token on the sign-in page (`#dev=`). */
export const DEV_SIGN_IN_KEY = 'dev';
/** The dev-login key's file, in the data folder. */
export const DEV_LOGIN_FILE = 'dev-login.json';
/** How long a link works when not told: 12 hours. */
export const DEV_LINK_TTL = 12 * 3_600_000;
/** The longest a link may work: 7 days. */
export const DEV_LINK_MAX_TTL = 7 * 86_400_000;
/** The token's `typ`. */
const TYP = 'fnloom-dev-sign-in';

/** What the hub's settings say about the switch. */
export interface DevSignInSettings {
  /** `FNLOOM_DEV_LOGIN_LINKS`. */
  readonly asked: boolean;
  /** `FNLOOM_RUNS_ON`. */
  readonly runsOn: string;
  /** `NODE_ENV`. */
  readonly nodeEnv?: string | undefined;
  /** The hub's release day (`HUB_INFO.released`): present only in a release build. */
  readonly released?: string | undefined;
}

/** Whether dev sign-in links are on, and when asked for but refused, why. */
export type DevSignInSwitch = { readonly on: true } | { readonly on: false; readonly refused?: string };

/**
 * The rule: on only when asked for, and never on a hub that looks like a real install (a release build, a server,
 * `NODE_ENV=production`), whatever the setting says.
 */
export function devSignInSwitch(settings: DevSignInSettings): DevSignInSwitch {
  if (!settings.asked) return { on: false };
  if (settings.released !== undefined) return { on: false, refused: `this is a release build (released ${settings.released})` };
  if (settings.runsOn === 'server') return { on: false, refused: 'FNLOOM_RUNS_ON is server' };
  if (settings.nodeEnv === 'production') return { on: false, refused: 'NODE_ENV is production' };
  return { on: true };
}

/** The dev-login key file: the data folder's hub id and the current key. */
const KeyFile = z.object({ hub: z.string().min(8), key: z.string().regex(/^[\w-]{43}$/), madeAt: z.number() });
export type DevLoginKey = z.infer<typeof KeyFile>;

/** A key's id: the first 8 hex characters of its sha-256. */
export function devKeyId(key: string): string {
  return createHash('sha256').update(`fnloom-dev-login:${key}`).digest('hex').slice(0, 8);
}

/** The data folder's dev-login key; undefined when none was made yet (or the file isn't one). */
export function readDevLoginKey(data: string): DevLoginKey | undefined {
  const file = join(data, DEV_LOGIN_FILE);
  if (!existsSync(file)) return undefined;
  try { return KeyFile.parse(JSON.parse(readFileSync(file, 'utf8'))); } catch { return undefined; }
}

/** Write a key file (readable only by its owner where the platform allows). */
function writeKey(data: string, key: DevLoginKey): DevLoginKey {
  mkdirSync(data, { recursive: true });
  writeFileSync(join(data, DEV_LOGIN_FILE), `${JSON.stringify(key, null, 2)}\n`, { mode: 0o600 });
  return key;
}

/** The data folder's dev-login key, made the first time. */
export function devLoginKey(data: string, now = Date.now()): DevLoginKey {
  return readDevLoginKey(data) ?? writeKey(data, { hub: randomBytes(12).toString('base64url'), key: randomBytes(32).toString('base64url'), madeAt: now });
}

/** A new key for the data folder (same hub id): every link made before stops working. */
export function rotateDevLoginKey(data: string, now = Date.now()): DevLoginKey {
  const hub = readDevLoginKey(data)?.hub ?? randomBytes(12).toString('base64url');
  return writeKey(data, { hub, key: randomBytes(32).toString('base64url'), madeAt: now });
}

/** What a dev link carries, once opened. */
export const DevSignInClaims = z.object({
  email: z.string().min(3).max(320),
  iat: z.number().int(),
  exp: z.number().int(),
  jti: z.string().min(8).max(64),
  hub: z.string(),
  to: z.string().max(2000).optional(),
});
export type DevSignInClaims = z.infer<typeof DevSignInClaims>;

const Header = z.object({ alg: z.literal('dir'), enc: z.literal('A256GCM'), kid: z.string(), typ: z.literal(TYP).optional() });

/** What to put in a link. */
export interface DevLinkRequest {
  readonly email: string;
  /** How long it works (ms): `DEV_LINK_TTL` when not given; at most `DEV_LINK_MAX_TTL`. */
  readonly ttl?: number;
  /** Where the app goes once signed in: a path in it (`/chat/…`). */
  readonly to?: string;
  readonly now?: number;
}

/** A path in the app, or undefined for anything else (another site, a scheme, `//host`). */
export function appPath(to: string | undefined): string | undefined {
  if (to === undefined || to === '') return undefined;
  return to.startsWith('/') && !to.startsWith('//') && !to.includes('\\') ? to : undefined;
}

/** Make a dev sign-in token (a compact JWE) with `key`. Throws for a ttl out of range or a `to` that isn't a path in the app. */
export function makeDevSignInToken(key: DevLoginKey, request: DevLinkRequest): { readonly token: string; readonly expiresAt: number } {
  const ttl = request.ttl ?? DEV_LINK_TTL;
  if (!Number.isFinite(ttl) || ttl < 60_000 || ttl > DEV_LINK_MAX_TTL) throw new Error('A dev sign-in link works for 1 minute to 7 days.');
  if (request.to !== undefined && appPath(request.to) === undefined) throw new Error(`--to must be a path in the app, such as /chat: not ${request.to}`);
  const now = request.now ?? Date.now();
  const iat = Math.floor(now / 1000);
  const exp = Math.floor((now + ttl) / 1000);
  const claims: DevSignInClaims = { email: normalEmail(request.email), iat, exp, jti: randomUUID(), hub: key.hub, ...(request.to === undefined ? {} : { to: request.to }) };
  const header = Buffer.from(JSON.stringify({ alg: 'dir', enc: 'A256GCM', kid: `${key.hub}.${devKeyId(key.key)}`, typ: TYP })).toString('base64url');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(key.key, 'base64url'), iv);
  // RFC 7516: the additional authenticated data is the encoded protected header
  cipher.setAAD(Buffer.from(header, 'ascii'));
  const body = Buffer.concat([cipher.update(JSON.stringify(claims), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return { token: `${header}..${iv.toString('base64url')}.${body.toString('base64url')}.${tag.toString('base64url')}`, expiresAt: exp * 1000 };
}

/** Why a token was refused. */
export type DevTokenProblem = 'malformed' | 'other-hub' | 'revoked' | 'tampered' | 'expired';

/** What each refusal tells the person. */
export const DEV_TOKEN_PROBLEMS: Readonly<Record<DevTokenProblem | 'no-key' | 'no-person' | 'refused', string>> = {
  malformed: 'That isn’t a dev sign-in link. Copy the whole link and try again.',
  'other-hub': 'That dev sign-in link was made for another hub (another data folder). Make one for this hub: npm run dev:link.',
  revoked: 'That dev sign-in link was revoked (the dev-login key was rotated). Make a new one: npm run dev:link.',
  tampered: 'That dev sign-in link was changed or damaged. Make a new one: npm run dev:link.',
  expired: 'That dev sign-in link has expired. Make a new one: npm run dev:link.',
  'no-key': 'This hub hasn’t made any dev sign-in links yet. Make one: npm run dev:link.',
  'no-person': 'No one on this hub has that link’s email. Make one for a person who is here: npm run dev:link -- --email <their email>.',
  refused: 'That account can’t sign in now (it may be turned off).',
};

/** Open a dev sign-in token with the data folder's key: its claims, or why it can't be used. */
export function readDevSignInToken(key: DevLoginKey, token: string, now = Date.now()): { readonly claims: DevSignInClaims } | { readonly problem: DevTokenProblem } {
  const parts = token.split('.');
  if (parts.length !== 5 || parts[1] !== '') return { problem: 'malformed' };
  const [headerText = '', , ivText = '', bodyText = '', tagText = ''] = parts;
  let header: z.infer<typeof Header>;
  try { header = Header.parse(JSON.parse(Buffer.from(headerText, 'base64url').toString('utf8'))); } catch { return { problem: 'malformed' }; }
  const [hub, keyId] = header.kid.split('.');
  if (hub !== key.hub) return { problem: 'other-hub' };
  if (keyId !== devKeyId(key.key)) return { problem: 'revoked' };
  let claims: DevSignInClaims;
  try {
    const iv = Buffer.from(ivText, 'base64url');
    const tag = Buffer.from(tagText, 'base64url');
    if (iv.length !== 12 || tag.length !== 16) return { problem: 'tampered' };
    const decipher = createDecipheriv('aes-256-gcm', Buffer.from(key.key, 'base64url'), iv);
    decipher.setAAD(Buffer.from(headerText, 'ascii'));
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(Buffer.from(bodyText, 'base64url')), decipher.final()]).toString('utf8');
    claims = DevSignInClaims.parse(JSON.parse(plain));
  } catch {
    return { problem: 'tampered' };
  }
  if (claims.hub !== key.hub) return { problem: 'other-hub' };
  if (claims.exp * 1000 <= now) return { problem: 'expired' };
  // never longer than the most a link may work, whatever it says
  if (claims.exp - claims.iat > DEV_LINK_MAX_TTL / 1000) return { problem: 'tampered' };
  return { claims };
}

/** A dev link: the sign-in page on `base` with the token in the fragment. */
export function devSignInLink(base: string, token: string): string {
  const url = new URL('/sign-in', base);
  url.hash = new URLSearchParams({ [DEV_SIGN_IN_KEY]: token }).toString();
  return url.toString();
}

/** What the redeem route needs. */
export interface DevSignInRouteOptions {
  /** The data folder, where the key is (read on every request, so a rotated key refuses old links at once). */
  readonly data: string;
  readonly store: HubStore;
  readonly auth: Pick<Authenticator, 'signInAs'>;
  readonly clock: () => number;
  readonly log: Logger;
}

const RedeemBody = z.object({ token: z.string().min(1).max(4000) });

/**
 * `POST /dev-sign-in` with `{ token }`: a normal sign-in session for the link's person, `{ tokens, to? }`; 401 with
 * `{ reason }` when the link can't be used. Mounted only while dev sign-in links are on.
 */
export class DevSignInRoute implements FileRoute {
  readonly #o: DevSignInRouteOptions;

  constructor(options: DevSignInRouteOptions) {
    this.#o = options;
  }

  async serve(req: IncomingMessage, res: ServerResponse, path: string): Promise<boolean> {
    if (path !== DEV_SIGN_IN_PATH) return false;
    const answer = (status: number, body: unknown): true => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }).end(JSON.stringify(body));
      return true;
    };
    if (req.method !== 'POST') return answer(405, { reason: 'POST the token.' });
    const text = await readBody(req, 8_000);
    let body: z.infer<typeof RedeemBody>;
    try { body = RedeemBody.parse(JSON.parse(text ?? '')); } catch { return answer(400, { reason: DEV_TOKEN_PROBLEMS.malformed }); }
    const from = addressFrom(req.socket.remoteAddress, firstHeader(req.headers['x-forwarded-for']), await proxyTrust(this.#o.store));
    const refuse = (problem: keyof typeof DEV_TOKEN_PROBLEMS, reason = DEV_TOKEN_PROBLEMS[problem]): true => {
      this.#o.log.warn('auth.dev-sign-in.refused', { from, problem });
      return answer(401, { reason, problem });
    };
    const key = readDevLoginKey(this.#o.data);
    if (key === undefined) return refuse('no-key');
    const opened = readDevSignInToken(key, body.token, this.#o.clock());
    if ('problem' in opened) return refuse(opened.problem);
    const person = await findUserByEmail(this.#o.store, opened.claims.email);
    if (person === undefined) return refuse('no-person');
    const device = (firstHeader(req.headers['user-agent']) ?? 'unknown').slice(0, 200);
    const signedIn = await this.#o.auth.signInAs(person.id, device, from);
    if ('refused' in signedIn) return refuse('refused', signedIn.refused);
    this.#o.log.info('auth.signed-in', { user: person.id, method: 'dev-link', link: opened.claims.jti });
    const to = appPath(opened.claims.to);
    return answer(200, { tokens: signedIn.tokens, ...(to === undefined ? {} : { to }) });
  }
}

/** The first value of a header. */
function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/** A request's body as text, or undefined past `max` bytes. */
async function readBody(req: IncomingMessage, max: number): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const bytes = chunk instanceof Uint8Array ? Buffer.from(chunk) : Buffer.from(String(chunk));
    size += bytes.length;
    if (size > max) return undefined;
    chunks.push(bytes);
  }
  return Buffer.concat(chunks).toString('utf8');
}
