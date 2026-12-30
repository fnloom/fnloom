/**
 * Sign-in: a password, or an identity provider an extension adds (`signInWith`, `api/identity-providers.ts`). The
 * first start makes one admin account, the hub's owner (from the setup page, or from `FNLOOM_ADMIN_EMAIL` /
 * `FNLOOM_ADMIN_PASSWORD`). The setup page needs the one-time setup code the hub makes when it starts with no one in
 * it (`announceSetup`: printed to its log as a link and written to the data folder), so nobody else who can reach the
 * hub's port can make themselves its admin first. While a provider takes over sign-in (`takesOverPasswords`), that
 * first admin is the only one who signs in with a password (break-glass). Without `people.manage` the hub is for one
 * person (`access/people.ts`): only the owner signs in, and anyone else's sign-in, refresh and session is refused.
 * Every browser that signs in, either way, gets an `AuthSession`: a
 * short access token (an HS256 JWT from `@ayepi/auth`) carrying the session and its version, and a refresh token stored
 * only as a hash. Revoking bumps or removes the session, so every request (`user`) sees it at once.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Logger } from '@ayepi/log';
import { signJwt } from '@ayepi/auth/server';
import {
  AccessClaims, mintId, ROTATED_KEPT, UserView, type ActorId, type AuthSession, type AuthSessionId, type IdRandom, type SetupState, type SignedInDevice, type SignInOption, type Tokens, type UserActor,
} from '@fnloom/core';
import type { HubStore } from '../store/index.ts';
import type { Authenticator, ExternalLink, ExternalSignIn, PasswordChangeOutcome, PasswordHasher, PasswordSignIn } from './index.ts';
import { sha256Hex } from '../link/keys.ts';
import { knownZone } from '../execution/time.ts';
import type { HubIdentityService } from '../boot/identity.ts';
import type { AccessEndedWhy, EventBus } from '../bus.ts';
import { allRows } from '../store/rows.ts';
import { findUserByEmail, normalEmail } from './identities.ts';
import { keepOwner, ONE_PERSON_SIGN_IN, PeopleRules } from '../access/people.ts';

/** Who access tokens come from and are for; the bearer middleware checks both. */
export const ACCESS_TOKEN = { issuer: 'harness-hub', audience: 'web' } as const;

/** What the authenticator needs. */
export interface AuthOptions {
  readonly store: HubStore;
  readonly hasher: PasswordHasher;
  readonly secret: string;
  /** Access token lifetime. */
  readonly accessTtl: number;
  /** A session not refreshed for this long ends. */
  readonly refreshTtl: number;
  /** The hub's display name and version, for the sign-in and setup page. */
  readonly identity: Pick<HubIdentityService, 'identity'>;
  readonly clock: () => number;
  readonly random?: IdRandom;
  /** The other ways to sign in the sign-in page offers (the identity providers that are on), read when it asks. */
  readonly options?: () => readonly SignInOption[];
  /** Whether an identity provider takes over sign-in now: then only the owner (break-glass) signs in with a password. */
  readonly takeover?: () => boolean;
  /** One person or several (`people.manage`); one person when not given. */
  readonly people?: PeopleRules;
  /** Told when a sign-in ends (`access.ended`: signed out, revoked, or its refresh token stolen), so its live events stop. */
  readonly bus?: Pick<EventBus, 'publish'>;
}

const sameHash = (a: string, b: string): boolean => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** The hub's authenticator: passwords and identity providers, both ending in a sign-in session. */
export class HubAuthenticator implements Authenticator {
  readonly #o: AuthOptions;
  readonly #people: PeopleRules;
  /** A hash to check against when the email is unknown, so both answers take as long. */
  #decoy: Promise<string> | undefined;
  /** The current setup code's hash; undefined while there is none (before `openSetup`, or once the admin is made). */
  #setupHash: string | undefined;

  constructor(options: AuthOptions) {
    this.#o = options;
    this.#people = options.people ?? new PeopleRules({ store: options.store, capabilities: { has: () => false } });
  }

