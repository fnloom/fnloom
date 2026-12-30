/**
 * The hub's internal event bus: how modules tell each other what happened without importing each other's
 * implementations. Events are typed by `HubEvents`; the api module relays the browser-facing ones as web events
 * (`SessionEvent`, `UserEvent`) and the link module relays the subscribed ones to systems (`SystemEvent`).
 *
 * Owner: the api lane implements `EventBus` (`bus/memory.ts`); every module publishes and subscribes through it.
 */
import type {
  ActorId, Approval, AuthSessionId, BudgetRule, ChatMessage, DeliveryView, FnRecord, FnStats, HandlerCall, HubMcpId, InstanceName, MessageId, PairingRequest, Presence, QualifiedName, RecordChange, ResourceChange,
  FormKind, OutputLine, ResourceRoot, ResourceUri, RunId, RunUpdate, SessionControls, SessionId, SessionSummary, StateFieldValue, SystemName, SystemStatus, Notification,
  HubIdentity, ModelRole, StreamedCite, TurnId, Compaction,
  ZdrUse, AccessTarget, ShareRule, VaultUse, ModelCallId, Modality, Usd, ContextStatusAction, ChatAccess, ContextTraceId, TraceStep, ContextGroupId, ContextSourceId, SourceAuditRecord, SourceChange,
  Json, EventId, ConnectionId,
} from '@fnloom/core';

