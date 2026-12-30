/**
 * Per-person systems. A system that acts as a person (Google Calendar) declares `connect` in its manifest.
 * Once an admin has configured it, every person gets its page: they connect their own account (OAuth through the
 * hub's redirect, `/connect/callback`), pick the system's per-person settings, turn each of its fns on or off, choose
 * whether each may act without asking (otherwise an approval), and who else may use the connection. The hub keeps the
 * credentials as a secret owned by the person and sends them on each run that acts as them; the system hands back
 * refreshed ones with `connectionUpdate`.
 */
import { z } from 'zod';
import { ShareRule } from './access.ts';
import { ConnectProvider, ProviderConnect, ProviderToken, SignInVia } from './connect-providers.ts';
import { GinTypeDef } from './gin.ts';
import { PickOption } from './pickers.ts';
import { ActorId, ConnectionId, IDS, InstanceName, Json, LocalName, QualifiedName, SecretId, SYSTEM_NAME_PATTERN, SystemName, Timestamp } from './primitives.ts';
import { SourceKind } from './source-kinds.ts';

/** A per-person fn's switches: whether it is on, and whether it must ask before acting. */
export const ConnectionFnOption = z.object({ on: z.boolean(), ask: z.boolean() });
export type ConnectionFnOption = z.infer<typeof ConnectionFnOption>;

/** How a person connects: an OAuth code flow through the hub's redirect, or a form (an API key) the system checks. */
export const ConnectFlow = z.discriminatedUnion('flow', [
  z.object({ flow: z.literal('oauth') }),
  z.object({ flow: z.literal('form'), form: GinTypeDef }),
  /**
   * The hub signs the person in to a well-known provider itself (`connect-providers.ts`): through fnloom Connect, the
   * hub's own OAuth client, or (`tokenPaste`) a pasted token. It keeps and refreshes the tokens; a run's
   * `RunConnection.credentials` is then a fresh `ProviderToken`. The system needs no connect implementation.
   */
  ProviderConnect.extend({ flow: z.literal('provider') }),
]);
export type ConnectFlow = z.infer<typeof ConnectFlow>;

/**
 * Build 9: how people connect to one instance of an instance-scoped system (`instanceConnect` on the hub link, sent
 * whenever its config changes). `flow` absent: its calls need no connection (shared credentials, or none).
 * `share`: an admin's single connection is used by everyone (a shared OAuth sign-in), rather than each person's own.
 */
export const InstanceConnect = z.object({
  flow: ConnectFlow.optional(),
  share: z.boolean().default(false),
  /** The words on the connect button's card ("Sign in to Linear"). */
  title: z.string().min(1),
});
export type InstanceConnect = z.infer<typeof InstanceConnect>;

/**
 * A connection key: one of the things a key-scoped system (`ConnectDecl.scope: 'key'`) signs in to below its instance,
 * named by the system's own records (an API service of the one `api` instance). People connect per key.
 */
export const ConnectKey = z.string().regex(SYSTEM_NAME_PATTERN).brand<'ConnectKey'>();
export type ConnectKey = z.infer<typeof ConnectKey>;

/**
 * A fn's connection key, for a key-scoped system: a fixed key (an api fn's service, from its kind's description), or the
 * arg whose value names it (a fn that takes the service to act on). With `fn`, a call that leaves `arg` out but names
 * one of the system's fns in that arg (`make_api` changing an api fn) acts through that fn's own key, which the hub
 * sets as `arg` before the run starts.
 */
export const FnConnectKey = z.union([ConnectKey, z.object({ arg: LocalName, fn: LocalName.optional() })]);
export type FnConnectKey = z.infer<typeof FnConnectKey>;

