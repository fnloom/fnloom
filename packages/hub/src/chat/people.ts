/** People: the who-and-when every system gets about the person a turn, mention or action is for. */
import type { ActorId, AgentActor, Asker, ClientInfo, QualifiedName, SessionId, UserActor, UserInfo } from '@fnloom/core';
import type { ChatDeps } from './deps.ts';
import { ChatError } from './errors.ts';
import { AGENT_KIND } from '../execution/index.ts';
import { ensureAgentActor } from './support.ts';
import { allRows } from '../store/rows.ts';
import { devicePatch, placeOf, timeInfo } from '../execution/time.ts';

/** Builds `UserInfo` and `Asker` from the actors table and what the browser reports, and finds agents' actors. */
export class People {
  readonly #deps: Pick<ChatDeps, 'store' | 'clock' | 'catalog'>;

  constructor(deps: Pick<ChatDeps, 'store' | 'clock' | 'catalog'>) {
    this.#deps = deps;
  }

  /** A signed-in user's actor; refused for anything that isn't an enabled user. */
  async user(actor: ActorId): Promise<UserActor> {
    const row = await this.#deps.store.table('actors').get(actor);
    if (row?.kind !== 'user' || row.disabled) { throw new ChatError('forbidden', 'Only an enabled user can do that.'); }
    return row;
  }

  /** The person as systems see them, with their zone and formats (`placeOf`: set by hand, else the browser's, else their profile's, else the hub's). */
  async info(actor: ActorId, client?: Pick<ClientInfo, 'timeZone' | 'locale' | 'hourCycle' | 'weekStart'>): Promise<UserInfo> {
    const user = await this.user(actor);
    const memberships = await allRows(this.#deps.store.table('memberships'), { where: { user: actor } });
    const groups = await Promise.all(memberships.map(async (m) => this.#deps.store.table('actors').get(m.group)));
    return {
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
      groups: groups.flatMap((g) => (g?.kind === 'group' ? [{ id: g.id, name: g.name }] : [])),
      ...placeOf(user, client),
    };
  }

  /**
   * Keep what a browser reported on the person's profile (when they follow their browser and it changed), so their
   * schedules and background work happen in the zone they were last in. A failure is only logged by the caller.
   */
  async remember(actor: ActorId, client: ClientInfo): Promise<void> {
    const row = await this.#deps.store.table('actors').get(actor);
    if (row?.kind !== 'user') return;
    const patch = devicePatch(row, client);
    if (patch !== undefined) await this.#deps.store.table('actors').update(actor, patch);
  }

  /**
   * The actor of an agent fn, made on first use. Refused unless the fn is an agent (kind `hub/llm`), so a session
   * can't be answered by something that isn't one.
   */
  async agent(fn: QualifiedName): Promise<AgentActor> {
    const record = await this.#deps.catalog.fn(fn);
    if (record?.decl.kind !== AGENT_KIND) { throw new ChatError('invalid', `${fn} is not an agent.`); }
    return ensureAgentActor(this.#deps, record);
  }

  /** Who is asking, and their current time, for a request in a session. */
  async asker(session: SessionId, actor: ActorId, client?: Pick<ClientInfo, 'timeZone' | 'locale' | 'hourCycle' | 'weekStart'>): Promise<Asker> {
    const user = await this.info(actor, client);
    return { session, actor, user, time: timeInfo(this.#deps.clock(), user.timeZone) };
  }
}
