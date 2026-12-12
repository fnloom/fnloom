/**
 * Who may see and change which tasks: boards and their roles (decided: viewer, editor, admin), read from the store's
 * board index so no check reads the board records.
 *
 * - A board's owner is its admin; its members (people, or groups whose members all get the role) have their role; a
 *   hub admin may do anything on any board.
 * - Viewers see a board's tasks; editors change them (and claim, complete, comment); admins also change the board,
 *   who is on it, and its executors' limits.
 * - Free fnloom is one person, with every feature (agents and executors included); boards with other people and
 *   groups are Pro, where the hub has those people (`TaskEdition.sharing`).
 *
 * Every task record is a shared record of `tasks/Task`, so the hub's Data page shows a stored type to everyone who
 * may see the type; the board roles are enforced by this system's fns. Per-record visibility on the Data page is a
 * hub feature for later; until then a Pro admin who wants a board kept from some people keeps the type's audience
 * to the people who may see every board.
 */
import type { RunInfo } from '@fnloom/core';
import type { BoardRole } from '../shared/types.ts';
import type { BoardRow, TaskStore } from './store.ts';

/**
 * What this hub's edition allows, as seams: `sharing` (boards with other people and groups, fnloom Pro), and the
 * Enterprise extras phase two adds: task changes in the audit export, and executors on other hubs.
 */
export interface TaskEdition {
  readonly sharing: boolean;
  /** The hub's audit log keeps task changes (`audit.systems`). */
  readonly auditLog: boolean;
  readonly remoteExecutors: boolean;
}

/**
 * Free fnloom's edition: boards may name members, but a one-person hub has nobody else to name, so this changes
 * nothing there; the Enterprise extras are off. Phase two reads the hub's capabilities (`sharing.people`,
 * `audit.systems`) once systems are told them.
 */
export const PERSONAL_EDITION: TaskEdition = { sharing: true, auditLog: false, remoteExecutors: false };

/** Who is asking, as the access checks read it. */
export interface Who {
  readonly id: string;
  readonly name: string;
  /** The person and their groups: what a board's owner and members are matched against. */
  readonly actors: readonly string[];
  readonly admin: boolean;
  /** An agent (a chat's model, an MCP client, another fn) called, not the person themselves. */
  readonly agent: boolean;
  /** Who called: the agent's actor, the MCP's, or the person. */
  readonly caller: string;
  /** The run the call is part of: the agent's own run when an agent called, for caps and spend. */
  readonly workRun: string;
  readonly zone: string;
}

/** Who a run is for, and whether an agent made the call. */
export function whoOf(run: RunInfo): Who {
  return {
    id: run.user.id,
    name: run.user.name,
    actors: [run.user.id, ...run.user.groups.map((group) => group.id)],
    admin: run.user.role === 'admin',
    agent: run.caller !== run.user.id,
    caller: run.caller,
    workRun: run.parent ?? run.id,
    zone: run.user.timeZone,
  };
}

const RANK: Readonly<Record<BoardRole, number>> = { viewer: 1, editor: 2, admin: 3 };

/** The strongest of some roles. */
export function strongest(roles: readonly BoardRole[]): BoardRole | undefined {
  let best: BoardRole | undefined;
  for (const role of roles) { if (best === undefined || RANK[role] > RANK[best]) { best = role; } }
  return best;
}

/** Whether `role` is at least `need`. */
export function atLeast(role: BoardRole | undefined, need: BoardRole): boolean {
  return role !== undefined && RANK[role] >= RANK[need];
}

/** What a person may do on one board. */
export interface BoardAccess {
  readonly board: BoardRow | undefined;
  readonly role: BoardRole | undefined;
}

/** The role a person has on a board: a hub admin is an admin everywhere. */
export async function accessTo(store: TaskStore, board: string, who: Who): Promise<BoardAccess> {
  const { board: found, roles } = await store.rolesOn(board, who.actors);
  if (found === undefined) { return { board: undefined, role: undefined }; }
  return { board: found, role: who.admin ? 'admin' : strongest(roles) };
}

/** Words for a refusal: what the person may not do on a board. */
export function refusal(need: BoardRole, board: BoardRow | undefined, id: string): string {
  if (board === undefined) { return `There is no board ${id}, or you can't see it.`; }
  const verb = need === 'viewer' ? 'see' : need === 'editor' ? 'change tasks on' : 'change';
  return `You may not ${verb} the board "${board.name}": ask its owner for the ${need} role.`;
}