/** A system's `connect` declaration: its page, how to connect, the per-person settings and the fns that act as the person. */
export const ConnectDecl = z.object({
  /** The page's title in the nav ("Calendar"). */
  title: z.string(),
  description: z.string(),
  icon: z.string().optional(),
  how: ConnectFlow,
  /** The type of a person's own settings (the calendars to use); the page edits it with the gin value editor. */
  settings: GinTypeDef,
  /** The fns that act as the person, with their default switches. Each is unavailable to people without a connection. */
  fns: z.record(LocalName, ConnectionFnOption),
  /**
   * Build 9: `instance` makes connections per fleet instance (an MCP server, an API service): each instance says
   * whether and how people connect to it (`instanceConnect` on the hub link, `InstanceConnect`), and every fn that runs
   * on such an instance acts as the person. `key`: connections per key the system's records name (`keys`), below its
   * instance (an API service of the one `api` instance); a fn acts as the person through its key (`FnDecl.connectKey`).
   * Absent, `system`: one connection per person to the whole system.
   */
  scope: z.enum(['system', 'instance', 'key']).optional(),
  /** For `scope: 'key'`: the system's stored type whose records are the keys (each the SDK's `ConnectKeyRecord`). */
  keys: z.object({ type: QualifiedName }).optional(),
  /** Build 9: the switches of a fn `fns` does not name (the runtime fns of an instance-scoped system). */
  defaults: ConnectionFnOption.optional(),
});
export type ConnectDecl = z.infer<typeof ConnectDecl>;

/** Where a connection is. `pending`: started, waiting for the redirect. `expired`: the refresh failed; reconnect. */
export const ConnectionStatus = z.enum(['pending', 'connected', 'expired', 'failed']);
export type ConnectionStatus = z.infer<typeof ConnectionStatus>;

/**
 * The account a connection is to, as the system names it ("ada@example.com"), and, per settings field, the values the
 * account offers for it (its calendars), read when it connected. The page shows those fields as pickers.
 */
export const ConnectionAccount = z.object({
  label: z.string(),
  detail: z.string().optional(),
  /** Per settings field (top-level name): the values to pick from. A field missing here is edited as typed. */
  choices: z.record(z.string(), z.array(PickOption)).optional(),
});
export type ConnectionAccount = z.infer<typeof ConnectionAccount>;

/**
 * The person's own name for one of their accounts ("work", "personal"), shown beside the account's label (its email)
 * and usable instead of it wherever an account is named (a fn's `account` arg).
 */
export const AccountName = z.string().trim().min(1).max(60);
export type AccountName = z.infer<typeof AccountName>;

