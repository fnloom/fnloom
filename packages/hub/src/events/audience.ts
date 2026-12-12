/**
 * Who may see one stored event, judged when it is read or delivered with the hub's current rules, never at emit: if a
 * person loses access to a board, their listeners stop hearing about its tasks at once. One judge serves every path
 * that hands events out (the consumers here; the log, tail, search, query and agent fns that build on it), so the
 * rule is written once.
 *
 * A person sees an event when any of its stamped audience rules lets them in (admins see every event; a `personal`
 * event's payload is still theirs to open on purpose, which the admin API audits):
 * - `record`: they may see the record's type now, and it is theirs when it has an owner (its owner now, else the
 *   owner stamped when the event was stored, so a removed record's last rule applies);
 * - `chat`: they take part in the chat now; `run`: the run is theirs, or in a chat they take part in;
 * - `person` / `people`: they are named, or are in a named group; `fn`: they may see the fn now;
 * - `members`: they may see the emitting system; `admins`: never.
 *
 * A system (a durable consumer of a system that listens) sees its own events always, `members` events, record events
 * of its own types (or of any type when it has the `data` grant), run events of runs of its own fns and fn events of
 * its own fns, and person events: normal ones, and personal ones an admin allowed it to hear, each delivered `for`
 * the person it is about. Chat events, and other systems' runs and fns, are not for systems.
 */
import { IDS, QualifiedName, RunId, SessionId, type ActorId, type EventConsumerRecord, type EventRecord, type Run, type StampedAudience, type SystemName } from '@fnloom/core';
import type { AccessScope } from '../access/index.ts';
import type { HubStore } from '../store/index.ts';

/** Who is looking: a person through their access scope (and their groups), or a listening system. */
export type EventViewer =
  | { readonly kind: 'person'; readonly scope: AccessScope; readonly groups: readonly ActorId[] }
  | {
    readonly kind: 'system';
    readonly system: SystemName;
    /** Whether it has the `data` grant (it may read other systems' records). */
    readonly data: boolean;
    /** The personal events of other people an admin allowed it to hear, by name. */
    readonly personal: ReadonlySet<string>;
  };

/** What the judge decided: not visible, or visible (to a system, for the person it is about when it names one). */
export type EventVisibility = { readonly visible: false } | { readonly visible: true; readonly for?: ActorId | undefined };

const HIDDEN: EventVisibility = { visible: false };
const SHOWN: EventVisibility = { visible: true };

/**
 * Judges events against the hub's current rules. Lookups (a chat's participants, a run, a record's owner, a type, a
 * fn) are kept for the judge's life, so make one per page or batch.
 */
export class AudienceJudge {
  readonly #store: HubStore;
  readonly #cache = new Map<string, Promise<unknown>>();

  constructor(store: HubStore) {
    this.#store = store;
  }

  #once<T>(key: string, read: () => Promise<T>): Promise<T> {
    let known = this.#cache.get(key) as Promise<T> | undefined; // eslint-disable-line @typescript-eslint/consistent-type-assertions -- each key is read by one function of one type
    if (known === undefined) { known = read(); this.#cache.set(key, known); }
    return known;
  }

  /** A durable consumer's row (what an admin allowed a listening system to hear), read once per judge. */
  consumerRow(id: string): Promise<EventConsumerRecord | undefined> {
    return this.#once(`consumer:${id}`, () => this.#store.table('eventConsumers').get(id));
  }

  /** Whether (and for whom) a viewer may see an event now. */
  async visible(event: EventRecord, viewer: EventViewer): Promise<EventVisibility> {
    if (viewer.kind === 'system') return this.#forSystem(event, viewer);
    if (viewer.scope.admin) return SHOWN;
    for (const rule of event.aud) {
      if (await this.#personSees(rule, event, viewer)) return SHOWN;
    }
    return HIDDEN;
  }

  async #personSees(rule: StampedAudience, event: EventRecord, viewer: Extract<EventViewer, { kind: 'person' }>): Promise<boolean> {
    const me = viewer.scope.actor;
    switch (rule.kind) {
      case 'admins': return false;
      case 'members': return viewer.scope.seesSystem(event.system);
      case 'person': return rule.person === me;
      case 'people': return rule.people.some((who) => who === me || viewer.groups.some((group) => group === who));
      case 'fn': {
        const name = QualifiedName.safeParse(rule.fn);
        const fn = name.success ? await this.#once(`fn:${name.data}`, () => this.#store.table('fns').get(name.data)) : undefined;
        return fn !== undefined && viewer.scope.seesFn(fn);
      }
      case 'chat': return this.#inChat(rule.chat, me);
      case 'run': {
        const run = await this.#run(rule.run);
        if (run === undefined) return false;
        return run.actor === me || (run.session !== undefined && await this.#inChat(run.session, me));
      }
      case 'record': {
        const type = await this.#once(`type:${rule.type}`, () => this.#store.table('types').get(rule.type));
        if (type === undefined || !viewer.scope.seesType(type)) return false;
        const owner = await this.#ownerOf(rule);
        return owner === undefined || owner === me;
      }
    }
  }

  /** A record's owner now, else the one stamped when the event was stored (a removed record's last rule). */
  async #ownerOf(rule: Extract<StampedAudience, { kind: 'record' }>): Promise<ActorId | undefined> {
    const id = IDS.record.safeParse(rule.id);
    const record = id.success ? await this.#once(`record:${id.data}`, () => this.#store.table('records').get(id.data)) : undefined;
    return record === undefined ? rule.owner : record.owner;
  }

  /** A run by the id an audience stamped, when it is one. */
  async #run(id: string): Promise<Run | undefined> {
    const run = RunId.safeParse(id);
    return run.success ? this.#once(`run:${run.data}`, () => this.#store.table('runs').get(run.data)) : undefined;
  }

  /** Whether a person takes part in a chat now (its owner or a participant). */
  async #inChat(chat: string, me: ActorId): Promise<boolean> {
    const id = SessionId.safeParse(chat);
    const session = id.success ? await this.#once(`chat:${id.data}`, () => this.#store.table('sessions').get(id.data)) : undefined;
    return session !== undefined && (session.owner === me || session.participants.some((one) => one.actor === me));
  }

  async #forSystem(event: EventRecord, viewer: Extract<EventViewer, { kind: 'system' }>): Promise<EventVisibility> {
    // a system always hears its own events, and the hub's events about itself
    if (event.system === viewer.system) return SHOWN;
    for (const rule of event.aud) {
      switch (rule.kind) {
        case 'members': return SHOWN;
        case 'record': {
          if (!rule.type.startsWith(`${viewer.system}/`) && !viewer.data) continue;
          const owner = await this.#ownerOf(rule);
          return owner === undefined ? SHOWN : { visible: true, for: owner };
        }
        case 'run': {
          // a run of one of its own fns, heard for the run's person
          const run = await this.#run(rule.run);
          if (run?.system !== viewer.system) continue;
          return { visible: true, for: run.actor };
        }
        case 'fn': {
          if (!rule.fn.startsWith(`${viewer.system}/`)) continue;
          return SHOWN;
        }
        case 'person':
        case 'people': {
          if (event.sensitivity === 'personal' && !viewer.personal.has(event.name)) continue;
          const who = rule.kind === 'person' ? rule.person : rule.people[0];
          return { visible: true, for: who as ActorId }; // eslint-disable-line @typescript-eslint/consistent-type-assertions -- an actor id as the payload had it
        }
        case 'chat':
        case 'admins':
          continue;
      }
    }
    return HIDDEN;
  }
}
