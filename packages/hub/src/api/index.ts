/**
 * The api module: the ayepi server for the web API (`hubWebSpec`) and the link (`hubLinkSpec` on `/link`), sign-in in
 * a password or an identity provider an extension adds (`api/identity-providers.ts`), realtime events relayed from the bus, files and content
 * refs (`@ayepi/files`), web push, secrets, and serving the built web app.
 *
 * Owner: the api lane (with boot). `ScryptHasher` (`api/hash.ts`), `HubAuthenticator` (`api/auth.ts`), `SignInHandoffs` (`api/handoff.ts`),
 * `FileContentStore` (`api/files.ts`), `WebPushService` (`api/push.ts`), `BusEventRelay` (`api/events.ts`),
 * `AesSecretVault` (`api/secrets.ts`) and the web API plugins (`api/web/*`). Notifications belong to the chat
 * module (`NotificationService`), which pushes through `PushService`.
 */
import type { PushExtras } from './push.ts';
import type { EmitFn, WsConn } from '@ayepi/core';
import type { Listener, WebSockets } from './events.ts';
import type { AccessClaims, ActorId, AuthSessionId, ContentRef, HubWebSpec, Notification, SecretId, SetupState, SignedInDevice, Tokens, UserActor, UserView } from '@fnloom/core';
import type { HubStore } from '../store/index.ts';
import type { HubEvents } from '../bus.ts';

/** Hashes and checks passwords (scrypt). Its own interface so the algorithm can change without touching callers. */
export interface PasswordHasher {
  hash(password: string): Promise<string>;
  verify(password: string, hash: string): Promise<boolean>;
}

/** A sign-in refused with the reason in words, for the person. */
export interface SignInRefused {
  readonly refused: string;
}

/** What a sign-in through an identity provider came to: a session, or the reason it was refused. */
export type ExternalSignIn = { readonly tokens: Tokens } | SignInRefused;

/**
 * An identity provider's part of a sign-in (`signInWith`): in the given store (one transaction), find, make or sync the
 * person its verified claims name, or refuse with the reason.
 */
export type ExternalLink = (store: HubStore) => Promise<{ readonly user: UserActor } | SignInRefused>;

/**
 * What a password sign-in came to: tokens; refused with a reason only once the password was right (this person can't
 * sign in here); undefined for a wrong email or password (the same answer for both).
 */
export type PasswordSignIn = Tokens | SignInRefused | undefined;

/**
 * What changing your own password did: how many of your other devices it signed out, or why it was refused: the
 * current password is wrong, the account has no password sign-in, an admin is acting as you, or the sign-in asking
 * has ended.
 */
export type PasswordChangeOutcome = { readonly signedOut: number } | { readonly refused: 'wrong' | 'no-password' | 'acting' | 'signed-out' };

/**
 * Sign-in: one admin account made on first start (the hub's owner), passwords (only the owner's while an identity
 * provider takes over sign-in), and identity providers. Without `people.manage` only the owner signs in.
 */
export interface Authenticator {
  setup(): Promise<SetupState>;
  /**
   * Make a new one-time setup code while the hub has no one (the code the setup page asks for; the hub prints it to
   * its log); undefined once someone is there. Each call replaces the last code.
   */
  openSetup(): Promise<string | undefined>;
  /** Whether this is the current setup code. */
  setupMatches(code: string): boolean;
  /** Make the admin account with the setup code; refused (`undefined`) once one exists or for a wrong code. */
  createAdmin(input: { email: string; name: string; password: string; setup: string; device: string }): Promise<Tokens | undefined>;
  /** Tokens for a good email and password, `undefined` otherwise (the same answer for an unknown email and a bad password). */
  /** A password sign-in; `from`, the client's address, goes into the auditable events. */
  signIn(input: { email: string; password: string; device: string; from?: string | undefined }): Promise<PasswordSignIn>;
  /** New tokens for a refresh token. A refresh token used twice revokes its session (it was stolen or replayed). */
  refresh(refresh: string): Promise<Tokens | undefined>;
  signOut(claims: AccessClaims): Promise<void>;
  /** The user for verified claims, or undefined once the session is revoked or the user is disabled. */
  user(claims: AccessClaims): Promise<UserView | undefined>;
  /** Whether this person may sign in with a password now (while a provider takes over sign-in, only the owner). */
  passwordAllowed(user: { readonly id: ActorId }): Promise<boolean>;
  /**
   * Sign in through an identity provider: `link` names the person in one store transaction, then a session opens as a
   * password sign-in's does; refused for a person turned off, or anyone but the owner on a one-person hub.
   */
  signInWith(link: ExternalLink, device: string, from?: string): Promise<ExternalSignIn>;
  /** Sign this person in on another device (a one-tap phone sign-in link someone signed in made); refused as `signInWith` is. */
  signInAs(user: ActorId, device: string, from?: string): Promise<ExternalSignIn>;
  /** Change your own password (the current one checked first); your other sign-ins end. `from`: the client's address, for the auditable event. */
  changePassword(claims: AccessClaims, input: { current: string; password: string; from?: string | undefined }): Promise<PasswordChangeOutcome>;
  /** Your sign-ins that haven't expired, as devices, the last seen first. */
  signedInDevices(claims: AccessClaims): Promise<SignedInDevice[]>;
  /** End one sign-in of yours: 1, or `undefined` when it isn't yours (or is gone). */
  signOutDevice(claims: AccessClaims, device: AuthSessionId): Promise<number | undefined | { refused: 'acting' }>;
  /** End every sign-in of yours but the one asking; how many ended. */
  signOutOtherDevices(claims: AccessClaims): Promise<number | { refused: 'acting' }>;
}