/** The hub's row for a person's connection to a system (table `connections`). */
export const UserConnection = z.object({
  id: ConnectionId,
  system: SystemName,
  /** Build 9: the instance it is to, for an instance-scoped system (`ConnectDecl.scope`). */
  instance: InstanceName.optional(),
  /** The key it is to, for a key-scoped system (`ConnectDecl.scope: 'key'`). */
  key: ConnectKey.optional(),
  /**
   * A sign-in the hub made itself (`ConnectFlow` `provider`, or a source kind's `connect`): the provider. Its credentials
   * are `ProviderCredentials`, refreshed by the hub.
   */
  provider: ConnectProvider.optional(),
  /**
   * For a provider sign-in: how it was made (`connect`: through fnloom.com; `own`: the hub's own app, or a pasted
   * token), and the scopes the provider granted. Kept in plain beside the sealed tokens so systems (`RunAccount`,
   * `ProviderToken`) and pages can tell without opening them; rows stored before were filled from their tokens.
   */
  via: SignInVia.optional(),
  scopes: z.array(z.string()).optional(),
  owner: ActorId,
  status: ConnectionStatus,
  account: ConnectionAccount.optional(),
  /**
   * Several accounts per person: a person may connect a system more than once (a work and a personal Google account),
   * each its own row with its own credentials, settings, fn switches and sharing. `name` is the person's own name for
   * this one ("work"); absent, it goes by its account's label.
   */
  name: AccountName.optional(),
  /**
   * The account a person's calls use when they name none: one of their connections to the same system (and instance or
   * key) is the default. The first account connected is; another becomes it when the person says so, or when the
   * default is disconnected. Rows stored before several accounts were given it (data step `connections.default-account`).
   */
  isDefault: z.boolean().optional(),
  /** The credentials (tokens) as a secret owned by `owner`; absent while pending. */
  credentials: SecretId.optional(),
  /**
   * The host of the self-hosted server its credentials go to (a pasted token's or an own app's address), when not the
   * provider's own: a system whose `grants.network` has `CONNECTION_SERVERS` may reach it.
   */
  server: z.string().min(1).max(300).optional(),
  expiresAt: Timestamp.optional(),
  /** The person's settings, of the system's `connect.settings` type. */
  settings: Json,
  /** Per fn (local name): the person's switches; a fn missing here takes its declared default. */
  fns: z.record(LocalName, ConnectionFnOption),
  /** Who else may use it: their calls then act as this connection's owner. */
  share: ShareRule,
  /** Why it failed or expired, in plain words. */
  problem: z.string().optional(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type UserConnection = z.infer<typeof UserConnection>;

/** A connection as its page shows it (no credentials). */
export const ConnectionView = UserConnection.omit({ credentials: true });
export type ConnectionView = z.infer<typeof ConnectionView>;

/**
 * One of a person's accounts with a provider as a context source's sign-in step lists it (one sign-in for the connect
 * page and the sources): an account on a connect page (a calendar's, its default marked `isDefault`), or one another
 * source signed in to, each account once. `missingScopes`: what the source kind needs that this account wasn't granted
 * (`missingGrantedScopes`); the step then offers to sign in to the account again with that access too.
 */
export const SourceSignIn = ConnectionView.extend({ missingScopes: z.array(z.string()).optional() });
export type SourceSignIn = z.infer<typeof SourceSignIn>;

/**
 * One of the person's context sources that signs in with an account of theirs: what disconnecting that account would
 * pause (until they sign in again), so the connect page and Settings › Connections can say so first.
 */
export const ConnectionSource = z.object({ id: IDS.contextSource, name: z.string(), kind: SourceKind });
export type ConnectionSource = z.infer<typeof ConnectionSource>;

/**
 * Sign in with a code (fnloom Connect only): for a browser fnloom.com can't send back to the hub (a phone on plain
 * http or a Tailscale address). The person opens `verificationUri` on any device, enters `userCode` (or opens
 * `verificationUriComplete`, the QR code), and signs in there; the hub polls fnloom.com itself until it is done.
 */
export const CodeSignIn = z.object({
  /** The sign-in's connection (pending until it is done): what its status is asked by. */
  id: ConnectionId,
  /** The code to type, `XXXX-XXXX`. */
  userCode: z.string(),
  /** Where to type it (`https://fnloom.com/connect/code`). */
  verificationUri: z.string(),
  /** The same with the code filled in: the link and the QR code. */
  verificationUriComplete: z.string(),
  /** When the code stops working. */
  expiresAt: Timestamp,
});
export type CodeSignIn = z.infer<typeof CodeSignIn>;

/** How a code sign-in stands: still waiting, connected (the account), or ended (failed, cancelled, expired) and why. */
export const CodeSignInStatus = z.object({
  status: z.enum(['waiting', 'connected', 'failed', 'cancelled', 'expired']),
  /** Connected: the connection made or renewed (a renewed account keeps its own id). */
  connection: ConnectionView.optional(),
  problem: z.string().optional(),
  expiresAt: Timestamp.optional(),
});
export type CodeSignInStatus = z.infer<typeof CodeSignInStatus>;

/** A per-person system's page in the nav, with the asker's connections to it. */
export const ConnectPage = z.object({
  system: SystemName,
  decl: ConnectDecl,
  /** Whether an admin has configured the system (until then the page says so). */
  ready: z.boolean(),
  connections: z.array(ConnectionView),
  /** Build 9, an instance-scoped system: its instances people connect to, each with how (`InstanceConnect`). */
  instances: z.array(z.object({ instance: InstanceName, label: z.string(), connect: InstanceConnect })).optional(),
  /** A key-scoped system: its keys people connect to, each with how, and the host its requests go to when it says. */
  keys: z.array(z.object({ key: ConnectKey, label: z.string(), connect: InstanceConnect, host: z.string().optional() })).optional(),
  /** The address the provider sends people back to (`<FNLOOM_URL>/connect/callback`), for an admin to register with its app. */
  redirect: z.string().optional(),
});
export type ConnectPage = z.infer<typeof ConnectPage>;

/**
 * One of a person's accounts as a run sees it (`RunConnection.account`, `accounts`): never its credentials. `label` is
 * the account as the provider or system names it (its email), `name` the person's own name for it ("work").
 */
export const RunAccount = z.object({
  id: ConnectionId,
  label: z.string(),
  name: AccountName.optional(),
  /** The account used when a call names none. */
  isDefault: z.boolean(),
  status: ConnectionStatus,
  /**
   * A provider sign-in's way (`connect`: fnloom.com, `own`: the hub's own app or a pasted token) and the scopes
   * granted: a system chooses its behaviour by them (`SignInVia`). Absent for a system's own sign-in (OAuth or form).
   */
  via: SignInVia.optional(),
  scopes: z.array(z.string()).optional(),
});
export type RunAccount = z.infer<typeof RunAccount>;

/**
 * What a run that acts as a person carries (`RunRequest.connection`): the connection and its revealed credentials.
 * `account` is the account it is (absent from an older hub); `accounts` are all the run's person's own accounts to the
 * same system (and instance or key), the default first, so a fn can list them; only this one's credentials are sent.
 * A run acting as an account someone else shared lists just that one: a person's accounts are theirs to see.
 */
export const RunConnection = z.object({
  id: ConnectionId, owner: ActorId, credentials: Json, settings: Json,
  account: RunAccount.optional(),
  accounts: z.array(RunAccount).optional(),
});
export type RunConnection = z.infer<typeof RunConnection>;

/** Hub → system: begin connecting (`connectStart`). `state` goes through the provider and back to the hub unchanged. */
export const ConnectStart = z.object({ connection: ConnectionId, owner: ActorId, redirect: z.url(), state: z.string(), instance: InstanceName.optional(), key: ConnectKey.optional() });
export type ConnectStart = z.infer<typeof ConnectStart>;

/** Hub → system: the redirect came back (its query `params`) or the form was sent (`form`); answer the account and credentials. */
export const ConnectFinish = z.object({
  connection: ConnectionId,
  owner: ActorId,
  instance: InstanceName.optional(),
  key: ConnectKey.optional(),
  redirect: z.url(),
  answer: z.union([z.object({ params: z.record(z.string(), z.string()) }), z.object({ form: Json })]),
});
export type ConnectFinish = z.infer<typeof ConnectFinish>;

/** The system's answer to `connectFinish`. */
export const ConnectResult = z.union([
  z.object({ account: ConnectionAccount, credentials: Json, expiresAt: Timestamp.optional() }),
  z.object({ problem: z.string() }),
]);
export type ConnectResult = z.infer<typeof ConnectResult>;

/**
 * Hub → system: a sign-in the hub made (`flow: 'provider'`) for this person, with a fresh token: answer the account as
 * the page should show it, with the values its settings pickers offer (the account's calendars). Asked right after the
 * sign-in, and again when a page opens with none.
 */
export const ConnectAccountRequest = z.object({ connection: ConnectionId, owner: ActorId, token: ProviderToken });
export type ConnectAccountRequest = z.infer<typeof ConnectAccountRequest>;

/** System → hub: refreshed credentials for a connection (`connectionUpdate`), or that it can't be refreshed. */
export const ConnectionUpdate = z.object({
  connection: ConnectionId,
  update: z.union([z.object({ credentials: Json, expiresAt: Timestamp.optional() }), z.object({ expired: z.string() })]),
});
export type ConnectionUpdate = z.infer<typeof ConnectionUpdate>;

/** Web: change a connection's settings, fn switches, sharing, name, or whether it is the default account. */
export const ConnectionChange = z.object({
  connection: ConnectionId,
  settings: Json.optional(),
  fns: z.record(LocalName, ConnectionFnOption).optional(),
  share: ShareRule.optional(),
  /** The person's own name for the account ("work"); `null` clears it (the account then goes by its label). */
  name: AccountName.nullable().optional(),
  /** `true`: make it the default account (the one before stops being it). Only a connected account can be. */
  isDefault: z.literal(true).optional(),
});

/**
 * How a fn names the account it acts as (`FnDecl.connectAccount`): the arg whose value is one of the person's accounts
 * (its email, their name for it, or its id). A call without it, or of a fn that says none, uses the default account.
 */
export const FnConnectAccount = z.object({ arg: LocalName });
export type FnConnectAccount = z.infer<typeof FnConnectAccount>;
export type ConnectionChange = z.infer<typeof ConnectionChange>;
