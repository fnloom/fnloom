/**
 * Notifications: the inbox and web push. Every notification is stored and published (the browser's bell updates
 * live); it is also pushed to the user's subscribed browsers unless they are looking at the place it links to. Beside
 * the replies and finished turns chat itself reports, it turns hub events into notifications: approvals and input a
 * person must give, pairings waiting for an admin, systems that went away or need config, and budgets that say `ask`
 * when they are used up (admins are asked to raise them).
 *
 * An action item resolves itself once what it asked for has happened (the approval was decided, the question
 * answered, the pairing approved, the system connected, or the run ended first): it is marked read and keeps a
 * past-tense note of what became of it, so the bell counts only what still needs someone.
 */
import {
  argSummary, isSettled, mintId, QualifiedName, type ActorId, type Approval, type Approver, type BudgetRule, type HandlerCall, type Notification, type NotificationId, type NotificationLink, type NotificationReason,
  type Page, type PairingRequest, type RunId, type SettledRunStatus, type SystemName, type SystemStatus, type Compact, type NotificationListQuery, type ZdrUse,
} from '@fnloom/core';
import type { ChatDeps } from './deps.ts';
import { messageOf } from './errors.ts';
import type { ApproverDirectory, Delivered, DeliverOptions, NotificationInput, NotificationService, PresenceTracker } from './index.ts';
import { activeAdmins } from '../api/events.ts';
import { allRows } from '../store/rows.ts';
import { EMBEDDER_GONE_KEY, EMBEDDER_GONE_LINK, embedderGoneNotice } from '../index/embedder-gone.ts';

/** How many already-notified event ids are remembered, so a repeated event doesn't notify twice. */
const REMEMBERED = 2_000;

/** Notifications per page when a request gives no limit. */
const PAGE = 30;

/** How many of the newest notifications of a reason are checked when something resolves them. */
const RESOLVE_WINDOW = 200;

/** The words for what became of an approval, a question, a pairing or a run once nobody needs to act on it. */
const APPROVAL_END = { approved: 'Approved', denied: 'Denied', expired: 'Timed out' } as const satisfies Record<Exclude<Approval['status'], 'pending'>, string>;
/** An approval that expired because its run ended some other way (cancelled, failed, its chat no longer shared). */
const APPROVAL_NOT_NEEDED = 'No longer needed';
const HANDLER_END = { answered: 'Answered', failed: 'No longer needed' } as const satisfies Record<Exclude<HandlerCall['status'], 'pending'>, string>;
const PAIRING_END = { approved: 'Paired', rejected: 'Rejected', expired: 'Expired' } as const satisfies Record<Exclude<PairingRequest['status'], 'pending'>, string>;
const RUN_END = { done: 'Run finished', 'invalid-input': 'Sent back to the model', failed: 'Run failed', cancelled: 'Run cancelled', undone: 'Run undone' } as const satisfies Record<SettledRunStatus, string>;

/** The action items about a run, which end when it does. */
const RUN_ITEMS = ['approval-needed', 'input-needed', 'spend-limit'] as const satisfies readonly NotificationReason[];

/** An insertion-ordered set that forgets its oldest entries past a size. */
class RecentSet {
  readonly #items = new Set<string>();
  readonly #size: number;

  constructor(size: number) {
    this.#size = size;
  }