  /** Whether an identity provider takes over sign-in (then only the owner keeps a password, as break-glass). */
  get takenOver(): boolean {
    return this.#o.takeover?.() ?? false;
  }

  async setup(): Promise<SetupState> {
    const { name, version } = await this.#o.identity.identity();
    return { needsAdmin: !(await this.#hasUsers()), name, version, signInOptions: [...(this.#o.options?.() ?? [])] };
  }

  async openSetup(): Promise<string | undefined> {
    if (await this.#hasUsers()) {
      this.#setupHash = undefined;
      return undefined;
    }
    const code = randomBytes(SETUP_CODE_BYTES).toString('hex');
    this.#setupHash = sha256Hex(code);
    return code;
  }

  setupMatches(code: string): boolean {
    return this.#setupHash !== undefined && sameHash(sha256Hex(code.trim()), this.#setupHash);
  }

  async createAdmin(input: { email: string; name: string; password: string; setup: string; device: string }): Promise<Tokens | undefined> {
    if (!this.setupMatches(input.setup)) { return undefined; }
    const tokens = await this.#makeAdmin(input);
    if (tokens !== undefined) {
      this.#setupHash = undefined;
      // making the first admin signs them in
      this.#o.bus?.publish('auth.signed-in', { user: tokens.user.id, method: 'password', device: input.device });
    }
    return tokens;
  }

  /**
   * Make the admin account unless someone is there already, signed in on `device` (none: made from the environment,
   * with nobody to hand tokens to, so no sign-in that would only sit in their list of devices).
   */
  async #makeAdmin<D extends string | undefined>(input: { email: string; name: string; password: string; device: D; timeZone?: string | undefined }): Promise<(D extends string ? Tokens : UserActor) | undefined>;
  async #makeAdmin(input: { email: string; name: string; password: string; device: string | undefined; timeZone?: string | undefined }): Promise<Tokens | UserActor | undefined> {
    const secretHash = await this.#o.hasher.hash(input.password);
    return this.#o.store.tx(async (store) => {
      if (await this.#hasUsers(store)) { return undefined; }
      const now = this.#o.clock();
      const user: UserActor = {
        id: mintId('actor', this.#o.random), kind: 'user', name: input.name, about: '', email: normalEmail(input.email), role: 'admin',
        createdAt: now, disabled: false, ...(input.timeZone !== undefined && knownZone(input.timeZone) ? { timeZone: input.timeZone } : {}),
      };
      await store.table('actors').insert(user);
      await store.table('credentials').insert({ user: user.id, kind: 'password', secretHash, createdAt: now });
      // the first account is the hub's owner for good: the one person a hub without people.manage lets in
      await keepOwner(store, user.id, now);
      return input.device === undefined ? user : this.#openSession(store, user, input.device);
    });
  }

  /**
   * Make the admin from the environment on first start, in `timeZone` (the machine's, so a time they give without a
   * zone is read as theirs; one the platform doesn't know is left out, and reads as UTC); does nothing once a user exists.
   */
  async bootstrap(input: { email: string; password: string; timeZone?: string | undefined }): Promise<boolean> {
    const name = input.email.split('@')[0] ?? input.email;
    return (await this.#makeAdmin({ ...input, name, device: undefined })) !== undefined;
  }

  async signIn(input: { email: string; password: string; device: string; from?: string | undefined }): Promise<PasswordSignIn> {
    const from = input.from === undefined ? {} : { from: input.from };
    const user = await findUserByEmail(this.#o.store, input.email);
    const credential = user === undefined ? undefined : await this.#o.store.table('credentials').get({ user: user.id, kind: 'password' });
    if (user === undefined || credential === undefined || user.disabled || !(await this.passwordAllowed(user))) {
      await this.#o.hasher.verify(input.password, await this.#decoyHash());
      this.#o.bus?.publish('auth.sign-in-refused', { method: 'password', reason: user === undefined ? 'no such person' : 'no password sign-in for this person', ...from });
      return undefined;
    }
    if (!(await this.#o.hasher.verify(input.password, credential.secretHash))) {
      this.#o.bus?.publish('auth.sign-in-refused', { method: 'password', reason: 'wrong password', ...from });
      return undefined;
    }
    // the password is right: only now may the answer say this person can't sign in here
    if (!(await this.#people.maySignIn(user.id))) {
      this.#o.bus?.publish('auth.sign-in-refused', { method: 'password', reason: 'one person: not the owner', ...from });
      return { refused: ONE_PERSON_SIGN_IN };
    }
    const tokens = await this.#openSession(this.#o.store, user, input.device);
    this.#o.bus?.publish('auth.signed-in', { user: user.id, method: 'password', device: input.device, ...from });
    return tokens;
  }

  /** Whether this person may sign in with a password: anyone with one, unless a provider takes over sign-in; then the owner only. */
  async passwordAllowed(user: Pick<UserActor, 'id'>): Promise<boolean> {
    return !this.takenOver || (await this.#people.owner())?.id === user.id;
  }

  /**
   * A sign-in through an identity provider: `link` names the person in one transaction (finding, making or syncing
   * them, as the provider decides) or refuses, then a session opens like a password sign-in's. Refused too for a
   * person turned off, or anyone but the owner on a one-person hub.
   */
  async signInWith(link: ExternalLink, device: string, address?: string): Promise<ExternalSignIn> {
    const from = address === undefined ? {} : { from: address };
    let signedIn: ExternalSignIn & { user?: UserActor };
    try {
      signedIn = await this.#o.store.tx(async (store): Promise<ExternalSignIn & { user?: UserActor }> => {
        const linked = await link(store);
        // a refusal after the link wrote anything (a new account, an identity, memberships) throws, so the transaction
        // rolls back and the hub keeps nothing of a sign-in it refused
        if ('refused' in linked) throw new LinkRefused(linked.refused);
        const { user } = linked;
        if (user.disabled) throw new LinkRefused(`${user.name}'s account is turned off. Ask an admin to turn it back on.`);
        if (!(await this.#people.maySignIn(user.id, store))) throw new LinkRefused(ONE_PERSON_SIGN_IN);
        return { tokens: await this.#openSession(store, user, device), user };
      });
    } catch (error) {
      if (!(error instanceof LinkRefused)) throw error;
      signedIn = { refused: error.message };
    }
    // told once the transaction committed
    if ('refused' in signedIn) {
      this.#o.bus?.publish('auth.sign-in-refused', { method: 'external', reason: signedIn.refused, ...from });
      return signedIn;
    }
    const { user, ...answer } = signedIn;
    if (user !== undefined) this.#o.bus?.publish('auth.signed-in', { user: user.id, method: 'external', device, ...from });
    return answer;
  }

  /**
   * A sign-in someone already signed in made for this person (a one-tap phone sign-in link, `api/phone-sign-in.ts`):
   * a session opens as a password sign-in's does. Refused for a person turned off or gone, or anyone but the owner on
   * a one-person hub.
   */
  async signInAs(id: ActorId, device: string, address?: string): Promise<ExternalSignIn> {
    const from = address === undefined ? {} : { from: address };
    const signedIn = await this.#o.store.tx(async (store): Promise<ExternalSignIn & { user?: UserActor }> => {
      const user = await this.#activeUser(id, store);
      if (user === undefined) return { refused: 'That account can’t sign in now. Sign in with your password instead.' };
      return { tokens: await this.#openSession(store, user, device), user };
    });
    if ('refused' in signedIn) {
      this.#o.bus?.publish('auth.sign-in-refused', { method: 'link', reason: signedIn.refused, ...from });
      return signedIn;
    }
    const { user, ...answer } = signedIn;
    if (user !== undefined) this.#o.bus?.publish('auth.signed-in', { user: user.id, method: 'link', device, ...from });
    return answer;
  }

  async refresh(refresh: string): Promise<Tokens | undefined> {
    const parsed = parseRefresh(refresh);
    if (parsed === undefined) { return undefined; }
    // One transaction, so two refreshes racing with the same token can't both rotate it.
    const ended: AuthSession[] = [];
    const tokens = await this.#o.store.tx((store) => this.#rotate(store, parsed, (session) => { ended.push(session); }));
    for (const session of ended) { this.#ended(session.user, session.id); }
    return tokens;
  }

  async #rotate(store: HubStore, parsed: RefreshParts, end: (session: AuthSession) => void): Promise<Tokens | undefined> {
    const sessions = store.table('authSessions');
    const session = await sessions.get(parsed.session);
    if (session === undefined) { return undefined; }
    const now = this.#o.clock();
    const hash = sha256Hex(parsed.secret);
    if (!sameHash(hash, session.refreshHash)) {
      // A refresh token this session rotated away from was used: someone else has had it. End the session. Any other
      // secret is only refused, so knowing a session's id isn't enough to sign it out.
      if ((session.rotatedHashes ?? []).some((old) => sameHash(hash, old))) {
        await sessions.remove(session.id);
        end(session);
      }
      return undefined;
    }
    if (now - session.lastSeenAt > this.#o.refreshTtl) {
      await sessions.remove(session.id);
      end(session);
      return undefined;
    }
    const user = await this.#activeUser(session.user, store);
    if (user === undefined) {
      // a person the hub no longer lets in: the sign-in ends, rather than waiting to be refused again
      if ((await store.table('actors').get(session.user))?.kind === 'user') {
        await sessions.remove(session.id);
        end(session);
      }
      return undefined;
    }
    const secret = this.#secret();
    const rotatedHashes = [session.refreshHash, ...(session.rotatedHashes ?? [])].slice(0, ROTATED_KEPT);
    const updated = await sessions.update(session.id, { refreshHash: sha256Hex(secret), rotatedHashes, lastSeenAt: now });
    return this.#tokens(updated, user, secret);
  }

  async signOut(claims: AccessClaims): Promise<void> {
    await this.#o.store.table('authSessions').remove(claims.session);
    this.#ended(claims.actor, claims.session);
  }

  async user(claims: AccessClaims): Promise<UserView | undefined> {
    const session = await this.#o.store.table('authSessions').get(claims.session);
    if (session?.version !== claims.version || session.user !== claims.actor) { return undefined; }
    const user = await this.#activeUser(session.user);
    if (user === undefined) {
      // someone the hub no longer lets in (turned off, or kept on a hub for one person): their sign-in ends here, so its
      // tokens stop and its live events end, rather than only being refused call by call
      const actor = await this.#o.store.table('actors').get(session.user);
      if (actor?.kind === 'user') {
        await this.#o.store.table('authSessions').remove(session.id);
        this.#ended(session.user, session.id);
      }
      return undefined;
    }
    return UserView.parse(user);
  }

  /** Revoke every token of a session that is still signed in (its refresh token keeps working). */
  async revokeAccess(session: AuthSessionId): Promise<void> {
    const sessions = this.#o.store.table('authSessions');
    const current = await sessions.get(session);
    if (current !== undefined) {
      await sessions.update(session, { version: current.version + 1 });
      this.#ended(current.user, session);
    }
  }

  /**
   * Change a person's own password from a sign-in of theirs: the current password is checked first, then the new one
   * replaces it and every other sign-in of theirs ends (their other devices are signed out; this one stays). Refused
   * while an admin acts as them, and for someone with no password sign-in (none set, or a provider takes over sign-in
   * and they aren't the owner).
   */
  async changePassword(claims: AccessClaims, input: { current: string; password: string; from?: string | undefined }): Promise<PasswordChangeOutcome> {
    const session = await this.#o.store.table('authSessions').get(claims.session);
    if (session?.user !== claims.actor) return { refused: 'signed-out' };
    if (session.actingAs !== undefined) return { refused: 'acting' };
    const user = await this.#activeUser(claims.actor);
    const credential = user === undefined ? undefined : await this.#o.store.table('credentials').get({ user: user.id, kind: 'password' });
    if (user === undefined || credential === undefined || !(await this.passwordAllowed(user))) return { refused: 'no-password' };
    if (!(await this.#o.hasher.verify(input.current, credential.secretHash))) return { refused: 'wrong' };
    const secretHash = await this.#o.hasher.hash(input.password);
    const ended = await this.#o.store.tx(async (store) => {
      await store.table('credentials').update({ user: user.id, kind: 'password' }, { secretHash });
      return this.#removeSessions(store, user.id, claims.session);
    });
    for (const one of ended) { this.#ended(one.user, one.id, 'password changed'); }
    this.#o.bus?.publish('auth.password-changed', { user: user.id, signedOut: ended.length, ...(input.from === undefined ? {} : { from: input.from }) });
    return { signedOut: ended.length };
  }

  /** The devices signed in to this person's account (their sign-ins that haven't expired), the last seen first. */
  async signedInDevices(claims: AccessClaims): Promise<SignedInDevice[]> {
    const now = this.#o.clock();
    const sessions = await allRows(this.#o.store.table('authSessions'), { where: { user: claims.actor } });
    return sessions
      .filter((session) => now - session.lastSeenAt <= this.#o.refreshTtl)
      .sort((a, b) => b.lastSeenAt - a.lastSeenAt || b.createdAt - a.createdAt)
      .map((session) => ({ id: session.id, device: session.device, signedInAt: session.createdAt, lastSeenAt: session.lastSeenAt, current: session.id === claims.session }));
  }

  /**
   * Sign one of this person's devices out (their own sign-in; this one too, which is signing out): its tokens stop and
   * its live events end. `undefined` for a sign-in that isn't theirs (or is gone); refused while an admin acts as them.
   */
  async signOutDevice(claims: AccessClaims, device: AuthSessionId): Promise<number | undefined | { refused: 'acting' }> {
    const sessions = this.#o.store.table('authSessions');
    if ((await sessions.get(claims.session))?.actingAs !== undefined) return { refused: 'acting' };
    const session = await sessions.get(device);
    if (session?.user !== claims.actor) return undefined;
    if (!(await sessions.remove(session.id))) return undefined;
    this.#ended(session.user, session.id, session.id === claims.session ? undefined : 'signed out from another device');
    return 1;
  }

  /** Sign out every device of this person's but the one asking; how many went. Refused while an admin acts as them. */
  async signOutOtherDevices(claims: AccessClaims): Promise<number | { refused: 'acting' }> {
    const current = await this.#o.store.table('authSessions').get(claims.session);
    if (current?.user !== claims.actor) return 0;
    if (current.actingAs !== undefined) return { refused: 'acting' };
    const ended = await this.#o.store.tx((store) => this.#removeSessions(store, claims.actor, claims.session));
    for (const one of ended) { this.#ended(one.user, one.id, 'signed out from another device'); }
    return ended.length;
  }

  /** Remove every sign-in of `user` but `keep` (in the caller's transaction); the ones removed, to be told once it commits. */
  async #removeSessions(store: HubStore, user: ActorId, keep: AuthSessionId | undefined): Promise<AuthSession[]> {
    const sessions = store.table('authSessions');
    const others = (await allRows(sessions, { where: { user } })).filter((session) => session.id !== keep);
    for (const session of others) { await sessions.remove(session.id); }
    return others;
  }

  /** Tell the hub a sign-in ended (after the change is stored, so a check that reads it next sees it gone). */
  #ended(user: AuthSession['user'], session: AuthSessionId, why?: AccessEndedWhy): void {
    this.#o.bus?.publish('access.ended', { user, session, ...(why === undefined ? {} : { why }) });
  }

  async #openSession(store: HubStore, user: UserActor, device: string): Promise<Tokens> {
    const now = this.#o.clock();
    const secret = this.#secret();
    const session = await store.table('authSessions').insert({
      id: mintId('authSession', this.#o.random), user: user.id, version: 1, refreshHash: sha256Hex(secret), device, createdAt: now, lastSeenAt: now,
    });
    return this.#tokens(session, user, secret);
  }

  #tokens(session: AuthSession, user: UserActor, secret: string): Tokens {
    const claims = AccessClaims.parse({ actor: user.id, session: session.id, version: session.version });
    const { token } = signJwt(claims, { secret: this.#o.secret, expiresIn: Math.floor(this.#o.accessTtl / 1000), ...ACCESS_TOKEN });
    return { access: token, refresh: `${session.id}.${secret}`, expiresIn: this.#o.accessTtl, user: UserView.parse(user) };
  }

  #secret(): string {
    return randomBytes(32).toString('base64url');
  }

  #decoyHash(): Promise<string> {
    this.#decoy ??= this.#o.hasher.hash(randomBytes(16).toString('hex'));
    return this.#decoy;
  }

  async #hasUsers(store: HubStore = this.#o.store): Promise<boolean> {
    return (await store.table('actors').count({ kind: 'user' })) > 0;
  }

  /** The person, while they may use the hub: not turned off, and the owner on a one-person hub. */
  async #activeUser(id: string, store: HubStore = this.#o.store): Promise<UserActor | undefined> {
    const actor = await store.table('actors').get(id);
    return actor?.kind === 'user' && !actor.disabled && (await this.#people.maySignIn(actor.id, store)) ? actor : undefined;
  }
}

/** A refused external sign-in, thrown inside its transaction so whatever the link wrote is rolled back. */
class LinkRefused extends Error {}

/** How many random bytes a setup code has (written as hex, twice as many characters). */
const SETUP_CODE_BYTES = 10;

/** How many expired sign-ins one statement of the sweep removes at most. */
const SWEEP_STEP = 10_000;

/**
 * Remove the sign-ins whose refresh token has expired (last seen longer ago than the refresh lifetime): nobody can use
 * them again, and nothing else removes one that is never refreshed. In bounded steps, never read into the hub. Returns
 * how many went.
 */
export async function sweepAuthSessions(store: Pick<HubStore, 'table'>, now: number, refreshTtl: number): Promise<number> {
  let removed = 0;
  for (;;) {
    const step = await store.table('authSessions').removeWhere({ lastSeenAt: { lt: now - refreshTtl } }, { limit: SWEEP_STEP });
    removed += step;
    if (step < SWEEP_STEP) return removed;
  }
}

/** The file in the data folder the setup code is written to while the hub has no one. */
export const SETUP_FILE = 'setup-code.txt';

/** The page a setup link opens, with the code filled in. */
export function setupLink(hubUrl: string, code: string): string {
  const url = new URL('/sign-in', hubUrl);
  url.searchParams.set('setup', code);
  return url.toString();
}

/**
 * At start: while the hub has no one, make a setup code, write it to `file` (only this account can read it) and print
 * the setup link to the log, so whoever runs the hub can make the admin. Once someone is there, remove the file.
 */
export async function announceSetup(auth: Pick<Authenticator, 'openSetup'>, options: { readonly file: string; readonly hubUrl: string; readonly log: Logger }): Promise<void> {
  const code = await auth.openSetup();
  // removed first either way: a mode only applies to a file being made
  await rm(options.file, { force: true });
  if (code === undefined) { return; }
  // a data folder not made yet (a first start, a fresh checkout) still gets the code
  await mkdir(dirname(options.file), { recursive: true });
  await writeFile(options.file, `${code}\n`, { mode: 0o600 });
  options.log.warn('auth.setup.waiting', { link: setupLink(options.hubUrl, code), file: options.file, note: 'Open the link to make the admin account. The code works once.' });
}

/** A refresh token is `<session id>.<secret>`. */
interface RefreshParts {
  readonly session: string;
  readonly secret: string;
}

function parseRefresh(refresh: string): RefreshParts | undefined {
  const dot = refresh.lastIndexOf('.');
  if (dot <= 0 || dot === refresh.length - 1) { return undefined; }
  return { session: refresh.slice(0, dot), secret: refresh.slice(dot + 1) };
}