/** Every internal event, by name. */
export interface HubEvents {
  /** `clientId`: the sending browser's id for a person's message (`send`), so it can match its echo. */
  'message': { message: ChatMessage; clientId?: string | undefined };
  'message.token': { session: SessionId; message: MessageId; text: string };
  'message.reasoning': { session: SessionId; message: MessageId; text: string };
  /** A whole cite of an assistant message streaming in (citations on); the token after it carries its marker. */
  'message.cite': { session: SessionId; message: MessageId; cite: StreamedCite };
  'session.changed': { session: SessionSummary; participants: readonly ActorId[] };
  /** A session was deleted for good. */
  'session.deleted': { session: SessionId; participants: readonly ActorId[] };
  /** A chat was made from an imported conversation (`chat/transfer/import.ts`): the message index takes it in. */
  'session.imported': { session: SessionId; owner: ActorId };
  /**
   * A chat's owner shared it with a person (`view` or `send`), or stopped (`none`): the person hears of it on their own
   * channel, and once stopped their open windows of it close.
   */
  'session.shared': { session: SessionSummary; user: ActorId; access: ChatAccess | 'none'; by: ActorId };
  'session.controls': { session: SessionId; controls: SessionControls };
  /** A/B compare: a compared turn of a chat changed (a variant started or settled, or one was chosen). */
  'turn.compare': { session: SessionId; turn: TurnId };
  /** A chat's compaction started, finished, failed or was undone (`execution/compaction.ts`). */
  'compaction': { compaction: Compaction };
  /** A chat's suggested next messages changed: offered after `turn`, or cleared (`texts` empty). */
  'chat.suggestions': { session: SessionId; texts: readonly string[]; turn?: TurnId };
  'run.update': { run: RunId; fn: QualifiedName; session?: SessionId; update: RunUpdate };
  /** A run sent its person a notice (`ctx.notify`): it and the runs above it, nearest first (the settled run event's `notified`). */
  'run.notified': { runs: RunId[] };
  'state.changed': { session: SessionId; system: SystemName; fields: StateFieldValue[] };
  'delivery': { session: SessionId; delivery: DeliveryView };
  'handler': { session?: SessionId; call: HandlerCall };
  /** `approvers` answer it; `turnUser` is the person whose turn asked (who also sees it wait). */
  /** `also`: the chat the asking run is in, when that isn't `session` (a subagent's chat, opened like any chat). */
  'approval': { session?: SessionId; also?: SessionId; approval: Approval; approvers: readonly ActorId[]; turnUser: ActorId };
  'presence': { presence: Presence };
  'notification': { notification: Notification };
  'system.status': { system: SystemName; status: SystemStatus };
  /** A connected system has applied a config version the hub pushed (its `configure` call answered). */
  'system.configured': { system: SystemName; version: number };
  /** Build 7: a system kept going past what it declared, so its functions were switched off. */
  'system.paused': { system: SystemName; refusals: number };
  /** Build 7: a system told its admins something (`notifyAdmins`). */
  'system.notice': { system: SystemName; title: string; body: string };
  'system.output': { system: SystemName; line: OutputLine };
  'pairing': { pairing: PairingRequest };
  /**
   * A person's access ended: one sign-in (`session`) or all of theirs (turned off). Their live events stop. `why`: what
   * ended it, when it wasn't that sign-in signing out or the person being turned off.
   */
  'access.ended': { user: ActorId; session?: AuthSessionId; why?: AccessEndedWhy | undefined };
  /** Build 8: the hub's display name changed. */
  'identity': { identity: HubIdentity };
  /**
   * Fns came, went or changed. `added` holds new and re-declared fns alike (what most listeners re-read); `updated`
   * says which of them already existed (a saved fn saved again: a new version), for listeners that tell the two apart.
   */
  'catalog.changed': { added: QualifiedName[]; removed: QualifiedName[]; fns: readonly FnRecord[]; updated?: QualifiedName[] };
  /** A fn's running numbers after one of its runs settled. */
  'fn.stats': { fn: QualifiedName; system: SystemName; stats: FnStats };
  'resources.changed': { system: SystemName; changes: ResourceChange[] };
  /** A stored type's record was created, changed or removed (`data/service.ts`), by anyone; its system hears of it when it wasn't the one. */
  'record.changed': { change: RecordChange };
  /**
   * A system's roots, as it offered them on connect or after it said they changed. `atConnect`: asked as it connected or came
   * up, before it may have started on its config, so none there means none known yet (it says its roots changed once
   * it started).
   */
  'resources.roots': { system: SystemName; instance?: InstanceName; roots: readonly ResourceRoot[]; atConnect?: boolean };
  /** A resource's forms or primary form changed (a form was made), so browsers refresh its badges and open viewer. */
  /** `people`: who sees a file that isn't everyone's; absent for one everyone may see. */
  'resource.forms': { uri: ResourceUri; forms: FormKind[]; people?: ActorId[] | undefined };
  /** A context item was written, linked or forgotten. */
  'context.changed': { name: QualifiedName };
  /** A step of a context trace (`core/context-trace.ts`), for the person running it: the Search tab's tree fills live. */
  'ctx.trace.step': { trace: ContextTraceId; by: ActorId; step: TraceStep };
  /** A context source changed (progress, decisions, imports), told to `to`: the people who may see its group. */
  'context.source': { source: ContextSourceId; group: ContextGroupId; change: SourceChange; to: readonly ActorId[] };
  /** A context source's audit note (`sourceAudit`): created, changed, synced, re-evaluated, paused, rolled back, removed, files decided or removed. */
  'source.audit': SourceAuditRecord;
  'capabilities.changed': Record<string, never>;
  /** Plan item 7: an admin set or cleared a model role, so the fns that need it (`FnDecl.roles`) are worked out again. */
  'model.role.changed': { role: ModelRole };
  /** Zero data retention is required and these models the hub is set to use can't keep it (none: all can, or it's off). */
  'zdr.problems': { problems: readonly ZdrUse[] };
  /** Search names embedders of the removed `embedder` system (none: it names none now); `index/embedder-gone.ts`. */
  'index.embedders.gone': { embedders: readonly string[] };
  /** A hub MCP was made, changed, given a new secret or removed: its endpoint is rebuilt (or taken down). */
  'mcp.changed': { mcp: HubMcpId; removed: boolean };
  /**
   * A budget whose rule says `ask` is used up: a run's call is waiting for someone to raise it, or (no `run`) the hub's
   * own work (`purpose`) is falling back meanwhile.
   */
  'budget.reached': { budget: BudgetRule; run?: RunId | undefined; purpose?: string | undefined; reason: string; session?: SessionId | undefined };
  // ─── Auditable events (`AUDIT_EVENTS`): a stable contract an extension subscribes to ───
  /** A person signed in: with a password, or through a sign-in provider (`external`). */
  'auth.signed-in': { user: ActorId; method: 'password' | 'external' | 'link'; device: string; /** The address the sign-in came from, when known. */ from?: string | undefined };
  /** A person changed their own password (Settings › Account); `signedOut`: how many of their other devices that signed out. */
  'auth.password-changed': { user: ActorId; signedOut: number; /** The address the change came from, when known. */ from?: string | undefined };
  /** A sign-in was refused (wrong password, unknown or turned-off person, a provider's claims refused). */
  'auth.sign-in-refused': { method: 'password' | 'external' | 'link'; reason: string; /** The address the try came from, when known. */ from?: string | undefined };
  /** An admin-only web API call succeeded: who, the endpoint's name, and whether it only read (`api/web/admin-actions.ts`). */
  'admin.action': { by: ActorId; endpoint: string; read: boolean; /** The address the call came from. */ from?: string | undefined };
  /** Who sees and may use something changed. */
  'permission.changed': { by: ActorId; change: PermissionChange };
  /** A Vault entry was used, refused, revealed or changed: its audit row, without even a value's last characters. */
  'vault.used': { use: Omit<VaultUse, 'last4'> };
  /** A model call ended (done, failed or stopped), with what it cost. */
  'model.call': {
    /** Its record; absent for a call a hook refused before the records opened (`refused`). */
    call?: ModelCallId | undefined;
    modality: Modality; provider: string; model: string; status: 'done' | 'failed' | 'aborted' | 'refused'; cost: Usd; tokens: number;
    /** Why a hook refused it (`status` `refused`, or `failed` when refused after the records opened). */
    refused?: string | undefined;
    run?: RunId | undefined; purpose?: string | undefined;
  };
  /**
   * A system recorded something it did for the audit log (`ctx.audit`, the `audit` grant), published only when the hub
   * has `audit.systems` (its audit log keeps systems' entries); never sent to other hubs: the system and instance, `caller` (the person its run is for, or the system's own actor outside
   * a run), `actor` (whom it says it acted for, when it says), the run, and the entry's action, target and detail.
   */
  'system.audit': {
    system: SystemName; instance: InstanceName; caller: ActorId; actor?: ActorId | undefined; run?: RunId | undefined;
    action: string; target: { type: string; id: string }; detail?: Json | undefined; at: number;
  };
  /**
   * A removal of a record applied the refs other stored types declare onto it (`data/refs.ts`): it cleared them from
   * the records that named it (`cleared`: each type and field, and how many records), or it was refused because records
   * name it (`refused`, with why). Who removed it (`by`, `bySystem`, `run`), the removed record's type and id.
   */
  'record.refs': {
    type: QualifiedName; id: string; outcome: 'cleared' | 'refused';
    refs: ReadonlyArray<{ readonly type: QualifiedName; readonly field: string; readonly records: number }>;
    reason?: string | undefined; by: ActorId; bySystem?: SystemName | undefined; run?: RunId | undefined;
  };
  /** An MCP client called a fn on one of the hub's MCPs: the run it started, or why it was refused. */
  'mcp.call': { mcp: HubMcpId; fn: QualifiedName; actor: ActorId; run?: RunId | undefined; refused?: string | undefined; label?: string | undefined };
  /** Someone decided context proposals: accepted (wholly or partly) or rejected. */
  'context.decision': ContextDecision;
  /** A worker joined the hub (`placement` local or remote): the name and identity it proved, its pools and address. */
  'worker.joined': { worker: string; id: string; placement: 'local' | 'remote'; identity: string; pools: readonly string[]; version: string; address?: string | undefined };
  /** A worker left (its connection closed). */
  'worker.left': { worker: string; id: string; placement: 'local' | 'remote'; identity: string };
  /** A worker was refused (a wrong token or key, an old protocol, too many tries from its address). */
  'worker.refused': { id: string; placement: 'local' | 'remote'; why: string; address?: string | undefined };
  /** A task ended its worker twice and is not tried again (`Poison`). */
  'worker.task.poisoned': { task: string; item: string; pool: string; error: string; run?: string | undefined };
  /**
   * A task finished on a worker or in the hub: the compute it took, for metering (wall and CPU time, bytes in and out,
   * where it ran and for which run).
   */
  /**
   * A system's contract was imported (a manifest or a patch): the events module catalogs the events it declares and
   * tells it which are on.
   */
  'system.contract': { system: SystemName; instance: InstanceName };
  /**
   * An event was stored in the log (`events/service.ts`): its seq, id, name and family, and whether it is a test event,
   * never its payload. It nudges the durable consumers that hear it here and, crossing hubs, on every hub that shares
   * the data. `family` is null for an event of no family; absent (a hub from before it was sent), every consumer wakes.
   */
  'event': { seq: number; id: EventId; name: QualifiedName; system: SystemName; family?: string | null; test?: true };
  // ─── Facts the events module stores as hub events (`events/native.ts`) ───
  /**
   * A person's connection failed even after a refresh, so it needs connecting again (`connections/service.ts`: a
   * refresh refused, a system's `connectionUpdate` with `expired`, or its `connectionProblem`). Published once, when it
   * goes from connected to needing it.
   */
  'connection.problem': { connection: ConnectionId; system: SystemName; person: ActorId; account: string; problem: string };
  /** A budget passed 80% of its limit (`execution/ledger.ts`), once per budget (and person) per period. */
  'budget.warning': { budget: BudgetRule; person?: ActorId | undefined; used: Usd };
  /** A model pool member was backed off three times in a row (`models/pool-members.ts`), or took work again after. */
  'provider.down': { provider: string; pool: string; error: string; until: number };
  'provider.recovered': { provider: string; pool: string; downFor: number };
  /** The update feed has a newer version than the last one found (`updates/service.ts`). */
  'update.available': { version: string; notes: string; channel: string };
  /** An install started, finished or failed (`updates/service.ts`). */
  'update.started': { from: string; to: string; stage?: string | undefined };
  'update.applied': { from: string; to: string };
  'update.failed': { from: string; to: string; stage?: string | undefined; error: string };
  /** A copy of the hub's data was made, or failed (an update's backup step). */
  'backup.done': { where: string; bytes?: number | undefined };
  'backup.failed': { where: string; error: string };
  /** A scheduled job threw three firings in a row (`jobs/index.ts`). */
  'job.failed': { job: string; error: string; count: number };
  /** 30, 7 and 1 days before a license's updates or the license itself end. */
  'license.expiring': { edition: string; endsAt: number; what: 'updates' | 'license'; days: number };
  /** The index finished building a new space after an embedder change (`index/indexer.ts`). */
  'index.rebuilt': { space: string; items: number; ms: number };
  'worker.task': {
    task: string; pool: string; ranOn: 'worker' | 'hub'; worker?: string | undefined; placement?: 'local' | 'remote' | undefined;
    wallMs: number; cpuMs?: number | undefined; bytesIn: number; bytesOut: number; run?: string | undefined;
    /** The attempt failed (it is still charged for what it took). */
    failed?: boolean | undefined;
  };
}

