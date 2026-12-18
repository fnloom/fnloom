/**
 * One person or several. The public build is for one person: the hub's **owner**, the first account made (the setup
 * page or `FNLOOM_ADMIN_*` at first start). What involves anyone else is a capability that is off there:
 *
 * - `people.manage`: more than one person. Without it only the owner signs in; another person's password, refresh
 *   token or provider sign-in is refused with a plain reason, and their sessions end at their next call.
 * - `groups.manage`: groups of people. Without it nothing may name a group (a budget, a policy, a rule).
 * - `sharing.people`: sharing with named people and groups. Without it a visibility or a rule is only `private`
 *   (the owner) or `public` (everyone: the owner, their agents and their MCP clients), never `shared` with names.
 *
 * A hub that already has other people (made before, or by an extension that is gone) keeps them and everything they
 * made: nothing is removed. Only the owner signs in, and the admin sees a notice (`peopleNotice`) that says so.
 * The code that manages people, groups and sign-in providers is an extension's (`HubExtension`); the public code only
 * keeps to one person when the capabilities are off. `docs/extending.md` and `docs/install.md` say more.
 */
import { reject } from '@ayepi/core';
import { HUB_OWNER_OPTION, type ActorId, type Capabilities, type CapabilityName, type CapabilityNotice, type UserActor } from '@fnloom/core';
import type { HubStore } from '../store/index.ts';
import { actingAsHub } from '../store/acting.ts';
import { PAGE } from '../store/rows.ts';
import type { EventBus } from '../bus.ts';

/** More than one person. */
export const PEOPLE_MANAGE: CapabilityName = 'people.manage';
/** Groups of people. */
export const GROUPS_MANAGE: CapabilityName = 'groups.manage';
/** Sharing with named people and groups. */
export const SHARING_PEOPLE: CapabilityName = 'sharing.people';

/** What a person who isn't the owner is told when they try to sign in to a one-person hub. */
export const ONE_PERSON_SIGN_IN = 'This hub is for one person, and only its owner signs in. Your account and what you made are kept; ask the owner about fnloom Enterprise, which turns people back on.';

/**
 * The hub's owner, kept in a hub option (`HUB_OWNER_OPTION`) written when the first account is made. A hub from before
 * the option has its owner found once by the rule it always had (the first account made with a password: the setup
 * page or `FNLOOM_ADMIN_*`; else the first person made) and then kept, so a later account never takes it over.
 * Undefined while the hub has no one. Read as the hub (`actingAsHub`): a person's list asks for it (the people list on a
 * hub for one person), and under Postgres row-level security a person's read may read neither the hub's options nor
 * its credentials.
 */
export async function hubOwner(store: HubStore): Promise<UserActor | undefined> {
  return actingAsHub(async () => {
    const kept = await store.table('hubOptions').get(HUB_OWNER_OPTION);
    if (kept?.key === HUB_OWNER_OPTION) {
      const actor = await store.table('actors').get(kept.value.user);
      if (actor?.kind === 'user') return actor;
    }
    const found = await firstAccount(store);
    if (found !== undefined) await keepOwner(store, found.id, Date.now());
    return found;
  });
}

/** Keep `user` as the hub's owner (at first start, as the first account is made). */
export async function keepOwner(store: HubStore, user: ActorId, at: number): Promise<void> {
  await store.table('hubOptions').put({ key: HUB_OWNER_OPTION, value: { user }, setBy: user, updatedAt: at });
}

/** The rule from before the owner was kept: the first account given a password, else the first person made. */
async function firstAccount(store: HubStore): Promise<UserActor | undefined> {
  const { items } = await store.table('credentials').find({ where: { kind: 'password' }, order: [['createdAt', 'asc']], limit: 1 });
  const first = items[0];
  const actor = first === undefined ? undefined : await store.table('actors').get(first.user);
  if (actor?.kind === 'user') return actor;
  const people = await store.table('actors').find({ where: { kind: 'user' }, order: [['createdAt', 'asc']], limit: 1 });
  const earliest = people.items[0];
  return earliest?.kind === 'user' ? earliest : undefined;
}

/** What the people rules read. */
export interface PeopleDeps {
  readonly store: HubStore;
  readonly capabilities: Pick<Capabilities, 'has'>;
}

/**
 * The rules a hub keeps to while its people capabilities are off. Stateless but for the owner, read once (it never
 * changes once someone is there).
 */
export class PeopleRules {
  readonly #deps: PeopleDeps;
  #owner: Promise<UserActor | undefined> | undefined;

  constructor(deps: PeopleDeps) {
    this.#deps = deps;
  }

  /** Whether this hub is for one person (`people.manage` is off). */
  get onePerson(): boolean {
    return !this.#deps.capabilities.has(PEOPLE_MANAGE);
  }

  /**
   * The hub's owner (`hubOwner`), read once it exists. Inside a transaction pass its store: the hub's own would wait
   * for the connection the transaction holds.
   */
  async owner(store: HubStore = this.#deps.store): Promise<UserActor | undefined> {
    const known = await this.#owner;
    if (known !== undefined) return known;
    this.#owner = hubOwner(store);
    const found = await this.#owner;
    if (found === undefined) this.#owner = undefined;
    return found;
  }

  /** Whether this person may sign in and use the hub: anyone with `people.manage`, else only the owner. */
  async maySignIn(user: ActorId, store?: HubStore): Promise<boolean> {
    if (!this.onePerson) return true;
    const owner = await this.owner(store);
    return owner === undefined || owner.id === user;
  }

