/**
 * What the web API handlers share: who the signed-in person is as systems see them (`UserInfo`), and the checks that
 * a person may see a session, a run or a turn. A record a person may not see answers 404, the same as one that
 * doesn't exist, so ids can't be probed.
 */
import { reject, type AnySpec, type AnyEndpoint, type HandlerFor } from '@ayepi/core';
import {
  mintId, type ActorId, type ClientInfo, type PlaceChange, type RunId, type Session, type SessionId, type TurnId, type UserActor, type UserInfo, type UserView, type Run, type Turn,
} from '@fnloom/core';
import type { HubServices } from '../../boot/index.ts';
import { devicePatch, knownZone, placeOf, timeInfo } from '../../execution/time.ts';
import { allRows } from '../../store/rows.ts';
import type { PersonTurn } from '../../tables/service.ts';
import { refuseViewer } from '../../chat/support.ts';

/** A handler for every endpoint of a slice: `.handlers(() => …)` annotated with this can't leave one out. */
export type FullHandlers<S extends AnySpec> = { readonly [K in keyof S['endpoints'] & string]: HandlerFor<S, S['endpoints'][K] & AnyEndpoint> };

/** Who is looking: a person's id and role, all the visibility checks need (a browser's user, or a run's person). */
export type Viewer = Pick<UserView, 'id' | 'role'>;

/** A short description of the browser, kept with its sign-in session. */
export function deviceOf(req: Request): string {
  return (req.headers.get('user-agent') ?? 'unknown').slice(0, 200);
}

/** The person as runs and systems see them: their groups, and their time zone and formats (`placeOf`). */
export async function userInfo(hub: Pick<HubServices, 'store'>, user: UserView, client?: ClientInfo): Promise<UserInfo> {
  const memberships = await allRows(hub.store.table('memberships'), { where: { user: user.id } });
  const groups: UserInfo['groups'] = [];
  for (const membership of memberships) {
    const group = await hub.store.table('actors').get(membership.group);
    if (group?.kind === 'group' && !group.disabled) { groups.push({ id: group.id, name: group.name }); }
  }
  return {
    id: user.id, name: user.name, email: user.email, role: user.role, groups, ...placeOf(user, client),
  };
}

/**
 * Change a person's place (`setPlace`): a browser reporting in is kept unless they set theirs by hand (or an admin is
 * acting as them); set by hand, it stays until they go back to `auto`. An unknown zone set by hand is refused (400).
 */
export async function changePlace(hub: Pick<HubServices, 'store'>, actor: ActorId, change: PlaceChange, actingAs = false): Promise<UserActor> {
  const row = await hub.store.table('actors').get(actor);
  if (row?.kind !== 'user') throw reject(404, 'NOT_FOUND', 'no such person');
  const { source, ...place } = change;
  switch (source) {
    case 'device': {
      const patch = actingAs ? undefined : devicePatch(row, change);
      return patch === undefined ? row : updateUser(hub, actor, patch);
    }
    case 'auto': {
      const patch = devicePatch({ ...row, placeSource: 'device' }, change) ?? {};
      return updateUser(hub, actor, { ...patch, placeSource: 'device' });
    }
    case 'manual': {
      if (!knownZone(place.timeZone)) throw reject(400, 'UNKNOWN_TIME_ZONE', `${place.timeZone} is not a time zone this hub knows`);
      return updateUser(hub, actor, { ...place, placeSource: 'manual' });
    }
  }
}

async function updateUser(hub: Pick<HubServices, 'store'>, actor: ActorId, patch: Partial<UserActor>): Promise<UserActor> {
  const row = await hub.store.table('actors').update(actor, patch);
  if (row.kind !== 'user') throw reject(404, 'NOT_FOUND', 'no such person');
  return row;
}

/**
 * A turn for a person's own call from the web (an export): opened running with the person's limits, finished done or
 * failed when the call ends.
 */
export async function openPersonTurn(hub: Pick<HubServices, 'store' | 'execution' | 'clock'>, user: UserView): Promise<PersonTurn> {
  const info = await userInfo(hub, user);
  const now = hub.clock();
  const id = mintId('turn');
  const limits = await hub.execution.limits.resolve({ user: info, turn: id });
  await hub.store.table('turns').insert({ id, actor: user.id, user: info, time: timeInfo(now, info.timeZone), status: 'running', limits, cost: 0, errors: { max: 1 }, createdAt: now });
  return {
    id, priority: limits.priority,
    finish: async (ok) => { await hub.store.table('turns').update(id, { status: ok ? 'done' : 'failed', endedAt: hub.clock() }); },
  };
}

/** A session the person may see, or 404. */
export async function visibleSession(hub: Pick<HubServices, 'chat'>, session: SessionId, user: Viewer): Promise<Session> {
  const found = await hub.chat.sessions.get(session, user.id);
  if (found === undefined) { throw reject(404, 'SESSION_NOT_FOUND', 'no such session'); }
  return found;
}

/**
 * Whether the person may see what happened in a session (or, outside a session, what they started). A turn (and its
 * runs) of a chat they don't see is still theirs to see when a branch of that chat they are in holds a copy of that
 * turn (a branch's copied cards); nothing else of that chat is.
 */
export async function mayView(hub: Pick<HubServices, 'chat'>, user: Viewer, where: { session?: SessionId | undefined; actor: string; turn?: TurnId | undefined }): Promise<boolean> {
  if (user.role === 'admin') { return true; }
  if (where.session !== undefined) {
    if ((await hub.chat.sessions.get(where.session, user.id)) !== undefined) { return true; }
    return where.turn !== undefined && hub.chat.sessions.throughBranches(where.session, user.id, where.turn);
  }
  return where.actor === user.id;
}

/** A run the person may see, or 404. */
export async function visibleRun(hub: Pick<HubServices, 'chat' | 'execution'>, run: RunId, user: Viewer): Promise<Run> {
  const found = await hub.execution.runs.get(run);
  if (found === undefined || !(await mayView(hub, user, found))) { throw reject(404, 'RUN_NOT_FOUND', 'no such run'); }
  return found;
}

/**
 * Refuse a person a chat is shared with only to read (a viewer, 403): what they ask would act in it (answer an
 * approval or a question, move a run to the background). A subagent's run acts in the chat the subagent came from.
 */
export async function refuseChatViewer(hub: Pick<HubServices, 'store'>, session: SessionId | undefined, user: Viewer): Promise<void> {
  if (session === undefined) { return; }
  const row = await hub.store.table('sessions').get(session);
  const from = row?.subagent?.chat;
  const chat = from === undefined ? row : await hub.store.table('sessions').get(from);
  if (chat !== undefined) { refuseViewer(chat, user.id); }
}

/** A turn the person may see, or 404. */
export async function visibleTurn(hub: Pick<HubServices, 'chat' | 'store'>, turn: TurnId, user: Viewer): Promise<Turn> {
  const found = await hub.store.table('turns').get(turn);
  if (found === undefined || !(await mayView(hub, user, { session: found.session, actor: found.actor, turn: found.id }))) { throw reject(404, 'TURN_NOT_FOUND', 'no such turn'); }
  return found;
}

