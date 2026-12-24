/**
 * Whose a file the hub keeps is, and who sees it when it is first kept: one rule, from where the file came from
 * (`ResourceRecord.source`), for a new file (`HubResourceLibrary`) and for one kept before files had owners
 * (`fillFileOwners`).
 *
 * - A person's upload, and what a run made for a person: theirs, `private` until they share it.
 * - A web page and a context source's file: nobody's, seen by everyone (as their folders' roots allow).
 * - What an agent, a system or the hub put there itself: nobody's, seen by everyone.
 * - A file nobody can be named for (no source kept, or a run that is gone): nobody's, the admins' alone. No owner is
 *   guessed.
 *
 * Who sees a file from then on is `store/visibility.ts`'s `resourceVisible`.
 */
import { HUB_SYSTEM } from '../catalog/availability.ts';
import type { ActorId, ResourceSource, ShareRule } from '@fnloom/core';
import type { StoreSql } from '../store/driver.ts';
import type { ListColumn } from '../store/lists.ts';
import type { HubStore } from '../store/index.ts';
import { resourceVisible, type Viewer } from '../store/visibility.ts';

/** Whose a kept file is and who sees it: the fields of its record. */
export interface FileSharing {
  readonly share: ShareRule;
  readonly owner?: ActorId;
}

const OPEN: ShareRule = { visibility: 'public', with: [] };
const PRIVATE: ShareRule = { visibility: 'private', with: [] };

/** Works out files' first sharing, reading each person and run once. */
export class FileOwners {
  readonly #store: HubStore;
  readonly #people = new Map<ActorId, Promise<boolean>>();
  readonly #runs = new Map<string, Promise<ActorId | undefined>>();

  constructor(store: HubStore) {
    this.#store = store;
  }

  async of(source: ResourceSource | undefined): Promise<FileSharing> {
    switch (source?.from) {
      case 'web': case 'source': return { share: OPEN };
      case 'upload': return this.#by(source.by);
      case 'run': {
        const by = await this.#once(this.#runs, source.run, async () => {
          const run = await this.#store.table('runs').get(source.run);
          return run === undefined ? undefined : (await this.#store.table('turns').get(run.turn))?.user.id ?? run.actor;
        });
        return by === undefined ? { share: PRIVATE } : this.#by(by);
      }
      case 'system': case undefined: return { share: PRIVATE };
    }
  }

  async #by(actor: ActorId): Promise<FileSharing> {
    // an actor the hub no longer has is still who it says: a person's file never opens because their account went
    const person = await this.#once(this.#people, actor, async () => {
      const kind = (await this.#store.table('actors').get(actor))?.kind;
      return kind === undefined || kind === 'user';
    });
    return person ? { owner: actor, share: PRIVATE } : { share: OPEN };
  }

  #once<K, T>(known: Map<K, Promise<T>>, key: K, read: () => Promise<T>): Promise<T> {
    let found = known.get(key);
    if (found === undefined) {
      found = read();
      known.set(key, found);
    }
    return found;
  }
}

/** How many URIs one read checks. */
const CHECKED = 500;
/** The fields a kept file is found by its bytes with. */
const KEPT_BYTES: Readonly<Record<string, ListColumn>> = { system: { column: 'system' }, hash: { column: 'raw', path: '$.hash' } };

/** Which of these kept files a person sees now (a URI the hub keeps no file at is seen by nobody). */
export async function filesSeen(store: HubStore, viewer: Viewer, uris: readonly string[]): Promise<Set<string>> {
  const seen = new Set<string>();
  const all = [...new Set(uris)];
  for (let at = 0; at < all.length; at += CHECKED) {
    const keys = all.slice(at, at + CHECKED);
    const found = await store.lists.find({
      table: 'resources', fields: {}, filters: [], keys, sort: [], offset: 0, limit: keys.length, count: false,
      conditions: [{ sql: (dialect: StoreSql) => resourceVisible(dialect, viewer, 'resources', 'rows') }],
    });
    for (const record of found.items) seen.add(record.uri);
  }
  return seen;
}

/**
 * Whether a person may hand over content by its hash (to keep it as a file, send it in a chat): bytes they uploaded, or
 * bytes the hub keeps no file of, or a file with them that they see. Naming the hash of someone else's file answers as
 * if there were no such content.
 */
export async function mayGiveContent(
  deps: { readonly store: HubStore; readonly content: { uploadedBy?(hash: string, by: ActorId): Promise<boolean> }; readonly sees: (uris: readonly string[]) => Promise<ReadonlySet<string>> },
  hash: string, actor: ActorId,
): Promise<boolean> {
  if (await deps.content.uploadedBy?.(hash, actor) === true) return true;
  let kept = false;
  for (let offset = 0; ; offset += CHECKED) {
    const { items } = await deps.store.lists.find({
      table: 'resources', fields: KEPT_BYTES, filters: [{ field: 'system', op: 'is', value: HUB_SYSTEM }, { field: 'hash', op: 'is', value: hash }], sort: [], offset, limit: CHECKED, count: false,
    });
    kept ||= items.length > 0;
    if (items.length > 0 && (await deps.sees(items.map((record) => record.uri))).size > 0) return true;
    if (items.length < CHECKED) return !kept;
  }
}