export type HubEventName = keyof HubEvents;

/** What changed in who may see or do what (`permission.changed`). */
export type PermissionChange =
  /** A fn, resource root, context item or connection's sharing. */
  | { readonly kind: 'sharing'; readonly target: AccessTarget; readonly owner: ActorId; readonly visibility: ShareRule['visibility']; readonly with: readonly ActorId[] }
  /** A person's role or sign-in. */
  | { readonly kind: 'role'; readonly user: ActorId; readonly role?: 'admin' | 'member' | undefined; readonly disabled?: boolean | undefined }
  /** A person joined or left a group. */
  | { readonly kind: 'membership'; readonly group: ActorId; readonly user: ActorId; readonly member: boolean }
  /** A context group (its managers, members and rules) was added, changed or removed. */
  | { readonly kind: 'context-group'; readonly group: string; readonly action: 'added' | 'updated' | 'removed' | 'switched-off' | 'switched-on' | 'deleted' }
  /** A chat was shared with a person (to read it, or to send in it too), or no longer is (`none`). */
  | {
    readonly kind: 'chat'; readonly session: SessionId; readonly owner: ActorId; readonly user: ActorId; readonly access: ChatAccess | 'none';
    /** The chat's title and the person's name and email when it changed, so a record reads without looking them up. */
    readonly title: string; readonly name?: string | undefined; readonly email?: string | undefined;
  }
  /** A context group's budget was set or cleared by one of its managers (`context-insight/budgets.ts`). */
  | { readonly kind: 'context-budget'; readonly group: string; readonly action: 'set' | 'cleared'; readonly maxCost?: number | undefined; readonly days?: number | undefined };