/** Content refs: bytes stored once by hash, read in chunks, uploaded by presigned URL. */
export interface ContentStore {
  put(bytes: Uint8Array, mime: string): Promise<ContentRef>;
  /** Whether the bytes of a ref are stored. */
  has(ref: ContentRef): Promise<boolean>;
  read(ref: ContentRef, offset: number, length: number): Promise<Uint8Array>;
  /** The bytes stored under a hash, as a stream, with their size and type; undefined when none are. */
  open(hash: string): Promise<{ stream: ReadableStream<Uint8Array>; size: number; mime: string } | undefined>;
  /** A presigned upload; `finish` hashes it into a content ref. Refused above the hub's upload limit. */
  presignUpload(input: { mime: string; size: number }): Promise<{ url: string; upload: string }>;
  /**
   * Hash a finished upload into a content ref. Refused when it is missing or isn't the size that was declared. `by`:
   * the person who uploaded it, remembered so what they hand over later can be checked as theirs (`uploadedBy`).
   */
  finish(upload: string, by?: ActorId): Promise<ContentRef>;
  /** Whether this person uploaded these bytes (a finished upload of theirs hashed to it). Absent: the store doesn't remember. */
  uploadedBy?(hash: string, by: ActorId): Promise<boolean>;
  /** How many bytes are stored under a hash, read from the store (not from what anyone declared); undefined when none are. */
  size?(hash: string): Promise<number | undefined>;
  /** A presigned download that saves as `name`, good for `ttl` ms (the hub's `FNLOOM_PRESIGN_TTL` when not given). */
  presignDownload(ref: ContentRef, name: string, ttl?: number): Promise<string>;
  /**
   * Delete the bytes stored under a hash (a context source's absolute removal, once nothing else keeps them); false when
   * none were. Absent on a store that can't delete.
   */
  remove?(hash: string): Promise<boolean>;
  /**
   * Hash big bytes somewhere else (the hub's workers): `hash` answers a hash, or undefined to hash here as before.
   * Absent on a store that always hashes itself.
   */
  useHasher?(hash: (bytes: Uint8Array) => Promise<string | undefined>): void;
}

/** Web push (VAPID): sends a notification to a user's subscribed browsers. Subscriptions the browser dropped are removed. */
export interface PushService {
  publicKey(): string;
  /** Push a notification to every device the person subscribed; `extras` adds to what it carries (`hub/notify_me`). */
  send(user: ActorId, notification: Notification, extras?: PushExtras): Promise<{ sent: number; gone: number }>;
}

/** The web API's typed event emitter (its `session` and `user` events). */
export type WebEmit = EmitFn<HubWebSpec>;

/**
 * Relays bus events to browsers as `session` / `user` web events, each to the people it is for. The event guards tell it
 * who each socket listens as (`listen`); when a person's access ends (`access.ended`) it ends their sockets with
 * `sockets.close`. `start` returns the stop.
 */
export interface EventRelay {
  listen(conn: WsConn, who: Listener): void;
  start(emit: WebEmit, sockets: WebSockets): () => void;
  /**
   * Hear each event stored in the hub's log, here or on another hub on the same data (`event`: its seq and name), for
   * the live tail. Absent: the tail hears only this hub's.
   */
  onStored?(listener: (event: HubEvents['event']) => void): () => void;
}

/** Secrets (provider keys) encrypted at rest. Only ids leave the hub; the plain value is read where it is used. */
export interface SecretVault {
  /** Encrypt and store a value; returns its id. */
  store(input: { name: string; owner: ActorId; value: string }): Promise<SecretId>;
  /** Decrypt a stored value; undefined when there is no such secret. */
  reveal(id: SecretId): Promise<string | undefined>;
  remove(id: SecretId): Promise<boolean>;
  /**
   * The same secrets through another store: a transaction's (`HubStore.tx`), so a sealed value's row commits or rolls
   * back with the rows that point at it. Absent: the secrets live elsewhere and are written outside the transaction.
   */
  within?(store: HubStore): SecretVault;
}