  /** Add an item; false when it was already there. */
  add(item: string): boolean {
    if (this.#items.has(item)) { return false; }
    this.#items.add(item);
    for (const old of this.#items) {
      if (this.#items.size <= this.#size) { break; }
      this.#items.delete(old);
    }
    return true;
  }
}

/** Who answers an approval, as people. */
export class StoreApprovers implements ApproverDirectory {
  readonly #deps: Pick<ChatDeps, 'store' | 'hubActor'>;

  constructor(deps: Pick<ChatDeps, 'store' | 'hubActor'>) {
    this.#deps = deps;
  }

  async approvers(approver: Approver, turnUser: ActorId): Promise<ActorId[]> {
    switch (approver.by) {
      case 'turn-user': return [turnUser];
      case 'actor': return [approver.actor];
      case 'group': return (await allRows(this.#deps.store.table('memberships'), { where: { group: approver.group } })).map((m) => m.user);
      // found in the database (kind, role and switch), not read with every person
      case 'admins': return activeAdmins(this.#deps.store);
      // a judge or the hub decides by itself (the policy engine's deciders), so no person answers
      case 'judge': case 'hub': return [];
    }
  }
}

/** The inbox on the store, pushed through the push service. */
export class StoreNotifications implements NotificationService {
  readonly #deps: Pick<ChatDeps, 'store' | 'clock' | 'random' | 'bus' | 'push' | 'log' | 'settings'>;
  readonly #presence: PresenceTracker;
  readonly #seen = new RecentSet(REMEMBERED);
  /** Systems in "needs config" whose notice waits out the grace (`FNLOOM_CONFIG_NOTICE_GRACE`). */
  readonly #waiting = new Map<SystemName, ReturnType<typeof setTimeout>>();
  /**
   * Phase 1 item 7b: the calls waiting on a person (`approval:<id>`, `handler:<id>`), each with who it waits on, its run
   * and fn, and its reminder's timer (`FNLOOM_APPROVAL_NUDGE`).
   */
  readonly #nudges = new Map<string, { readonly users: readonly ActorId[]; readonly run: RunId; readonly fn: QualifiedName; readonly reason: 'approval-needed' | 'input-needed'; readonly since: number; timer: ReturnType<typeof setTimeout> | undefined }>();

  constructor(deps: Pick<ChatDeps, 'store' | 'clock' | 'random' | 'bus' | 'push' | 'log' | 'settings'>, presence: PresenceTracker) {
    this.#deps = deps;
    this.#presence = presence;
  }

  async notify(input: NotificationInput): Promise<Notification> {
    return (await this.deliver(input)).notification;
  }

  async deliver(input: NotificationInput, options: DeliverOptions = {}): Promise<Delivered> {
    // device only: nothing goes in the Inbox; the notification lives on the device (and in its sender's own record)
    if (options.inbox === false) {
      const notification: Notification = { id: mintId('notification', this.#deps.random), ...input, read: true, pushed: false, createdAt: this.#deps.clock() };
      return this.#push(notification, options, false);
    }
    const table = this.#deps.store.table('notifications');
    // a key replaces the person's unread notification of that key in place: one item for a repeating notice, not forty
    const replaced = input.key === undefined ? undefined : (await table.find({ where: { user: input.user, key: input.key, read: false }, order: [['createdAt', 'desc']], limit: 1 })).items[0];
    const fresh = { ...input, read: false, pushed: false, createdAt: this.#deps.clock() };
    const stored = replaced === undefined
      ? await table.insert({ id: mintId('notification', this.#deps.random), ...fresh })
      // the fields the earlier one had and this one hasn't go with it
      : await table.put({ id: replaced.id, ...fresh });
    this.#deps.bus.publish('notification', { notification: stored });
    return this.#push(stored, options, true);
  }

  /** Push a notification to the person's devices, unless told not to or they are looking at its chat. */
  async #push(notification: Notification, options: DeliverOptions, stored: boolean): Promise<Delivered> {
    if (options.device === false) { return { notification, device: 'skipped' }; }
    const looking = options.evenIfLooking !== true && this.#presence.looking(notification.user, 'session' in notification.link ? notification.link.session : undefined);
    if (looking) { return { notification, device: 'looking' }; }
    try {
      const extras = options.extras === undefined ? undefined : await options.extras(notification);
      const { sent, gone } = await this.#deps.push.send(notification.user, notification, extras);
      this.#deps.log.debug('chat.notification.pushed', { notification: notification.id, user: notification.user, sent, gone });
      if (sent === 0) { return { notification, device: 'no-device' }; }
      return { notification: stored ? await this.#deps.store.table('notifications').update(notification.id, { pushed: true }) : { ...notification, pushed: true }, device: 'sent' };
    } catch (error) {
      this.#deps.log.warn('chat.notification.push.failed', { notification: notification.id, user: notification.user, error: messageOf(error) });
      return { notification, device: 'no-device' };
    }
  }

  async list(user: ActorId, query: Compact<NotificationListQuery>): Promise<Page<Notification>> {
    return this.#deps.store.table('notifications').find({
      where: { user, ...(query.unread === true ? { read: false } : {}) }, order: [['createdAt', 'desc']], limit: query.limit ?? PAGE, cursor: query.cursor,
    });
  }

  async read(user: ActorId, ids: readonly NotificationId[]): Promise<number> {
    const table = this.#deps.store.table('notifications');
    const changed = await Promise.all(ids.map(async (id) => {
      const row = await table.get(id);
      if (row?.user !== user || row.read) { return false; }
      await table.update(id, { read: true });
      return true;
    }));
    return changed.filter(Boolean).length;
  }

  resolveKeyed(reason: NotificationReason, key: string, outcome: string): Promise<void> {
    return this.#resolve([reason], (_link, row) => row.key === key, outcome);
  }

  /** Turn hub events into notifications. Returns the stop. */
  start(): () => void {
    const { bus } = this.#deps;
    const stops = [
      bus.subscribe('approval', (e) => { this.#guard('approval', this.#approval(e.approval, e.approvers)); }),
      bus.subscribe('handler', (e) => { this.#guard('handler', this.#handler(e.call)); }),
      bus.subscribe('pairing', (e) => { this.#guard('pairing', this.#pairing(e.pairing)); }),
      bus.subscribe('system.status', (e) => { this.#guard('system', this.#system(e.system, e.status)); }),
      bus.subscribe('budget.reached', (e) => { this.#guard('budget', e.run === undefined ? this.#workBudget(e.budget, e.purpose, e.reason) : this.#budget(e.budget, e.run, e.reason)); }),
      bus.subscribe('system.paused', (e) => { this.#guard('system', this.#paused(e.system, e.refusals)); }),
      bus.subscribe('zdr.problems', (e) => { this.#guard('zdr', this.#zdr(e.problems)); }),
      bus.subscribe('index.embedders.gone', (e) => { this.#guard('embedders', this.#embeddersGone(e.embedders)); }),
      bus.subscribe('system.notice', (e) => { this.#guard('system', this.#admins((user) => this.notify({ user, reason: 'system-notice', title: `${e.system}: ${e.title}`, body: e.body, link: { system: e.system } }))); }),
      bus.subscribe('run.update', (e) => {
        if (e.update.type === 'status' && isSettled(e.update.status)) {
          this.#guard('run', this.#resolve(RUN_ITEMS, (link) => 'run' in link && link.run === e.run, RUN_END[e.update.status]));
        }
      }),
    ];
    return () => {
      for (const stop of stops) { stop(); }
      for (const timer of this.#waiting.values()) { clearTimeout(timer); }
      this.#waiting.clear();
      for (const nudge of this.#nudges.values()) { clearTimeout(nudge.timer); }
      this.#nudges.clear();
    };
  }

  #guard(event: string, work: Promise<void>): void {
    work.catch((error: unknown) => { this.#deps.log.error('chat.notification.event.failed', { event, error: messageOf(error) }); });
  }

  /**
   * Resolve the open action items of some reasons whose link matches: each is marked read with what became of it,
   * and published again so open inboxes update.
   */
  async #resolve(reasons: readonly NotificationReason[], matches: (link: NotificationLink, row: Notification) => boolean, outcome: string): Promise<void> {
    const table = this.#deps.store.table('notifications');
    for (const reason of reasons) {
      const { items } = await table.find({ where: { reason }, order: [['createdAt', 'desc']], limit: RESOLVE_WINDOW });
      for (const row of items) {
        if (row.resolved !== undefined || !matches(row.link, row)) { continue; }
        const resolved = await table.update(row.id, { read: true, resolved: outcome });
        this.#deps.bus.publish('notification', { notification: resolved });
      }
    }
  }

  /**
   * Zero data retention is required and models the hub is set to use can't keep it: one item per admin listing them
   * (replaced in place as the list changes), leading to the models page; resolved once none remain.
   */
  async #zdr(problems: readonly ZdrUse[]): Promise<void> {
    if (problems.length === 0) {
      await this.#resolve(['zdr-models'], () => true, 'All models keep zero data retention');
      return;
    }
    const first = problems[0];
    const list = problems.map((p) => `${p.model} (${p.where})`).join('; ');
    const title = problems.length === 1 ? `${first?.model ?? 'A model'} can't keep zero data retention` : `${problems.length} models in use can't keep zero data retention`;
    await this.#admins((user) => this.notify({
      user, reason: 'zdr-models', key: 'zdr-models', tone: 'failed', title, body: `Calls to them are refused until they are changed: ${list}`,
      link: { models: first?.fix ?? { tab: 'roles' } },
    }));
  }

  /**
   * Search names embedders of the removed `embedder` system: one item per admin (replaced in place) leading to the
   * Search meaning dialog; resolved once nothing names them (`index/embedder-gone.ts`).
   */
  async #embeddersGone(gone: readonly string[]): Promise<void> {
    if (gone.length === 0) {
      await this.resolveKeyed('system-notice', EMBEDDER_GONE_KEY, 'A new embedder is chosen');
      return;
    }
    const { title, body } = embedderGoneNotice(gone);
    await this.#admins((user) => this.notify({ user, reason: 'system-notice', key: EMBEDDER_GONE_KEY, tone: 'failed', title, body, link: { models: { ...EMBEDDER_GONE_LINK } } }));
  }

  /** Whether a run ended by running out of time (its last error is a timeout), so its expired approvals timed out. */
  async #timedOut(id: Approval['run']): Promise<boolean> {
    const run = await this.#deps.store.table('runs').get(id);
    return run?.errors.at(-1)?.error.code === 'timeout';
  }

  /** A call starts waiting on people: they are reminded once it has waited `FNLOOM_APPROVAL_NUDGE`. */
  #waitStarted(key: string, wait: { users: readonly ActorId[]; run: RunId; fn: QualifiedName; reason: 'approval-needed' | 'input-needed' }): void {
    const after = this.#deps.settings.chat.FNLOOM_APPROVAL_NUDGE;
    if (after <= 0 || this.#nudges.has(key) || wait.users.length === 0) { return; }
    const timer = setTimeout(() => {
      const nudge = this.#nudges.get(key);
      if (nudge === undefined) { return; }
      nudge.timer = undefined;
      this.#guard('nudge', this.#nudge(nudge));
    }, after);
    timer.unref();
    this.#nudges.set(key, { ...wait, since: this.#deps.clock(), timer });
  }

  /** A call stopped waiting (answered, expired, its run ended): no reminder for it. */
  #waitEnded(key: string): void {
    const nudge = this.#nudges.get(key);
    if (nudge === undefined) { return; }
    clearTimeout(nudge.timer);
    this.#nudges.delete(key);
  }

  /**
   * Remind each person a call waits on that calls are waiting on them: how many (theirs, subagents' included), what
   * this one is and how long it has waited, linked to its card. One reminder per person, replaced in place.
   */
  async #nudge(nudge: { users: readonly ActorId[]; run: RunId; fn: QualifiedName; reason: 'approval-needed' | 'input-needed'; since: number }): Promise<void> {
    const waited = Math.max(0, this.#deps.clock() - nudge.since);
    const minutes = Math.max(1, Math.round(waited / 60_000));
    const run = await this.#deps.store.table('runs').get(nudge.run);
    const session = run?.session === undefined ? undefined : await this.#deps.store.table('sessions').get(run.session);
    const where = session === undefined ? '' : session.subagent === undefined ? ` in “${session.title}”` : ` for the subagent “${session.title}”`;
    // a subagent's call offers its chat, where all of that subagent's waiting calls are approved at once
    const chat = session?.subagent?.chat;
    for (const user of nudge.users) {
      const count = [...this.#nudges.values()].filter((other) => other.users.includes(user)).length;
      await this.notify({
        user, reason: nudge.reason, key: 'waiting-nudge', tone: 'info',
        title: count === 1 ? '1 call is waiting on you' : `${String(count)} calls are waiting on you`,
        body: `${nudge.fn}${where} has waited ${String(minutes)}m for you.`,
        link: { run: nudge.run },
        ...(chat === undefined ? {} : { also: { label: 'Approve all of them', link: { session: chat } } }),
      });
    }
  }

  async #approval(approval: Approval, approvers: readonly ActorId[]): Promise<void> {
    if (approval.status !== 'pending') { this.#waitEnded(`approval:${approval.id}`); }
    else if (approval.approver.by !== 'judge' && approval.approver.by !== 'hub') { this.#waitStarted(`approval:${approval.id}`, { users: approvers, run: approval.run, fn: approval.fn, reason: 'approval-needed' }); }
    if (approval.status !== 'pending') {
      const outcome = approval.status === 'expired' && !(await this.#timedOut(approval.run)) ? APPROVAL_NOT_NEEDED : APPROVAL_END[approval.status];
      await this.#resolve(['approval-needed'], (link) => 'run' in link && link.run === approval.run, outcome);
      return;
    }
    if (!this.#seen.add(`approval:${approval.id}`)) { return; }
    // build 9: a proposal with a form is a question (Claude asking, an MCP server eliciting): it reads as one
    const words = approval.ask === undefined
      ? { title: `Approve ${approval.fn}?`, body: `A run is waiting for your approval to call ${approval.fn}.` }
      : { title: approval.preview?.title ?? `Answer ${approval.fn}`, body: 'A question is waiting for your answer.' };
    for (const user of approvers) {
      await this.notify({ user, reason: 'approval-needed', ...words, link: { run: approval.run } });
    }
  }

  async #handler(call: HandlerCall): Promise<void> {
    if (call.status !== 'pending') { this.#waitEnded(`handler:${call.id}`); }
    else if ('user' in call.answerer) {
      const run = await this.#deps.store.table('runs').get(call.run);
      this.#waitStarted(`handler:${call.id}`, { users: [call.answerer.user], run: call.run, fn: run?.fn ?? QualifiedName.parse('hub/question'), reason: 'input-needed' });
    }
    if (call.status !== 'pending') {
      await this.#resolve(['input-needed'], (link) => 'run' in link && link.run === call.run, HANDLER_END[call.status]);
      return;
    }
    if (!('user' in call.answerer) || !this.#seen.add(`handler:${call.id}`)) { return; }
    await this.notify({ user: call.answerer.user, reason: 'input-needed', title: call.decl.description, body: await this.#whereAsked(call), link: { run: call.run } });
  }

  /**
   * Where a question comes from, so questions can be told apart: what it is about (its most telling arg, such as the
   * command) and the chat it was asked in. "`sleep 20; echo never` in “Deploy notes”".
   */
  async #whereAsked(call: HandlerCall): Promise<string> {
    const about = argSummary(call.args, 80);
    const run = await this.#deps.store.table('runs').get(call.run);
    const session = run?.session === undefined ? undefined : await this.#deps.store.table('sessions').get(run.session);
    const what = about === '' ? 'A run is waiting for your answer' : `\`${about}\``;
    return session === undefined ? what : `${what} in “${session.title}”`;
  }

  async #pairing(pairing: PairingRequest): Promise<void> {
    if (pairing.status !== 'pending') {
      await this.#resolve(['pairing-requested'], (link) => 'pairing' in link && link.pairing === pairing.id, PAIRING_END[pairing.status]);
      return;
    }
    if (!this.#seen.add(`pairing:${pairing.id}`)) { return; }
    await this.#admins((user) => this.notify({
      user, reason: 'pairing-requested', title: `${pairing.name} wants to pair`, body: `From ${pairing.address}. Check the code before approving.`, link: { pairing: pairing.id },
    }));
  }

  async #system(system: SystemName, status: SystemStatus): Promise<void> {
    const about = (link: NotificationLink): boolean => 'system' in link && link.system === system;
    // any news of the system ends a wait for its config notice: it connected, went away, or needs config again
    const waiting = this.#waiting.get(system);
    if (waiting !== undefined) { clearTimeout(waiting); this.#waiting.delete(system); }
    // the grace starts with the news, not once the store has answered what follows (a database over the network takes
    // a while): a fresh hub's systems often connect before their config arrives, so admins hear only if it stays that way
    const grace = this.#deps.settings.chat.FNLOOM_CONFIG_NOTICE_GRACE;
    if (status === 'needs-config' && grace > 0) {
      this.#waiting.set(system, setTimeout(() => {
        this.#waiting.delete(system);
        this.#guard('system', this.#configNeeded(system));
      }, grace));
    }
    if (status === 'connected' || status === 'removed') {
      await this.#resolve(['config-needed', 'system-disconnected'], about, status === 'connected' ? 'Connected' : 'Removed');
      return;
    }
    // a system that went away no longer needs config until it is back; one that needs config is no longer just gone
    if (status === 'disconnected') { await this.#resolve(['config-needed'], about, 'Disconnected'); }
    if (status === 'needs-config') { await this.#resolve(['system-disconnected'], about, 'Reconnected'); }
    if (status === 'disconnected') {
      await this.#admins((user) => this.notify({ user, reason: 'system-disconnected', title: `${system} disconnected`, body: 'Its fns are unavailable until it connects again.', link: { system } }));
    }
    if (status === 'needs-config' && grace === 0) { await this.#configNeeded(system); }
  }

  async #configNeeded(system: SystemName): Promise<void> {
    await this.#admins((user) => this.notify({
      user, reason: 'config-needed', title: `${system} needs config`, body: 'It connected without a valid config, so it can\'t be used yet.', link: { system },
    }));
  }

  /** Tell the admins a system was paused for going past what it declared. */
  async #paused(system: SystemName, refusals: number): Promise<void> {
    await this.#admins((user) => this.notify({
      user, reason: 'system-paused', title: `${system} was paused`, body: `It was refused ${String(refusals)} times for going past what it declared. Its functions are off until you switch them on.`, link: { system },
    }));
  }

  /**
   * Ask the admins to raise a used-up budget that says `ask` which the hub's own work reached (a search, suggestions,
   * dictation, indexing): once per budget per window (once for an all-time budget), since the work falls back meanwhile
   * and asks again with every call.
   */
  async #workBudget(budget: BudgetRule, purpose: string | undefined, reason: string): Promise<void> {
    const period = budget.period === 'all-time' || budget.period === 'per-turn' ? 'all' : String(Math.floor(this.#deps.clock() / budget.period.window));
    if (!this.#seen.add(`budget:${budget.id}:work:${period}`)) { return; }
    const what = purpose === undefined ? 'The hub’s own work' : `The hub’s own work (${purpose})`;
    await this.#admins((user) => this.notify({
      user, reason: 'spend-limit', title: 'A budget needs raising', body: `${what} is falling back because ${reason}. Raise the budget to let it go on.`, link: { budget: budget.id },
    }));
  }

  /** Ask the admins once per budget and run to raise a used-up budget that says `ask`; the run waits meanwhile. */
  async #budget(budget: BudgetRule, run: RunId, reason: string): Promise<void> {
    if (!this.#seen.add(`budget:${budget.id}:${run}`)) { return; }
    await this.#admins((user) => this.notify({
      user, reason: 'spend-limit', title: 'A budget needs raising', body: `A run is waiting because ${reason}. Raise the budget to let it go on.`, link: { run },
    }));
  }

  async #admins(send: (user: ActorId) => Promise<Notification>): Promise<void> {
    for (const admin of await activeAdmins(this.#deps.store)) { await send(admin); }
  }
}
