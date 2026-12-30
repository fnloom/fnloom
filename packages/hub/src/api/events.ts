/**
 * The realtime relay: each bus event a browser cares about becomes a `session` event (to everyone watching that
 * session) or a `user` event, sent only to the people it is for. One table, `ROUTES`, says what every bus event becomes
 * and who hears it, so a new bus event is relayed by adding one line and a changed web event shape breaks here at
 * compile time.
 *
 * Who hears a `user` event:
 * - a notification: the person it is for;
 * - an approval: the people who answer it (the hub's approvers) and the person whose turn asked;
 * - a session summary or deletion: the session's people, the same rule `visibleSession` applies (a participant);
 * - a pairing: the admins;
 * - system status, capabilities, resource forms and the hub's name: everyone signed in;
 * - a fn's numbers and a context item's change: the people listening who may see that fn or item (a private saved fn's
 *   name, run counts and costs, or a private file's context, reach no one else);
 * - a context trace's steps: the person running it.
 * - a context source's change: the people who may see its group (the source module works them out).
 *
 * `Listeners` remembers which person and sign-in each socket subscribed as (the event guards add it), so "everyone"
 * means everyone listening, and a sign-out or a turned-off person (`access.ended`) ends their sockets' subscriptions.
 */
import type { AnySpec, Server, WsConn } from '@ayepi/core';
import type { ActorId, AuthSessionId, QualifiedName, SessionEvent, SessionId, SystemName, UserEvent } from '@fnloom/core';
import type { EventBus, HubEventName, HubEvents } from '../bus.ts';
import type { HubStore } from '../store/index.ts';
import { USER_COLUMNS } from '../query/columns.ts';
import type { EventRelay, WebEmit } from './index.ts';
import type { VaultGuard } from '../vault/guard.ts';
import type { AccessService } from '../access/index.ts';
import type { Catalog } from '../catalog/index.ts';
import { SYSTEM_BUS_EVENTS } from '../link/events.ts';

/** Where relayed events go, by who hears them. */
export interface WebAudience {
  /** Everyone watching a session (the `session` guard let only people who may see it in). */
  session(session: SessionId, event: SessionEvent): void;
  /** These people. */
  people(users: readonly ActorId[], event: UserEvent): void;
  /** Everyone signed in and listening. */
  everyone(event: UserEvent): void;
  /** The people listening who may see what the event names (`RelaySees`), each asked when the event happens. */
  seeing(may: (sees: RelaySees, user: ActorId) => Promise<boolean>, event: UserEvent): Promise<void>;
  /** The hub's admins (read from the database when the event happens). */
  admins(event: UserEvent): Promise<void>;
  /** End a person's live events of one session (it is no longer shared with them): their sockets watching it close. */
  leave(user: ActorId, session: SessionId): void;
}

/** How one bus event reaches browsers. */
type Route<E extends HubEventName> = (data: HubEvents[E], to: WebAudience) => void | Promise<void>;

