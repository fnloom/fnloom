/**
 * Several accounts per person (a work and a personal Google account): the SDK surface a per-person (`connect`) system
 * uses to let a call pick which of the person's accounts it acts as.
 *
 * The hub keeps one connection per account, each with its own credentials, and picks the one a run acts as before it
 * starts (so an approval names the account it will use). A fn opts in by declaring the arg that names the account:
 *
 * ```ts
 * fn({
 *   name: 'list_events', description: '…',
 *   args: g.obj({ from: g.text(), to: g.text(), account: accountArg() }),
 *   connectAccount: { arg: 'account' },
 *   …
 * });
 * ```
 *
 * The arg takes the account's email (its label), the person's own name for it ("work") or its connection id, matched
 * without regard to case; absent, the person's default account. A name that matches none of their accounts is refused
 * before the run, naming the accounts they have. In the run, `ctx.connection.account` is the account picked and
 * `ctx.connection.accounts` every account the person has connected to the system (the default first): a fn that lists
 * them (`accountsOf`) lets an agent see what to name. A fn that declares no `connectAccount` always acts as the default,
 * as every fn did before several accounts.
 *
 * How each account was signed in decides what a system can do with it: `account.via` (and a provider token's `via`) is
 * `connect` for a sign-in through fnloom.com, whose apps allow only the scopes fnloom.com lists, and `own` for one
 * through the hub's own OAuth app (or a pasted token); `account.scopes` are the scopes granted. `hasScopes` checks them.
 */
import type { RunAccount, RunConnection, SignInVia } from '@fnloom/core';
import { g } from './gin.ts';

/** The words every `account` arg carries, so a model knows what to put there. */
export const ACCOUNT_ARG_DOCS = 'Which of the person\'s connected accounts to act as: its email (ada@work.example), the name they gave it ("work"), or its id. Leave it out for their default account.';

/** The `account` arg of a fn that declares `connectAccount: { arg: 'account' }`: optional text, documented for models. */
export function accountArg(docs: string = ACCOUNT_ARG_DOCS) {
  return g.field(g.optional(g.text({ minLength: 1, maxLength: 320 })), { docs });
}

/** An account as a fn result shows it: its label, the person's name for it, whether it is the default, and its state. */
export interface AccountListing {
  readonly id: string;
  readonly email: string;
  readonly name?: string | undefined;
  readonly isDefault: boolean;
  readonly connected: boolean;
  /** A provider sign-in's way: `connect` (fnloom.com) or `own` (the hub's own app, or a pasted token). */
  readonly via?: SignInVia | undefined;
  /** The scopes the provider granted. */
  readonly scopes?: readonly string[] | undefined;
}

/**
 * The run's person's accounts to this system, the default first, for a fn that lists them (no credentials). A run from
 * an older hub, which names no accounts, lists the one it acts as.
 */
export function accountsOf(connection: RunConnection | undefined): AccountListing[] {
  if (connection === undefined) return [];
  const all: readonly RunAccount[] = connection.accounts ?? (connection.account === undefined ? [] : [connection.account]);
  return all.map((account) => ({
    id: account.id, email: account.label, ...(account.name === undefined ? {} : { name: account.name }), isDefault: account.isDefault, connected: account.status === 'connected',
    ...(account.via === undefined ? {} : { via: account.via }), ...(account.scopes === undefined ? {} : { scopes: [...account.scopes] }),
  }));
}

/** How an account is named in words: the person's name for it with its label ("work (ada@work.example)"), or the label. */
export function accountWords(account: Pick<RunAccount, 'label' | 'name'>): string {
  return account.name === undefined || account.name === account.label ? account.label : `${account.name} (${account.label})`;
}

/**
 * Whether a sign-in (an account, or a source's provider token) was granted every one of these scopes. A sign-in that
 * names no scopes (from an older hub) is taken to have none.
 */
export function hasScopes(signIn: { readonly scopes?: readonly string[] | undefined } | undefined, ...wanted: readonly string[]): boolean {
  const granted = new Set(signIn?.scopes ?? []);
  return wanted.every((scope) => granted.has(scope));
}