/** Someone decided about context (`context.decision`): proposals accepted or rejected, or items' status set. */
export interface ContextDecision {
  readonly by: ActorId;
  /** Proposals (`hub/ctx_decide`) or items' status (`hub/ctx_status`: approve, hide, restore, confirm removal). */
  readonly on: 'proposals' | 'status';
  readonly decision: 'accept' | 'reject' | ContextStatusAction;
  /** Each proposal or item decided (its id or name) and where it ended. */
  readonly items: ReadonlyArray<{ readonly id: string; readonly status: string }>;
}

/** What ended a sign-in, besides that sign-in signing out or its person being turned off. */
export type AccessEndedWhy = 'signed out from another device' | 'password changed';

/**
 * The auditable events: a stable list an extension subscribes to (`HubExtension.events`) for an audit log or its
 * export to security monitoring. Names and fields only grow; one is never renamed or removed without a major version.
 */
export const AUDIT_EVENTS = {
  'auth.signed-in': 'A person signed in.',
  'auth.sign-in-refused': 'A sign-in was refused.',
  'auth.password-changed': 'A person changed their own password.',
  'admin.action': 'An admin-only web API call succeeded.',
  'permission.changed': 'Who sees and may do what changed: sharing, a role, a membership, a context group, a chat shared with a person.',
  'vault.used': 'A Vault entry was used, refused, revealed or changed.',
  'model.call': 'A model call ended, or a hook refused it.',
  'mcp.call': 'An MCP client called a fn (with the label of its session token or session secret, when it used one).',
  'context.decision': 'Context proposals were accepted or rejected, or context items were approved, hidden, restored or removed.',
  'source.audit': 'A context source was created, changed, synced, re-evaluated, paused, resumed, rolled back or removed; a person included or excluded its files; or files were removed from it.',
  'worker.joined': 'A worker joined the hub: one of the launcher’s on this machine, or another machine with a join token or key.',
  'worker.left': 'A worker left the hub.',
  'worker.refused': 'A worker was refused: a wrong token or key, an old protocol, or too many tries.',
  'worker.task.poisoned': 'A task ended its worker twice and is not tried again.',
  'worker.task': 'A worker task finished, or one attempt at it failed: the compute it took (time, CPU, bytes), where it ran and for which run.',
  'record.refs': 'A record’s removal cleared the refs other records held to it, or was refused because records name it.',
  'system.audit': 'A system recorded something it did (a task’s state changed, a board member added): its action, target, who it acted for and a little detail.',
} as const satisfies { readonly [E in HubEventName]?: string };

/** An auditable event's name. */
export type AuditEventName = keyof typeof AUDIT_EVENTS;

/** A typed publish/subscribe bus. Listeners run after the publishing call returns; a listener that throws or rejects is logged, not propagated. */
export interface EventBus {
  publish<E extends HubEventName>(event: E, data: HubEvents[E]): void;
  /** Returns the unsubscribe. */
  subscribe<E extends HubEventName>(event: E, listener: (data: HubEvents[E]) => void | Promise<void>): () => void;
}
