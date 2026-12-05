/**
 * Who the store's reads are made for: a person, or the hub itself (the default). A database that keeps rows apart by
 * who reads them (Postgres row-level security, an extension's store driver) reads this when it hands out a
 * connection, so a list read for a person returns only that person's rows even if the list's own filter were wrong.
 * SQLite ignores it: every read there is the app's own filter.
 *
 * Only reads made for a person run as that person: the hub enters `actingAs` around its person-facing reads (the
 * lists, a person's own records) and nothing else. A driver applies the person to plain reads outside a transaction
 * only; transactions and writes always run as the hub, so a hub computation that happens during a person's read (a
 * budget sum, an index update, a model call's bookkeeping) never silently misses rows. Work the hub does for itself
 * inside a person's read leaves the person scope with `actingAsHub`.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { ActorId } from '@fnloom/core';

/** A person the store's reads are made for. */
export interface ActingPerson {
  readonly actor: ActorId;
  /** The person is an admin, as the hub read their role for this request (they see every row). */
  readonly admin?: boolean;
}

/** Who reads: a person, or the hub (`undefined` in the storage). */
const current = new AsyncLocalStorage<ActingPerson | undefined>();

/** Run `work` with the store's reads made for a person. */
export function actingAs<T>(person: ActingPerson, work: () => T): T {
  return current.run({ actor: person.actor, ...(person.admin === true ? { admin: true } : {}) }, work);
}

/** Run a signed-in person's read (`UserView`-like: their id and role) as them. */
export function readingFor<T>(user: { readonly id: ActorId; readonly role: string }, work: () => T): T {
  return actingAs({ actor: user.id, admin: user.role === 'admin' }, work);
}

/** Run `work` as the hub (inside a person's read: the hub's own bookkeeping, which must see every row). */
export function actingAsHub<T>(work: () => T): T {
  return current.getStore() === undefined ? work() : current.run(undefined, work);
}

/** The person the store's reads are made for right now; `undefined` when the hub reads. */
export function acting(): ActingPerson | undefined {
  return current.getStore();
}