/** Every relayed bus event. Events browsers don't hear (resources, internal catalog detail) are absent. */
export const ROUTES: { readonly [E in HubEventName]?: Route<E> } = {
  'message': ({ message, clientId }, to) => { to.session(message.session, { type: 'message', message, ...(clientId === undefined ? {} : { clientId }) }); },
  'message.token': ({ session, message, text }, to) => { to.session(session, { type: 'token', message, text }); },
  'message.reasoning': ({ session, message, text }, to) => { to.session(session, { type: 'reasoning', message, text }); },
  'message.cite': ({ session, message, cite }, to) => { to.session(session, { type: 'cite', message, cite }); },
  'session.changed': ({ session, participants }, to) => {
    to.session(session.id, { type: 'session', session });
    to.people(participants, { type: 'session', session });
  },
  'session.deleted': ({ session, participants }, to) => { to.people(participants, { type: 'session-deleted', session }); },
  // a chat shared with someone joins their list; one no longer shared leaves it, and their windows of it stop hearing it
  'session.shared': ({ session, user, access }, to) => {
    if (access !== 'none') { to.people([user], { type: 'session', session }); return; }
    to.people([user], { type: 'session-deleted', session: session.id });
    to.leave(user, session.id);
  },
  'session.controls': ({ session, controls }, to) => { to.session(session, { type: 'controls', controls }); },
  'turn.compare': ({ session, turn }, to) => { to.session(session, { type: 'compare', turn }); },
  'compaction': ({ compaction }, to) => { to.session(compaction.session, { type: 'compaction', compaction }); },
  'chat.suggestions': ({ session, texts, turn }, to) => { to.session(session, { type: 'chat-suggestions', texts: [...texts], ...(turn === undefined ? {} : { turn }) }); },
  'budget.reached': ({ session, run, budget, reason }, to) => {
    if (session !== undefined && run !== undefined) { to.session(session, { type: 'budget', run, budget, reason }); }
  },
  'run.update': ({ run, fn, session, update }, to) => {
    if (session !== undefined) { to.session(session, { type: 'run', run, fn, update }); }
  },
  'state.changed': ({ session, system, fields }, to) => { to.session(session, { type: 'state', system, fields }); },
  'delivery': ({ session, delivery }, to) => { to.session(session, { type: 'delivery', delivery }); },
  'handler': ({ session, call }, to) => {
    if (session !== undefined) { to.session(session, { type: 'handler', call }); }
  },
  'approval': ({ session, also, approval, approvers, turnUser }, to) => {
    if (session !== undefined) { to.session(session, { type: 'approval', approval }); }
    // a subagent's call: its own chat shows the card too, when it is open
    if (also !== undefined && also !== session) { to.session(also, { type: 'approval', approval }); }
    to.people([...approvers, turnUser], { type: 'approval', approval });
  },
  'presence': ({ presence }, to) => { to.session(presence.session, { type: 'presence', presence }); },
  'notification': ({ notification }, to) => { to.people([notification.user], { type: 'notification', notification }); },
  'system.status': ({ system, status }, to) => {
    to.everyone({ type: 'system', system, status });
    to.everyone({ type: 'capabilities' });
  },
  'pairing': ({ pairing }, to) => to.admins({ type: 'pairing', pairing }),
  'identity': ({ identity }, to) => { to.everyone({ type: 'identity', identity }); },
  'catalog.changed': (_data, to) => { to.everyone({ type: 'capabilities' }); },
  'fn.stats': ({ fn, system, stats }, to) => to.seeing((sees, user) => sees.fn(user, fn, system), { type: 'fn', fn, system, stats }),
  'capabilities.changed': (_data, to) => { to.everyone({ type: 'capabilities' }); },
  // a person's file is named only to them and those it is shared with
  'resource.forms': ({ uri, forms, people }, to) => {
    if (people === undefined) { to.everyone({ type: 'resource', uri, forms }); } else { to.people(people, { type: 'resource', uri, forms }); }
  },
  'context.changed': ({ name }, to) => to.seeing((sees, user) => sees.context(user, name), { type: 'context', name }),
  'ctx.trace.step': ({ trace, by, step }, to) => { to.people([by], { type: 'trace', trace, step }); },
  'context.source': ({ source, group, change, to: people }, to) => { to.people(people, { type: 'source', source, group, change }); },
};

/** The names of the relayed events, typed (the table's keys). */
function routedEvents(): HubEventName[] {
  return Object.keys(ROUTES).filter((name): name is HubEventName => name in ROUTES);
}

/**
 * The bus events that cross to other hubs on the same data (`bus/relay.ts`): every event browsers hear, a sign-out
 * (`access.ended`), so a person signed out on one hub loses their windows on every hub, and the events connected
 * systems hear (`SYSTEM_BUS_EVENTS`: record changes, finished messages, runs…), so a system connected to another hub
 * hears them, and a stored hub event (`event`: its seq and name only), so each hub's durable consumers wake at once
 * whichever hub stored it. `system.audit` never crosses: the hub a system recorded it on keeps it in the shared store.
 */