  /**
   * Why naming these actors (in a sharing list, a rule, a budget or a policy) isn't allowed here, or undefined when it
   * is: another person needs `people.manage`, a group `groups.manage`; with `sharing` (they are who something is shared
   * with) either also needs `sharing.people`. Agents, systems, MCP clients and the hub itself are always fine.
   */
  async othersRefusal(actors: readonly ActorId[], options: { readonly sharing?: boolean } = {}): Promise<string | undefined> {
    const named = [...new Set(actors)];
    if (named.length === 0) return undefined;
    const { capabilities, store } = this.#deps;
    const owner = await this.owner();
    for (const id of named) {
      const actor = await store.table('actors').get(id);
      if (actor?.kind === 'group') {
        if (!capabilities.has(GROUPS_MANAGE)) return 'This hub is for one person, so it has no groups.';
        if (options.sharing === true && !capabilities.has(SHARING_PEOPLE)) return 'This hub is for one person, so things can\'t be shared with groups.';
      } else if (actor?.kind === 'user' && actor.id !== owner?.id) {
        if (!capabilities.has(PEOPLE_MANAGE)) return 'This hub is for one person, so other people can\'t be named here.';
        if (options.sharing === true && !capabilities.has(SHARING_PEOPLE)) return 'This hub is for one person, so things can\'t be shared with other people.';
      }
    }
    return undefined;
  }

  /** Refuse (403 `PEOPLE_OFF`, the reason in words) naming actors `othersRefusal` doesn't allow. */
  async onlyOwn(actors: readonly ActorId[], options: { readonly sharing?: boolean } = {}): Promise<void> {
    const refusal = await this.othersRefusal(actors, options);
    if (refusal !== undefined) throw reject(403, 'PEOPLE_OFF', refusal);
  }

  /**
   * On a hub for one person, the owner is never turned off: nothing there can turn them back on, and a turned-off owner
   * would lock everyone out. An owner found turned off (by an extension's People page before it went, or by hand) is
   * turned back on at start. Answers whether it did.
   */
  async keepOwnerOn(): Promise<boolean> {
    if (!this.onePerson) return false;
    const owner = await this.owner();
    if (owner?.disabled !== true) return false;
    const updated = await this.#deps.store.table('actors').update(owner.id, { disabled: false });
    this.#owner = updated.kind === 'user' ? Promise.resolve(updated) : undefined;
    return true;
  }

  /**
   * End every sign-in of someone the hub doesn't let in now (a kept person on a hub for one person): each session is
   * removed, so its tokens stop working, and `access.ended` ends its live events at once. Run at start and whenever
   * `people.manage` turns off (a license that expired). Answers how many it ended.
   */
  async endKeptSessions(bus: Pick<EventBus, 'publish'>): Promise<number> {
    if (!this.onePerson) return 0;
    const owner = await this.owner();
    if (owner === undefined) return 0;
    const sessions = this.#deps.store.table('authSessions');
    let ended = 0;
    // everyone's but the owner's, never the owner's own: the people before the owner, then after (the `user` index), a
    // page at a time; a page is gone before the next is read, so each read starts at the front again
    for (const others of [{ lt: owner.id }, { gt: owner.id }]) {
      for (;;) {
        const page = await sessions.find({ where: { user: others }, order: [['user', 'asc']], limit: PAGE });
        for (const session of page.items) {
          await sessions.remove(session.id);
          bus.publish('access.ended', { user: session.user, session: session.id });
        }
        ended += page.items.length;
        if (page.cursor === undefined) break;
      }
    }
    return ended;
  }

  /**
   * Which actors a list a person or a model reads shows (the actors and settings lists, pickers, the people and groups
   * lists): on a hub for one person, of the people only the owner and no groups (unless `groups.manage`), so the
   * people it keeps are never named; agents, systems and MCP clients always. Every actor otherwise.
   */
  async shownActors(): Promise<(actor: { readonly id: ActorId; readonly kind: string }) => boolean> {
    if (!this.onePerson) return () => true;
    const owner = await this.owner();
    const groups = this.#deps.capabilities.has(GROUPS_MANAGE);
    return (actor) => (actor.kind === 'user' ? actor.id === owner?.id : actor.kind === 'group' ? groups : true);
  }

  /** Whether the hub shows who-can-see controls: more than one person who can sign in. */
  async severalPeople(): Promise<boolean> {
    if (this.onePerson) return false;
    return (await this.#deps.store.table('actors').count({ kind: 'user', disabled: false })) > 1;
  }

  /**
   * The admin's notice on a one-person hub that has other people (made before, or by an extension that is gone):
   * their accounts and what they made are kept, but only the owner signs in. Undefined otherwise.
   */
  async notice(): Promise<CapabilityNotice | undefined> {
    if (!this.onePerson) return undefined;
    const owner = await this.owner();
    // the people who could sign in besides the owner (the owner counted out only when they are among them)
    const others = (await this.#deps.store.table('actors').count({ kind: 'user', disabled: false })) - (owner !== undefined && !owner.disabled ? 1 : 0);
    if (others < 1) return undefined;
    const them = others === 1 ? '1 other person' : `${others} other people`;
    return {
      level: 'warning',
      text: `This hub has ${them} besides you. fnloom on its own is for one person, so only you can sign in now. Their accounts, chats and everything they made are kept, and nothing is removed. fnloom Enterprise turns people, groups and sharing back on.`,
    };
  }
}
