/**
 * The bus bridge: the hub's own events (`hub/…`, declared in `@fnloom/core` `NATIVE_EVENTS`) emitted from the bus
 * events that tell them, so no module has to change to get its event. Each bus event becomes at most one stored event
 * per fact (a fact the bus repeats, such as a message saved again, is keyed by `dedupe`), with the payload its
 * declaration types, and with the source the fact has: a run's events are emitted in that run (its person, chat and
 * cause chain are stamped from it), the rest as the person who acted, else the hub.
 *
 * The never-events (`NEVER_EVENTS`: streamed tokens, presence, trace steps, …) have no route here, so they never
 * fire. A few native events have no bus fact yet and are left for their modules to emit through
 * `EventService.emit({ system: 'hub', actor }, …)`: `input.requested` / `input.answered`, `notice.answered`,
 * `system.installed` / `live` / `updated`, `package.installed`, `connection.connected` / `disconnected`,
 * `context.item_added` / `item_forgotten`, `memory.saved`, `context.review_needed`, `resource.changed` /
 * `imported`, `person.added` / `removed` and `data.type_changed`. `webhook.received` is emitted by the inbound
 * webhook endpoints (`webhooks.ts`), one per call.
 */
import type { Logger } from '@ayepi/log';
import {
  isSettled, NEVER_EVENTS,
  type ActorId, type BudgetRule, type ChatMessage, type Json, type JsonObject, type RunId, type SessionSummary, type StampedAudience,
} from '@fnloom/core';
import type { EventBus, HubEventName, HubEvents } from '../bus.ts';
import type { HubStore } from '../store/index.ts';
import { HUB_EVENTS_SYSTEM } from './catalog.ts';
import type { EventService } from './service.ts';

/** What the bridge reads and emits with. */
export interface NativeBridgeDeps {
  readonly bus: Pick<EventBus, 'subscribe'>;
  readonly service: () => Pick<EventService, 'emit'>;
  readonly store: HubStore;
  readonly log: Pick<Logger, 'warn'>;
  /** A connected system's version and link protocol now. */
  readonly systemInfo?: (system: string) => Promise<{ readonly version: string; readonly protocol: number } | undefined>;
  /** A fn's sharing in a word (`private`, `members`, `groups`, …). */
  readonly fnVisibility?: (fn: string) => Promise<string | undefined>;
  /** The hub's capabilities now, to say which came and went. */
  readonly capabilities?: () => readonly string[];
}

/** One emit the bridge makes. */
interface Out {
  readonly name: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly actor?: string | undefined;
  readonly run?: RunId | undefined;
  readonly dedupe?: string | undefined;
  readonly audience?: readonly StampedAudience[] | undefined;
}

/** The bus events that never become stored events. */
const NEVER = new Set<string>(NEVER_EVENTS);

/** What each bus event becomes. */
type Routes = { readonly [E in HubEventName]?: (data: HubEvents[E]) => Promise<readonly Out[]> | readonly Out[] };

/** Text cut to at most `max` characters. */
const cut = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** A payload as JSON: fields that are undefined left out (an optional field is absent, never null). */
function json(payload: Readonly<Record<string, unknown>>): JsonObject {
  const out: JsonObject = {};
  for (const [key, value] of Object.entries(payload)) if (value !== undefined) out[key] = value as Json; // eslint-disable-line @typescript-eslint/consistent-type-assertions -- the bridge's payloads are built from JSON values
  return out;
}

/** A chat message's text (its text parts), the first 500 characters. */
function messageText(message: ChatMessage): string {
  return cut(message.parts.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join(' ').trim(), 500);
}

/** A budget's scope in the event's words, and its person or group. */
function budgetScope(rule: BudgetRule, person?: ActorId): { scope: 'hub' | 'person' | 'group'; person?: string; group?: string } {
  if (rule.target.scope === 'user') return { scope: 'person', person: rule.target.user };
  if (rule.target.scope === 'group') return { scope: 'group', group: rule.target.group, ...(person === undefined ? {} : { person }) };
  return { scope: 'hub', ...(person === undefined ? {} : { person }) };
}

/** A budget's period in words. */
function periodOf(rule: BudgetRule): string {
  return typeof rule.period === 'string' ? rule.period : JSON.stringify(rule.period.window);
}

/** The most chats whose title and owner the bridge remembers (to tell a rename and who a deleted chat was). */
const KNOWN_CHATS = 5_000;
/** A chat whose first save is this close to its creation is new. */
const NEW_CHAT = 2_000;