export function crossHubEvents(): HubEventName[] {
  return [...new Set<HubEventName>([...routedEvents(), 'access.ended', ...SYSTEM_BUS_EVENTS, 'event'])];
}

/** Who a socket listens as: the person and the sign-in its token belongs to, and the chat it watches when it does. */
export interface Listener {
  readonly user: ActorId;
  readonly session: AuthSessionId;
  /** The chat (a `session` event subscription) this socket was let in to watch. */
  readonly watches?: SessionId | undefined;
}

/** Which person and sign-in each listening socket subscribed as. A socket is forgotten when it closes or is ended. */
export class Listeners {
  readonly #by = new Map<WsConn, Listener>();
  /** The chats each socket watches. */
  readonly #watching = new Map<WsConn, Set<SessionId>>();

  /** Remember a socket that passed an event guard (and the chat it watches, for a session's events). */
  add(conn: WsConn, who: Listener): void {
    if (!this.#by.has(conn)) { conn.req.signal.addEventListener('abort', () => { this.#by.delete(conn); this.#watching.delete(conn); }, { once: true }); }
    this.#by.set(conn, { user: who.user, session: who.session });
    if (who.watches !== undefined) { this.#watching.set(conn, new Set([...(this.#watching.get(conn) ?? []), who.watches])); }
  }

  /** The sockets of a person that watch a chat; each is forgotten as watching it. */
  watchers(user: ActorId, session: SessionId): WsConn[] {
    const found = [...this.#watching].filter(([conn, watched]) => watched.has(session) && this.#by.get(conn)?.user === user).map(([conn]) => conn);
    for (const conn of found) { this.#watching.get(conn)?.delete(session); }
    return found;
  }

  /** The people listening now, each once. */
  people(): ActorId[] {
    return [...new Set([...this.#by.values()].map((who) => who.user))];
  }

  /** The sign-ins listening now, each once, with whose they are. */
  signIns(): Array<{ readonly user: ActorId; readonly session: AuthSessionId }> {
    const by = new Map<AuthSessionId, ActorId>();
    for (const who of this.#by.values()) { by.set(who.session, who.user); }
    return [...by].map(([session, user]) => ({ user, session }));
  }

  /** Forget and return the sockets of one sign-in (`session`) or, without one, all of a person's. */
  take(ended: { readonly user: ActorId; readonly session?: AuthSessionId | undefined }): WsConn[] {
    const gone = [...this.#by].filter(([, who]) => who.user === ended.user && (ended.session === undefined || who.session === ended.session)).map(([conn]) => conn);
    for (const conn of gone) { this.#by.delete(conn); this.#watching.delete(conn); }
    return gone;
  }
}

/**
 * What ends a socket's subscriptions: the web API server's `ws` side (`close`), and closing the socket itself (`end`,
 * the browser front's), after which the browser connects again and asks for each subscription anew, so one it may no
 * longer have (a chat no longer shared with them) is refused.
 */
export type WebSockets = Pick<Server<AnySpec>['ws'], 'close'> & { readonly end?: (conn: WsConn, code: number, reason: string) => void };

/** The close code of a socket closed because what it watched is no longer the person's to see; the browser reconnects. */
export const ACCESS_CHANGED_CLOSE = 4003;

/** How many admins one read takes. */
const ADMIN_PAGE = 100;

/** The hub's admins who can sign in, read in SQL a page at a time. */
export async function activeAdmins(store: Pick<HubStore, 'lists'>): Promise<ActorId[]> {
  const out: ActorId[] = [];
  for (let offset = 0; ; offset += ADMIN_PAGE) {
    const { items } = await store.lists.find({
      table: 'actors', fields: USER_COLUMNS, sort: [{ field: 'createdAt', dir: 'asc' }], offset, limit: ADMIN_PAGE, count: false,
      filters: [{ field: 'kind', op: 'is', value: 'user' }, { field: 'role', op: 'is', value: 'admin' }, { field: 'disabled', op: 'is', value: false }],
    });
    out.push(...items.map((row) => row.id));
    if (items.length < ADMIN_PAGE) { return out; }
  }
}

/**
 * Whether a person may see what a relayed event names: a fn (its numbers) or a context item (its change), as their
 * access scope says. The hub's services answer it once they are built.
 */
export interface RelaySees {
  fn(user: ActorId, fn: QualifiedName, system: SystemName): Promise<boolean>;
  context(user: ActorId, name: QualifiedName): Promise<boolean>;
}

/**
 * `RelaySees` from the person's access scope and the catalog's record: an admin sees all; a fn by `seesFn` (its
 * record's tags and connection too, when the catalog still has it); a context item by `seesContext` on its record. An
 * item the catalog no longer has (removed) is named to admins only.
 */
export function relaySees(hub: { readonly access: Pick<AccessService, 'scope'>; readonly catalog: Pick<Catalog, 'fn' | 'context'> }): RelaySees {
  return {
    fn: async (user, fn, system) => {
      const [scope, record] = await Promise.all([hub.access.scope(user), hub.catalog.fn(fn)]);
      return scope.admin || scope.seesFn(record ?? { name: fn, system });
    },
    context: async (user, name) => {
      const [scope, record] = await Promise.all([hub.access.scope(user), hub.catalog.context(name)]);
      return scope.admin || (record !== undefined && scope.seesContext(record));
    },
  };
}

/** What the relay reads. */
export interface RelayDeps {
  readonly bus: EventBus;
  readonly store: Pick<HubStore, 'lists' | 'table'>;
  /** Masks every secret value the vault holds in each event before it leaves for a browser. */
  readonly guard?: Pick<VaultGuard, 'maskValue'>;
  /**
   * Who may see what an event names (read when one is relayed: the access module is built after the relay). Absent:
   * such events reach everyone listening (a hub of one person, tests); undefined from it: no one yet (nothing listens
   * before the hub is built).
   */
  readonly sees?: () => RelaySees | undefined;
  /**
   * How often (ms) the relay checks that each listening socket's sign-in still exists (`sweep`); 0: never. Default
   * `SWEEP_EVERY`.
   */
  readonly sweepEvery?: number;
}

/**
 * How often the relay checks that the sign-ins its sockets listen as still exist. A sign-in ended in this hub (or on
 * another hub on the same data) publishes `access.ended` and its sockets close at once; one removed by another process
 * that is no hub (`fnloom reset-password` while the hub runs) publishes nothing the hub hears, so its sockets close at
 * the next check instead.
 */
export const SWEEP_EVERY = 15_000;

/** How many sign-ins one sweep read asks for. */
const SWEEP_PAGE = 100;

/** Relays the bus to browsers through the web API's events, each to the people it is for. */
export class BusEventRelay implements EventRelay {
  readonly #deps: RelayDeps;
  readonly #listeners = new Listeners();
  #sockets: WebSockets | undefined;

  constructor(deps: RelayDeps) {
    this.#deps = deps;
  }

  listen(conn: WsConn, who: Listener): void {
    this.#listeners.add(conn, who);
  }

  onStored(listener: (event: HubEvents['event']) => void): () => void {
    return this.#deps.bus.subscribe('event', listener);
  }

  start(emit: WebEmit, sockets: WebSockets): () => void {
    this.#sockets = sockets;
    const audience = this.#audience(emit);
    const stops = routedEvents().map((event) => this.#relay(event, audience));
    stops.push(this.#deps.bus.subscribe('access.ended', (ended) => { this.#end(ended); }));
    const every = this.#deps.sweepEvery ?? SWEEP_EVERY;
    if (every > 0) {
      let sweeping = false;
      const timer = setInterval(() => {
        if (sweeping) return;
        sweeping = true;
        void this.sweep().catch(() => 0).finally(() => { sweeping = false; });
      }, every);
      timer.unref();
      stops.push(() => { clearInterval(timer); });
    }
    return () => { for (const stop of stops) { stop(); } };
  }

  /**
   * End the sockets whose sign-in no longer exists: removed by a process that is no hub, so no `access.ended` reached
   * this one (`fnloom reset-password` while the hub runs). Their sockets close as a sign-out's do; nothing is
   * published, so no hub records the end twice. Answers how many sign-ins it found gone.
   */
  async sweep(): Promise<number> {
    const listening = this.#listeners.signIns();
    if (listening.length === 0 || this.#sockets === undefined) return 0;
    const sessions = this.#deps.store.table('authSessions');
    let gone = 0;
    for (let at = 0; at < listening.length; at += SWEEP_PAGE) {
      const page = listening.slice(at, at + SWEEP_PAGE);
      const { items } = await sessions.find({ where: { id: { in: page.map((who) => who.session) } }, limit: page.length });
      const found = new Set<string>(items.map((row) => row.id));
      for (const who of page) {
        if (found.has(who.session)) continue;
        gone += 1;
        this.#end(who);
      }
    }
    return gone;
  }

  /** Close the sockets of one sign-in, or all of a person's. */
  #end(ended: { readonly user: ActorId; readonly session?: AuthSessionId | undefined }): void {
    const sockets = this.#sockets;
    if (sockets === undefined) return;
    for (const conn of this.#listeners.take(ended)) {
      sockets.close(conn);
      // again once the current work settles: a guard that let the socket in just now adds its subscription after
      // returning (the server does that a few microtasks later), and that late subscription must end too
      setImmediate(() => { sockets.close(conn); });
    }
  }

  #audience(emit: WebEmit): WebAudience {
    // the vault's guard masks a secret value in any event, whatever field it is in (a run's result, a log line)
    const guard = this.#deps.guard;
    const masked = <T>(event: T): T => (guard === undefined ? event : guard.maskValue(event, 'event').value);
    const people = (users: readonly ActorId[], event: UserEvent): void => {
      const safe = masked(event);
      for (const user of new Set(users)) { emit('user', { user }, safe); }
    };
    return {
      session: (session, event) => { emit('session', { session }, masked(event)); },
      people,
      everyone: (event) => { people(this.#listeners.people(), event); },
      seeing: async (may, event) => {
        const listening = this.#listeners.people();
        if (this.#deps.sees === undefined) { people(listening, event); return; }
        const sees = this.#deps.sees();
        if (sees === undefined || listening.length === 0) { return; }
        // a person whose check fails hears nothing: never more than they may see
        const allowed = await Promise.all(listening.map((user) => may(sees, user).catch(() => false)));
        people(listening.filter((_user, index) => allowed[index] === true), event);
      },
      admins: async (event) => { people(await activeAdmins(this.#deps.store), event); },
      leave: (user, session) => {
        const watching = this.#listeners.watchers(user, session);
        // once what was emitted just before (their `session-deleted`) has gone out on those sockets
        setImmediate(() => {
          for (const conn of watching) {
            if (this.#sockets?.end === undefined) { this.#sockets?.close(conn); } else { this.#sockets.end(conn, ACCESS_CHANGED_CLOSE, 'access changed'); }
          }
        });
      },
    };
  }

  #relay<E extends HubEventName>(event: E, audience: WebAudience): () => void {
    const route: Route<E> | undefined = ROUTES[event];
    if (route === undefined) { return () => undefined; }
    return this.#deps.bus.subscribe(event, (data) => route(data, audience));
  }
}
