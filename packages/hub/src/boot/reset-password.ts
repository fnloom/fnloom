/**
 * Recovering an account whose password is lost: whoever runs the hub sets a new password from its data folder, with
 * no sign-in (`fnloom reset-password`, or `harness-hub reset-password` in a deployment). Having the data folder (or the
 * database's settings) is the proof: whoever has it can read everything anyway. The person is the hub's owner unless an
 * email names someone; their password is set (made, for someone who had none, such as an owner who signed in through a
 * provider), every sign-in of theirs ends, and the admin account `fnloom start` keeps for the command line follows
 * (`api/saved-admin.ts`). A person turned off stays off. It works while the hub runs: each of its calls reads the
 * sign-in again, so the person's devices are signed out at their next call. Nothing the running hub hears is published
 * from here (this process is no hub), so their open windows' live events end at the hub's next check of its sockets'
 * sign-ins instead (`BusEventRelay.sweep`, every `SWEEP_EVERY`).
 */
import { existsSync } from 'node:fs';
import type { Logger } from '@ayepi/log';
import { NewPassword, type UserActor } from '@fnloom/core';
import type { HubStore } from '../store/index.ts';
import { HubMeta } from '../store/hub-meta.ts';
import { allRows } from '../store/rows.ts';
import { hubOwner } from '../access/people.ts';
import { findUserByEmail } from '../api/identities.ts';
import { ScryptHasher } from '../api/hash.ts';
import { followSavedAdmin } from '../api/saved-admin.ts';
import type { PasswordHasher } from '../api/index.ts';
import type { HubExtensions } from '../extensions/index.ts';
import type { HubSettings } from './env.ts';
import type { HubModules } from './index.ts';
import { HUB_INFO } from './info.ts';
import { openStore, type Outcome } from './cluster.ts';

/** What a reset did: whose password it set, how many of their sign-ins it ended, and what to tell whoever ran it. */
export interface PasswordReset {
  readonly email: string;
  readonly name: string;
  /** Whether they are the hub's owner. */
  readonly owner: boolean;
  /** How many sign-ins (devices) it ended. */
  readonly signedOut: number;
  /** Their account is turned off: the new password works once an admin turns it back on. */
  readonly disabled: boolean;
  /** Whether they had no password before (one was made). */
  readonly made: boolean;
}

/** Why a reset couldn't be done. */
export interface ResetRefused {
  readonly refused: string;
}

/**
 * Set a person's password in the hub's store: the owner's, or the person `email` names. Their sign-ins end in the same
 * transaction.
 */
export async function resetPassword(store: HubStore, input: { readonly email?: string | undefined; readonly password: string; readonly hasher: PasswordHasher; readonly clock: () => number }): Promise<PasswordReset | ResetRefused> {
  const password = NewPassword.safeParse(input.password);
  if (!password.success) return { refused: `The new password needs ${password.error.issues[0]?.message ?? 'at least 8 characters'}.` };
  const owner = await hubOwner(store);
  const user: UserActor | undefined = input.email === undefined ? owner : await findUserByEmail(store, input.email);
  if (user === undefined) {
    return { refused: input.email === undefined ? 'This hub has no account yet: open it in a browser to make one.' : `No one on this hub signs in as ${input.email}.` };
  }
  const secretHash = await input.hasher.hash(password.data);
  const { made, signedOut } = await store.tx(async (tx) => {
    const credentials = tx.table('credentials');
    const had = await credentials.get({ user: user.id, kind: 'password' });
    if (had === undefined) {
      await credentials.insert({ user: user.id, kind: 'password', secretHash, createdAt: input.clock() });
    } else {
      await credentials.update({ user: user.id, kind: 'password' }, { secretHash });
    }
    const sessions = tx.table('authSessions');
    const theirs = await allRows(sessions, { where: { user: user.id } });
    for (const session of theirs) { await sessions.remove(session.id); }
    return { made: had === undefined, signedOut: theirs.length };
  });
  return { email: user.email, name: user.name, owner: owner?.id === user.id, signedOut, disabled: user.disabled, made };
}

/**
 * `reset-password`: open the hub's store as the hub would (its extensions' drivers too), refuse data a newer version
 * wrote or a data folder with no hub in it, set the password, and make the saved admin account follow. Exit 0 set, 1
 * refused or failed.
 */
export async function resetPasswordHere(options: {
  readonly settings: HubSettings; readonly modules: HubModules; readonly extensions: HubExtensions; readonly log: Logger;
  readonly email?: string | undefined; readonly password: string;
}): Promise<Outcome> {
  const { settings, log } = options;
  const dbFile = settings.hubEnv.FNLOOM_DB_FILE;
  // opening a SQLite file that isn't there would make an empty hub: say there is none instead
  if (settings.extensionsEnv.FNLOOM_STORE === 'sqlite' && (dbFile === ':memory:' || dbFile === '' || !existsSync(dbFile))) {
    return { exit: 1, result: { refused: `There is no hub in ${settings.hubEnv.FNLOOM_DATA} (no ${dbFile}). Point --data at the hub's data folder.` } };
  }
  const store = await openStore(settings, options.modules, options.extensions, log);
  try {
    const meta = store.meta === undefined ? undefined : new HubMeta(store.meta, { version: HUB_INFO.version, clock: Date.now, log });
    await meta?.assertReadable();
    const reset = await resetPassword(store, { email: options.email, password: options.password, hasher: new ScryptHasher(settings.authEnv.FNLOOM_PASSWORD_COST), clock: Date.now });
    if ('refused' in reset) return { exit: 1, result: { ...reset } };
    const savedAdmin = await followSavedAdmin(settings.hubEnv.FNLOOM_DATA, reset.email, options.password);
    return { exit: 0, result: { ...reset, savedAdmin } };
  } finally {
    await store.close().catch(() => undefined);
  }
}

/**
 * The whole command from settings `values` (the environment, `.env`, and `FNLOOM_DATA` for the data folder): load
 * the settings, license and extensions as the hub's own start does, then `resetPasswordHere`. The CLI's
 * `fnloom reset-password` and the hub's `reset-password` one-shot both run this.
 */
export async function resetPasswordFrom(values: Readonly<Record<string, unknown>>, input: { readonly email?: string | undefined; readonly password: string }, given?: Logger): Promise<Outcome> {
  const log = given ?? (await import('@ayepi/log')).logger;
  const { loadHub } = await import('./load.ts');
  const { hubModules } = await import('./modules.ts');
  const { settings, extensions } = await loadHub(values, log);
  return resetPasswordHere({ settings, modules: hubModules(), extensions, log, ...input });
}