/** Emits the hub's own events from the bus. */
export class NativeEventBridge {
  readonly #deps: NativeBridgeDeps;
  readonly #stops: Array<() => void> = [];
  readonly #chats = new Map<string, { title: string; owner: string }>();
  readonly #notified = new Set<string>();
  readonly #savedFns = new Map<string, { kind: string; owner: string }>();
  #capabilities: Set<string> | undefined;
  /** Bus facts are bridged one at a time, in the order the bus told them (a repeat then finds its dedupe key). */
  #queue: Promise<void> = Promise.resolve();

  constructor(deps: NativeBridgeDeps) {
    this.#deps = deps;
  }

  /** Start bridging; every route subscribes to its bus event. */
  start(): void {
    this.#capabilities = new Set(this.#deps.capabilities?.() ?? []);
    const routes = this.#routes();
    for (const name of Object.keys(routes) as HubEventName[]) { // eslint-disable-line @typescript-eslint/consistent-type-assertions -- the routes' own keys
      if (NEVER.has(name)) continue;
      this.#stops.push(this.#subscribe(routes, name));
    }
  }

  stop(): void {
    for (const stop of this.#stops.splice(0)) stop();
  }

  /** Resolves once every fact told so far is bridged (tests, and a stop that waits). */
  idle(): Promise<void> {
    return this.#queue;
  }

  #subscribe<E extends HubEventName>(routes: Routes, name: E): () => void {
    const route = routes[name] as ((data: HubEvents[E]) => Promise<readonly Out[]> | readonly Out[]) | undefined; // eslint-disable-line @typescript-eslint/consistent-type-assertions -- each route takes its own event's data
    if (route === undefined) return () => undefined;
    return this.#deps.bus.subscribe(name, (data) => {
      this.#queue = this.#queue.then(() => this.#bridge(name, () => route(data)));
    });
  }

  /** Run a route and emit what it says; a failure is logged, never thrown into the bus. */
  async #bridge(name: string, route: () => Promise<readonly Out[]> | readonly Out[]): Promise<void> {
    try {
      for (const out of await route()) {
        await this.#deps.service().emit(
          { system: HUB_EVENTS_SYSTEM, ...(out.run === undefined ? {} : { run: out.run }), ...(out.actor === undefined ? {} : { actor: out.actor }) },
          { name: out.name, payload: json(out.payload), ...(out.dedupe === undefined ? {} : { dedupe: out.dedupe }), ...(out.audience === undefined ? {} : { audience: out.audience }) },
        );
      }
    } catch (error) {
      this.#deps.log.warn('events.native.failed', { bus: name, error: error instanceof Error ? error.message : String(error) });
    }
  }

  #remember(session: Pick<SessionSummary, 'id' | 'title' | 'owner'>): { title: string; owner: string } | undefined {
    const had = this.#chats.get(session.id);
    this.#chats.delete(session.id);
    this.#chats.set(session.id, { title: session.title, owner: session.owner });
    if (this.#chats.size > KNOWN_CHATS) { const oldest = this.#chats.keys().next().value; if (oldest !== undefined) this.#chats.delete(oldest); }
    return had;
  }

  /** What each bus event becomes. */
  #routes(): Routes {
    const store = this.#deps.store;
    return {
      // ─── Chats and messages ───
      'message': ({ message }) => {
        if (message.role === 'user') {
          return [{ name: 'message.sent', actor: message.author, dedupe: `sent:${message.id}`, payload: { chat: message.session, message: message.id, author: message.author, text: messageText(message), via: 'typed', replyTo: message.replyTo } }];
        }
        if (message.role !== 'assistant') return [];
        if (message.status === 'done') {
          return [{ name: 'message.answered', dedupe: `answered:${message.id}`, payload: { chat: message.session, message: message.id, turn: message.turn, text: messageText(message), runs: message.runs.length, cost: 0 } }];
        }
        if (message.status === 'failed') return [{ name: 'turn.failed', dedupe: `failed:${message.turn}`, payload: { chat: message.session, turn: message.turn, reason: 'the answer failed', stopped: false } }];
        return [];
      },
      'session.changed': ({ session }) => {
        const had = this.#remember(session);
        if (Math.abs(session.updatedAt - session.createdAt) <= NEW_CHAT && had === undefined) {
          return [{ name: 'chat.created', actor: session.owner, dedupe: `chat:${session.id}`, payload: { chat: session.id, title: session.title, owner: session.owner, by: session.owner, kind: 'chat' } }];
        }
        if (had !== undefined && had.title !== session.title) return [{ name: 'chat.renamed', payload: { chat: session.id, from: had.title, to: session.title } }];
        return [];
      },
      'session.shared': ({ session, user, access, by }) => {
        this.#remember(session);
        return [{ name: 'chat.shared', actor: by, payload: { chat: session.id, title: session.title, user, access, by } }];
      },
      'session.deleted': ({ session, participants }) => {
        const known = this.#chats.get(session);
        this.#chats.delete(session);
        const owner = known?.owner ?? participants[0] ?? 'hub';
        // the chat is gone, so its participants at deletion are stamped
        const audience: StampedAudience[] = participants.length === 0 ? [{ kind: 'admins' }] : [{ kind: 'people', people: [...participants] }];
        return [{ name: 'chat.deleted', audience, payload: { chat: session, title: known?.title ?? '', owner, by: owner } }];
      },
      'compaction': ({ compaction }) => (compaction.status === 'running' ? [] : [{
        name: 'chat.compacted', dedupe: `compaction:${compaction.id}:${compaction.status}`,
        payload: { chat: compaction.session, compaction: compaction.id, status: compaction.status, tokensBefore: compaction.tokensBefore, tokensAfter: compaction.tokensAfter ?? 0 },
      }]),
      'chat.suggestions': ({ session, texts, turn }) => (texts.length === 0 ? [] : [{ name: 'chat.suggestions', payload: { chat: session, turn, count: texts.length } }]),

      // ─── Runs, approvals and notifications ───
      'run.notified': ({ runs }) => {
        for (const run of runs) { this.#notified.add(run); if (this.#notified.size > 10_000) { const first = this.#notified.values().next().value; if (first !== undefined) this.#notified.delete(first); } }
        return [];
      },
      'run.update': async ({ run: id, update }) => {
        if (update.type !== 'status') return [];
        const run = await store.table('runs').get(id);
        if (run === undefined) return [];
        const base = { run: run.id, fn: run.fn, system: run.system, chat: run.session };
        if (update.status === 'running') {
          return [{ name: 'run.started', run: run.id, dedupe: `started:${run.id}`, payload: { ...base, by: run.actor, parent: run.parent, priority: run.priority } }];
        }
        if (isSettled(update.status)) {
          const error = run.outcome?.status === 'failed' ? run.outcome.error.message : run.outcome?.status === 'cancelled' ? run.outcome.error?.message : undefined;
          const ms = Math.max(0, (run.endedAt ?? run.startedAt ?? run.createdAt) - (run.startedAt ?? run.createdAt));
          return [{
            name: 'run.settled', run: run.id, dedupe: `settled:${run.id}`,
            payload: { ...base, status: update.status, by: run.actor, parent: run.parent, ms: Math.round(ms), cost: run.totalCost, error: error === undefined ? undefined : cut(error, 200), notified: this.#notified.has(run.id) },
          }];
        }
        const why = update.status === 'awaiting-approval' ? 'approval' : update.status === 'waiting' ? 'input' : update.status === 'paused' ? 'paused' : undefined;
        return why === undefined ? [] : [{ name: 'run.waiting', run: run.id, payload: { run: run.id, fn: run.fn, why, chat: run.session } }];
      },
      'approval': ({ approval, approvers, session }) => {
        const base = { approval: approval.id, run: approval.run, fn: approval.fn, approvers: [...approvers] };
        if (approval.status === 'pending') {
          return [{ name: 'approval.requested', run: approval.run, dedupe: `approval:${approval.id}:pending`, payload: { ...base, summary: cut(approval.preview?.title ?? approval.fn, 300), chat: session } }];
        }
        return [{ name: 'approval.decided', run: approval.run, dedupe: `approval:${approval.id}:${approval.status}`, payload: { ...base, status: approval.status, by: approval.decisions.at(-1)?.by } }];
      },
      'notification': ({ notification }) => [{
        name: 'notification.sent', dedupe: `notification:${notification.id}`,
        payload: { notification: notification.id, person: notification.user, reason: notification.reason, title: cut(notification.title, 300) },
      }],

      // ─── Fns ───
      'catalog.changed': async ({ added, removed, fns, updated }) => {
        const out: Out[] = [];
        const updatedSet = new Set(updated ?? []);
        const contract = new Map<string, { added: string[]; removed: string[] }>();
        for (const fn of fns) {
          if (!added.includes(fn.name)) continue;
          if (fn.origin === 'runtime' && fn.addedBy !== undefined) {
            this.#savedFns.set(fn.name, { kind: fn.decl.kind, owner: fn.addedBy });
            const version = (await store.table('fnVersions').find({ where: { fn: fn.name }, order: [['number', 'desc']], limit: 1 })).items[0]?.number ?? 1;
            out.push({
              name: 'fn.saved', actor: fn.addedBy,
              payload: { fn: fn.name, kind: fn.decl.kind, version, created: !updatedSet.has(fn.name), owner: fn.addedBy, by: fn.addedBy, visibility: (await this.#deps.fnVisibility?.(fn.name)) ?? 'private' },
            });
          } else {
            const entry = contract.get(fn.system) ?? { added: [], removed: [] };
            entry.added.push(fn.name);
            contract.set(fn.system, entry);
          }
        }
        for (const name of removed) {
          const saved = this.#savedFns.get(name);
          if (saved !== undefined) {
            this.#savedFns.delete(name);
            out.push({ name: 'fn.removed', payload: { fn: name, kind: saved.kind, owner: saved.owner, by: saved.owner } });
            continue;
          }
          const system = name.split('/')[0] ?? '';
          const entry = contract.get(system) ?? { added: [], removed: [] };
          entry.removed.push(name);
          contract.set(system, entry);
        }
        for (const [system, entry] of contract) {
          out.push({ name: 'fns.changed', payload: { system, added: entry.added.slice(0, 50), removed: entry.removed.slice(0, 50), changed: [] } });
        }
        return out;
      },

      // ─── Systems ───
      'system.status': async ({ system, status }) => {
        switch (status) {
          case 'connected': {
            const info = await this.#deps.systemInfo?.(system);
            return [{ name: 'system.connected', payload: { system, version: info?.version ?? '', protocol: info?.protocol ?? 0 } }];
          }
          case 'disconnected': return [{ name: 'system.disconnected', payload: { system, reason: 'its connection closed' } }];
          case 'needs-config': return [{ name: 'system.needs_config', payload: { system, problem: 'it has no working config' } }];
          case 'removed': return [{ name: 'system.removed', payload: { system, by: HUB_EVENTS_SYSTEM } }];
          case 'pairing': return [];
        }
      },
      'system.configured': ({ system, version }) => [{ name: 'system.configured', payload: { system, version } }],
      'system.paused': ({ system, refusals }) => [{ name: 'system.paused', payload: { system, refusals } }],
      'system.notice': ({ system, title, body }) => [{ name: 'system.notice', payload: { system, title: cut(title, 300), body: cut(body, 2_000) } }],
      'pairing': ({ pairing }) => (pairing.status === 'pending'
        ? [{ name: 'pairing.requested', dedupe: `pairing:${pairing.id}:pending`, payload: { pairing: pairing.id, kind: 'system', name: pairing.name, from: pairing.address } }]
        : [{ name: 'pairing.decided', dedupe: `pairing:${pairing.id}:${pairing.status}`, payload: { pairing: pairing.id, status: pairing.status } }]),

      // ─── Connections ───
      'connection.problem': ({ connection, system, person, account, problem }) => [{
        name: 'connection.needs_reconnect', actor: person, payload: { connection, system, person, account, problem: cut(problem, 300) },
      }],

      // ─── Context ───
      'context.decision': ({ by, on, decision, items }) => [{ name: 'context.decided', actor: by, payload: { by, on, decision, items: items.slice(0, 50).map((item) => `${item.id}: ${item.status}`) } }],
      'source.audit': async ({ source, by, action, note }) => {
        const row = await store.table('contextSources').get(source);
        const group = row?.group ?? '';
        const kind = row?.kind ?? '';
        if (action === 'sync-finished') return [{ name: 'source.synced', actor: by, payload: { source, group, kind, added: 0, changed: 0, removed: 0, ms: 0 } }];
        if (['created', 'changed', 'logic-changed', 'removed', 'paused', 'resumed', 'rolled-back'].includes(action)) {
          if (action === 'paused' && /fail|error/i.test(note)) return [{ name: 'source.failed', actor: by, payload: { source, group, kind, problem: cut(note, 300) } }];
          return [{ name: 'source.changed', actor: by, payload: { source, group, action, by } }];
        }
        return [];
      },

      // ─── Models, spend and the index ───
      'model.call': ({ call, provider, model, status, refused, run, purpose }) => (status === 'failed' || status === 'refused'
        ? [{ name: 'model.call_failed', run, payload: { call, provider, model, status, refused: refused === undefined ? undefined : cut(refused, 300), run, purpose } }]
        : []),
      'budget.reached': ({ budget, run, purpose, reason }) => [{ name: 'budget.reached', run, payload: { budget: budget.id, ...budgetScope(budget), rule: cut(reason, 300), run, purpose } }],
      'budget.warning': ({ budget, person, used }) => [{
        name: 'budget.warning', payload: { budget: budget.id, ...budgetScope(budget, person), used, limit: budget.maxCost, period: periodOf(budget) },
      }],
      'model.role.changed': ({ role }) => [{ name: 'model.role_changed', payload: { role, by: HUB_EVENTS_SYSTEM } }],
      'zdr.problems': ({ problems }) => (problems.length === 0 ? [] : [{ name: 'zdr.problems', payload: { problems: problems.slice(0, 50).map((problem) => ({ model: problem.model, why: cut(problem.reason, 300) })) } }]),
      'provider.down': (data) => [{ name: 'provider.down', payload: { ...data, error: cut(data.error, 300) } }],
      'provider.recovered': (data) => [{ name: 'provider.recovered', payload: { ...data, downFor: Math.max(0, Math.round(data.downFor)) } }],
      'index.embedders.gone': ({ embedders }) => (embedders.length === 0 ? [] : [{ name: 'index.embedders_gone', payload: { embedders: [...embedders] } }]),
      'index.rebuilt': (data) => [{ name: 'index.rebuilt', payload: { ...data, ms: Math.max(0, Math.round(data.ms)) } }],

      // ─── People, sign-in and permissions ───
      'auth.signed-in': ({ user, method, device, from }) => [{ name: 'person.signed_in', actor: user, payload: { person: user, method, device: cut(device, 200), from } }],
      'auth.sign-in-refused': ({ method, reason, from }) => [{ name: 'sign_in.refused', payload: { method, reason: cut(reason, 300), from } }],
      'access.ended': ({ user, session, why }) => [{ name: 'access.ended', payload: { person: user, session, why: why ?? (session === undefined ? 'turned off' : 'signed out') } }],
      'auth.password-changed': ({ user, signedOut, from }) => [{ name: 'person.password_changed', actor: user, payload: { person: user, signedOut, from } }],
      'permission.changed': ({ by, change }) => {
        switch (change.kind) {
          case 'sharing': {
            const target = JSON.stringify(change.target);
            const out: Out[] = [{ name: 'permission.changed', actor: by, payload: { kind: 'sharing', target: cut(target, 300), owner: change.owner, by, detail: change.visibility } }];
            if (change.target.kind === 'fn') out.push({ name: 'fn.shared', actor: by, payload: { fn: change.target.fn, owner: change.owner, visibility: change.visibility, with: [...change.with], by } });
            return out;
          }
          case 'role': return [{ name: 'person.changed', actor: by, payload: { person: change.user, role: change.role, disabled: change.disabled, by } }];
          case 'membership': return [{ name: 'group.membership_changed', actor: by, payload: { group: change.group, person: change.user, member: change.member, by } }];
          case 'context-group': return [{ name: 'permission.changed', actor: by, payload: { kind: change.kind, target: change.group, by, detail: change.action } }];
          case 'context-budget': return [{ name: 'permission.changed', actor: by, payload: { kind: change.kind, target: change.group, by, detail: change.action } }];
          // a chat shared with a person is `hub/chat.shared`
          case 'chat': return [];
        }
      },

      // ─── Vault, hub MCPs and workers ───
      'vault.used': ({ use }) => {
        const common = { entry: use.entry, run: use.run, system: use.system };
        switch (use.action) {
          case 'use': return [{ name: 'vault.used', actor: use.actor, payload: { ...common, use: 'read', by: use.actor } }];
          case 'reveal': return [{ name: 'vault.used', actor: use.actor, payload: { ...common, use: 'revealed', by: use.actor } }];
          case 'refused':
          case 'host-refused':
            return [{ name: 'vault.refused', actor: use.actor, payload: { ...common, why: cut(use.reason ?? 'refused', 300) } }];
          case 'set': case 'rotate': case 'clear': case 'share': case 'remove':
            return [{ name: 'vault.changed', actor: use.actor, payload: { entry: use.entry, action: use.action, by: use.actor, scope: use.scope ?? 'hub' } }];
          case 'declare': case 'host-allowed':
            return [];
        }
      },
      'mcp.call': ({ mcp, fn, actor, run, refused, label }) => (refused === undefined
        ? [{ name: 'mcp.called', run, actor, payload: { mcp, fn, actor, run, label } }]
        : [{ name: 'mcp.refused', actor, payload: { mcp, fn, actor, why: cut(refused, 300), label } }]),
      'mcp.changed': ({ mcp, removed }) => [{ name: 'mcp.changed', payload: { mcp, action: removed ? 'removed' : 'changed', by: HUB_EVENTS_SYSTEM } }],
      'worker.joined': ({ worker, id, placement, version }) => [{ name: 'worker.joined', payload: { worker, id, placement, version } }],
      'worker.left': ({ worker, id, placement }) => [{ name: 'worker.left', payload: { worker, id, placement } }],
      'worker.refused': ({ id, placement, why }) => [{ name: 'worker.refused', payload: { id, placement, why: cut(why, 300) } }],
      'worker.task.poisoned': ({ task, item, pool, error, run }) => [{ name: 'worker.task_poisoned', payload: { task, item, pool, error: cut(error, 300), run } }],

      // ─── Updates, backups, jobs, the license and the hub ───
      'update.available': (data) => [{ name: 'update.available', dedupe: `update:${data.version}`, payload: { ...data, notes: cut(data.notes, 500) } }],
      'update.started': (data) => [{ name: 'update.started', payload: data }],
      'update.applied': (data) => [{ name: 'update.applied', payload: data }],
      'update.failed': (data) => [{ name: 'update.failed', payload: { ...data, error: cut(data.error, 300) } }],
      'backup.done': (data) => [{ name: 'backup.done', payload: data }],
      'backup.failed': (data) => [{ name: 'backup.failed', payload: { ...data, error: cut(data.error, 300) } }],
      'job.failed': (data) => [{ name: 'job.failed', payload: { ...data, error: cut(data.error, 300) } }],
      'license.expiring': ({ edition, endsAt, what }) => [{ name: 'license.expiring', payload: { edition, endsAt, what } }],
      'identity': ({ identity }) => [{ name: 'identity.changed', payload: { name: identity.name } }],
      'capabilities.changed': () => {
        const now = new Set(this.#deps.capabilities?.() ?? []);
        const before = this.#capabilities ?? new Set<string>();
        this.#capabilities = now;
        const added = [...now].filter((one) => !before.has(one)).sort();
        const removed = [...before].filter((one) => !now.has(one)).sort();
        return added.length + removed.length === 0 ? [] : [{ name: 'capabilities.changed', payload: { added, removed } }];
      },
    };
  }
}

/** The days before an end the admins are told (`hub/license.expiring`). */
export const LICENSE_WARN_DAYS = [30, 7, 1] as const;

/** A license as `licenseEnding` reads it (Settings › License's entered license). */
export interface LicenseEnds {
  readonly edition?: string | undefined;
  readonly expires: string;
  readonly forever: boolean;
  readonly updatesUntil?: string | undefined;
}

/**
 * The ends a license nears now: its updates and the license itself, each within 30 days, with the warning step it is in
 * (30, 7 or 1 days). The caller tells each step once (`hub/license.expiring`).
 */
export function licenseEnding(license: LicenseEnds, now: number): Array<{ what: 'updates' | 'license'; endsAt: number; days: number; edition: string }> {
  const out: Array<{ what: 'updates' | 'license'; endsAt: number; days: number; edition: string }> = [];
  const ends: Array<['updates' | 'license', string | undefined]> = [['updates', license.updatesUntil], ['license', license.forever ? undefined : license.expires]];
  for (const [what, when] of ends) {
    const endsAt = when === undefined ? Number.NaN : Date.parse(when);
    if (!Number.isFinite(endsAt) || endsAt <= now) continue;
    const left = (endsAt - now) / 86_400_000;
    const step = [...LICENSE_WARN_DAYS].reverse().find((days) => left <= days);
    if (step !== undefined) out.push({ what, endsAt, days: step, edition: license.edition ?? '' });
  }
  return out;
}
