/**
 * Several accounts per person (a work and a personal Google account): the rules over a person's connections to one
 * system (and instance or key), each an account. One of them is the default, used when a call names none; a call of a
 * fn that declares `connectAccount` may name another by its email (label), the person's name for it, or its id.
 *
 * Owner: the hub lane. The service (`service.ts`) keeps the default one per group as accounts come and go; the data
 * step (`markDefaultAccounts`) gave the rows stored before several accounts theirs.
 */
import { PROVIDER_LABELS, type ActorId, type ConnectionId, type Json, type RunAccount, type UserConnection } from '@fnloom/core';
import type { HubStore } from '../store/index.ts';
import { allRows } from '../store/rows.ts';

/** The rows a group of accounts is told apart by: one person's connections to one system, instance and key. */
interface GroupRow { readonly owner: string; readonly system: string; readonly instance?: string | undefined; readonly key?: string | undefined }

/** The group a connection belongs to, as one text. */
export function accountGroup(row: GroupRow): string {
  return `${row.owner}\u0000${row.system}\u0000${row.instance ?? ''}\u0000${row.key ?? ''}`;
}

/** Whether two connections are accounts of the same group. */
export function sameGroup(a: GroupRow, b: GroupRow): boolean {
  return accountGroup(a) === accountGroup(b);
}

/** Text compared without regard to case or the spaces around it. */
function folded(text: string): string {
  return text.trim().toLocaleLowerCase();
}

/**
 * The account label two sign-ins can be told to be the same account by: the label the provider or system gave it,
 * unless it is only the provider's name (an account the hub couldn't name), which says nothing about which account.
 */
export function accountKey(row: Pick<UserConnection, 'account' | 'provider'>): string | undefined {
  const label = row.account?.label;
  if (label === undefined || label.trim() === '') return undefined;
  if (row.provider !== undefined && folded(label) === folded(PROVIDER_LABELS[row.provider])) return undefined;
  return folded(label);
}

/** How an account is named to a person or a model: their name for it with its label, or the label. */
export function accountWords(row: Pick<UserConnection, 'account' | 'name' | 'id'>): string {
  const label = row.account?.label ?? row.id;
  return row.name === undefined || folded(row.name) === folded(label) ? label : `${row.name} (${label})`;
}

/** Whether a call's account text names this connection: its id, the person's name for it, or its label. */
export function namesAccount(row: Pick<UserConnection, 'id' | 'name' | 'account'>, named: string): boolean {
  const want = folded(named);
  return row.id === named.trim() || (row.name !== undefined && folded(row.name) === want) || (row.account !== undefined && folded(row.account.label) === want);
}

/** The account a call names, from its args (`FnDecl.connectAccount`): the arg's text, or undefined for the default. */
export function namedAccount(arg: string | undefined, args: Json | undefined): string | undefined {
  if (arg === undefined || args === null || typeof args !== 'object' || Array.isArray(args)) return undefined;
  const value = args[arg];
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

/** What choosing an account among the connections a person may use came to. */
export type AccountChoice =
  | { readonly found: UserConnection }
  | { readonly found: undefined; readonly named?: string | undefined; readonly accounts: readonly string[] };

/**
 * Choose the connection a call acts as among those the person may use (connected, theirs or shared with them, of one
 * system, instance or key). Named: theirs first, then shared ones, by id, name or label; else none (with the person's
 * own accounts to name). Not named: their default; when their default is not usable (expired), none, rather than act
 * as another of their accounts unasked; with no default (none of theirs), their newest, else the newest shared.
 */
export function chooseAccount(usable: readonly UserConnection[], actor: ActorId, named: string | undefined, ownDefault: UserConnection | undefined): AccountChoice {
  const own = usable.filter((row) => row.owner === actor);
  const shared = usable.filter((row) => row.owner !== actor);
  if (named !== undefined) {
    const found = own.find((row) => namesAccount(row, named)) ?? shared.find((row) => namesAccount(row, named));
    return found === undefined ? { found: undefined, named, accounts: [...own].sort(accountOrder).map(accountWords) } : { found };
  }
  if (ownDefault !== undefined) {
    const found = own.find((row) => row.id === ownDefault.id);
    return found === undefined ? { found: undefined, accounts: [] } : { found };
  }
  const found = own.find((row) => row.isDefault === true) ?? own[0] ?? shared[0];
  return found === undefined ? { found: undefined, accounts: [] } : { found };
}

/** An account as a run sees it (no credentials). */
export function runAccount(row: UserConnection): RunAccount {
  return {
    id: row.id, label: row.account?.label ?? row.id, ...(row.name === undefined ? {} : { name: row.name }), isDefault: row.isDefault === true, status: row.status,
    ...(row.via === undefined ? {} : { via: row.via }), ...(row.scopes === undefined ? {} : { scopes: [...row.scopes] }),
  };
}

/** A group's accounts in the order people see them: the default first, then the oldest first. */
export function accountOrder(a: UserConnection, b: UserConnection): number {
  return (b.isDefault === true ? 1 : 0) - (a.isDefault === true ? 1 : 0) || a.createdAt - b.createdAt;
}

/** The account to make the default of a group that has none: the newest connected one, else the newest of any. */
export function nextDefault(rows: readonly UserConnection[], except?: ConnectionId): UserConnection | undefined {
  const left = rows.filter((row) => row.id !== except && row.status !== 'pending').sort((a, b) => b.createdAt - a.createdAt);
  return left.find((row) => row.status === 'connected') ?? left[0];
}

/**
 * Data step `connections.default-account`: every group of accounts stored before several accounts (one connection per
 * person per system, the newest used) gets its default: the newest connected one, the one that was being used. Groups
 * that have one are left alone, so it can run again. The number of rows marked.
 */
export async function markDefaultAccounts(store: HubStore): Promise<number> {
  const table = store.table('connections');
  const groups = new Map<string, UserConnection[]>();
  for (const row of await allRows(table)) {
    if (row.status === 'pending') continue;
    const key = accountGroup(row);
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  let marked = 0;
  for (const rows of groups.values()) {
    if (rows.some((row) => row.isDefault === true)) continue;
    const chosen = nextDefault(rows);
    if (chosen === undefined) continue;
    await table.update(chosen.id, { isDefault: true });
    marked += 1;
  }
  return marked;
}
