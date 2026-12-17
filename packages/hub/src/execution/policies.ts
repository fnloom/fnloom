/**
 * Permissions: may an actor run a fn now? Policies match actors (one actor, a group's members, a kind of actor,
 * everyone) and fns (a name or glob, a system, a kind, tags). Of the policies that match, the one with the highest
 * priority wins; among equals the more specific one (actor over group over kind over everyone, then an exact name
 * over a glob over a system), then deny beats ask beats allow. With no match, fns tagged `read` and agents are
 * allowed, and anything else asks the turn's user. Before asking, an answer given "for this session" about the same
 * fn and actor in the same session stands in. A person running a fn themselves (`!`) is not asked when they are the
 * one who would be.
 *
 * Asking creates an `Approval` and publishes it with its approvers. Answering records the decision; "always" turns it
 * into a policy for that actor and fn. An approval that names no person is decided without one: a judge fn's verdict
 * or the hub's own rule (`ApprovalDeciders`) settles it, and a decider that fails denies it.
 */
import {
  mintId, OWN_TAG, READ_TAG, TELLS_PERSON_TAG, SUBAGENT_FN, SUBAGENT_KEY, type ActorId, type ApprovalEdit, type ApprovalPreview, type ActorKind, type ActorMatch, type Approval, type ApprovalId, type Approver, type FnMatch, type FnRecord, type Policy, type PolicyDecision, type QualifiedName,
  type Json, type Remember, type Run, type RunId, type SessionId, type Verdict, problemLine,
} from '@fnloom/core';
import { reject } from '@ayepi/core';
import { invalidArgs } from './runs.ts';
import { HUB_SYSTEM } from '../catalog/availability.ts';
import { messageOf } from './errors.ts';
import { AGENT_KIND, type PolicyEngine, type RunDecision } from './index.ts';
import type { ExecutionDeps } from './ports.ts';
import { allRows, PAGE, rows } from '../store/rows.ts';
import { withEditOffer } from './edits.ts';

/** The most chats (a chat and its subagents' chats) a "for this session" answer is looked for in. */
const MAX_SUBAGENT_CHATS = 64;

/**
 * With no matching policy: a hub fn that only tells the chat's person something (`TELLS_PERSON_TAG`), `read` fns (tagged, or whose effects say they only read, as a saved read query's do) and
 * agents are allowed (an agent acts only through its tools, and each tool call is decided on its own), and so is a system's call of a hub fn that changes only what that system owns (`own`);
 * anything else asks the turn's user.
 */
export function fallback(fn: FnRecord, caller?: ActorKind): Policy['decision'] {
  if (onlyReads(fn)) return { effect: 'allow' };
  // a hub fn that only tells the chat's own person something (`hub/notify_me`): no card unless a policy asks
  if (fn.decl.tags.includes(TELLS_PERSON_TAG) && fn.system === HUB_SYSTEM) return { effect: 'allow' };
  if (fn.decl.tags.includes(OWN_TAG) && fn.system === HUB_SYSTEM && caller === 'system') return { effect: 'allow' };
  return { effect: 'ask', approver: { by: 'turn-user' } };
}

/** Whether a fn only reads (its `read` tag or mode), or is an agent (whose own calls are decided one by one). */
export function onlyReads(fn: FnRecord): boolean {
  return fn.decl.tags.includes(READ_TAG) || fn.decl.effects?.mode === 'read' || fn.decl.kind === AGENT_KIND;
}

/**
 * Whether a person has said "always allow" for a fn themselves: their own allow rule for exactly that fn, as a card's
 * "Always" answer makes (`#remember`), not expired. A fn that always asks goes ahead without its card only then (and
 * only while the policy that decides allows it, so an admin's deny or ask still wins).
 */
export function ownAllow(policies: readonly Policy[], fn: QualifiedName, actor: ActorId, now: number): boolean {
  return policies.some((policy) => policy.decision.effect === 'allow' && 'actor' in policy.subject && policy.subject.actor === actor
    && policy.target.fn === fn && policy.target.via === undefined && policy.target.when === undefined && (policy.expiresAt === undefined || policy.expiresAt > now));
}

/** What an actor is, for matching subjects. */
export interface ActorFacts {
  readonly id: ActorId;
  readonly kind: ActorKind | undefined;
  readonly groups: ReadonlySet<ActorId>;
}

/** How specific a subject match is (higher is more specific), or undefined when it doesn't match. */
export function subjectRank(match: ActorMatch, actor: ActorFacts): number | undefined {
  if ('actor' in match) return match.actor === actor.id ? 4 : undefined;
  if ('group' in match) return actor.groups.has(match.group) ? 3 : undefined;
  if ('kind' in match) return match.kind === actor.kind ? 2 : undefined;
  return 1;
}

/** A glob over qualified names: `*` matches any run of characters except `/`, `**` any run at all. */
export function globMatches(glob: string, name: string): boolean {
  const pattern = glob
    .split('**')
    .map((part) => part.split('*').map((piece) => piece.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*'))
    .join('.*');
  return new RegExp(`^${pattern}$`).test(name);
}

/**
 * How specific a fn match is (higher is more specific), or undefined when it doesn't match. A `when` predicate over
 * the args can't be evaluated yet, so a policy with one matches only when it would deny or ask (never to allow).
 */
export function targetRank(match: FnMatch, fn: FnRecord, effect: PolicyDecision['effect'], via: readonly QualifiedName[] = []): number | undefined {
  if (match.when !== undefined && effect === 'allow') return undefined;
  let rank = 0;
  // made by a run of `via` (or one under it): narrower than the fn alone
  if (match.via !== undefined) {
    if (!via.includes(match.via)) return undefined;
    rank += 4;
  }
  if (match.fn !== undefined) {
    if (match.fn === fn.name) rank += 8;
    else if (globMatches(match.fn, fn.name)) rank += 4;
    else return undefined;
  }
  if (match.system !== undefined) {
    if (match.system !== fn.system) return undefined;
    rank += 2;
  }
  if (match.kind !== undefined) {
    if (match.kind !== fn.decl.kind) return undefined;
    rank += 1;
  }
  if (match.tags !== undefined) {
    if (!match.tags.every((tag) => fn.decl.tags.includes(tag))) return undefined;
    rank += 1;
  }
  return rank;
}

const SEVERITY = { deny: 3, ask: 2, allow: 1 } as const;

/**
 * The policy that decides, of those that match: priority, then specificity, then severity. `via` are the fns of the
 * runs the call was made under, nearest first (a policy's `target.via` matches any of them). A person's own allow
 * (`yields`) decides only when no other policy matches, so an admin's deny or ask always wins over it.
 */
export function choosePolicy(policies: readonly Policy[], fn: FnRecord, actor: ActorFacts, now: number, via: readonly QualifiedName[] = []): Policy | undefined {
  const best: { firm?: { policy: Policy; key: readonly number[] }; yielding?: { policy: Policy; key: readonly number[] } } = {};
  for (const policy of policies) {
    if (policy.expiresAt !== undefined && policy.expiresAt <= now) continue;
    const subject = subjectRank(policy.subject, actor);
    const target = targetRank(policy.target, fn, policy.decision.effect, via);
    if (subject === undefined || target === undefined) continue;
    const key = [policy.priority, subject, target, SEVERITY[policy.decision.effect]];
    const slot = policy.yields === true ? 'yielding' : 'firm';
    const current = best[slot];
    if (current === undefined || compareKeys(key, current.key) > 0) best[slot] = { policy, key };
  }
  return (best.firm ?? best.yielding)?.policy;
}

function compareKeys(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < a.length; i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** Who answers a fn that always asks when no policy names anyone: the turn's person. */
const TURN_USER: Approver = { by: 'turn-user' };

/** What the policies are asked about one run. */
export type DecideInput = Parameters<PolicyEngine['decide']>[0];

/** A run a system proposed, to wait for its approver with the preview it worked out. */
export type ProposeApproval = Parameters<PolicyEngine['propose']>[0];

/** Who decides an approval that names no person. Built after the run service, since a judge is run like any fn. */
export interface ApprovalDeciders {
  /** Who the decisions are recorded as. */
  actor(): Promise<ActorId>;
  /** Run a judge fn on the call waiting for approval, and read its verdict. */
  judge(judge: QualifiedName, approval: Approval, run: Run): Promise<Verdict>;
  /** The hub's own rule about the call waiting for approval. */
  hub(approval: Approval, run: Run): Promise<Verdict>;
}

/**
 * An approval answered with the call's args edited (`answer` with `args`): the edited call checked again as a new call
 * (`HubRunService.recheckEdit`). It throws a refusal the approver reads (the args don't fit, a locked arg changed, the
 * fn's check, its sensitive files or a policy refuse the changed call); otherwise it gives the args to store (sealed),
 * the approver and card the changed call would have, and `asked` when it needs a fresh look (`askAgain`). `same`: the
 * edit changed nothing.
 */
export interface ApprovalEditor {
  recheckEdit(input: { readonly approval: Approval; readonly run: Run }, args: Json): Promise<EditRecheck>;
}

/** What checking an edited call again found (`ApprovalEditor`). */
export type EditRecheck =
  | { readonly same: true }
  | { readonly same?: false; readonly args: Json; readonly approver: Approver; readonly preview: ApprovalPreview | undefined; readonly asked?: string };

/** The policy engine on the hub store. */
export class HubPolicyEngine implements PolicyEngine {
  readonly #deps: Pick<ExecutionDeps, 'store' | 'bus' | 'clock' | 'random' | 'catalog' | 'approvers' | 'log'>;
  #deciders: ApprovalDeciders | undefined;
  #editor: ApprovalEditor | undefined;

  constructor(deps: Pick<ExecutionDeps, 'store' | 'bus' | 'clock' | 'random' | 'catalog' | 'approvers' | 'log'>) {
    this.#deps = deps;
  }

  /** Check edited calls again with this (the run service). Until then an answer with edited args is refused. */
  editWith(editor: ApprovalEditor): void {
    this.#editor = editor;
  }

  /** Decide approvals that name a judge or the hub with these. Until then such an approval waits. */
  decideWith(deciders: ApprovalDeciders): void {
    this.#deciders = deciders;
  }

  async decide(input: DecideInput): Promise<RunDecision> {
    const { store, clock, catalog } = this.#deps;
    const fn = await catalog.fn(input.fn);
    if (fn === undefined) return { effect: 'deny', reason: `no fn ${input.fn}` };
    const actor = await this.#facts(input.actor);
    const policies = await allRows(store.table('policies'));
    const chosen = choosePolicy(policies, fn, actor, clock(), input.via ?? []);
    const policy = chosen?.decision ?? fallback(fn, chosen === undefined ? (await this.#facts(input.caller)).kind : undefined);
    if (policy.effect === 'deny') return policy;
    // "Run again" of a call the person approved, unchanged: pressing it stands in for the person's own approval only,
    // never for an admin's policy that asks, a fn that always asks, or a connection kept on 'ask first'
    if (input.rerunApproved === true && fn.decl.approval === undefined && chosen?.decision.effect !== 'ask' && input.ask === undefined) return { effect: 'allow' };
    if (input.sensitive === true) return this.#approval(input, TURN_USER, undefined);
    // an A/B compare's variant that would change something asks its person, in each variant on its own
    if (input.variant !== undefined && !onlyReads(fn)) return this.#approval(input, TURN_USER, undefined);
    const always = fn.decl.approval;
    // auto mode's classifier stands in for the fallback ask; a policy that says ask, or a fn that always asks, still asks
    if (input.autoAllowed === true && chosen === undefined && always === undefined && input.ask === undefined) return { effect: 'allow' };
    // a system's own fn called from its run that declares at least this mode was decided with that run
    if (input.withinParent === true && chosen === undefined && always === undefined && input.ask === undefined) return { effect: 'allow' };
    // a per-person fn kept on 'ask first' asks whatever the policies allow
    const asked = input.ask === undefined ? policy : { effect: 'ask' as const, approver: input.ask };
    // a fn that always asks asks even when allowed, unless its approvals may be remembered and the person said "always
    // allow" for it (their own rule for the fn: never an admin's broad allow, nor a chat mode or the classifier)
    // with `approver: 'admins'` only an admin's decision counts, whoever a policy names
    const alwaysAsks: Approver = always?.approver === 'admins' ? { by: 'admins' } : TURN_USER;
    const own = always?.remember === true && chosen?.decision.effect === 'allow' && input.ask === undefined
      && ownAllow(policies, fn.name, input.actor, clock());
    const decided = always !== undefined && asked.effect === 'allow' && !own
      ? { effect: 'ask' as const, approver: alwaysAsks }
      : asked;
    const decision = decided.effect === 'ask' && always?.approver === 'admins' ? { effect: 'ask' as const, approver: alwaysAsks } : decided;
    if (decision.effect === 'allow') return decision;
    const remembered = input.session === undefined || always?.remember === false ? undefined : await this.#rememberedForSession(fn.name, input.actor, input.session);
    if (remembered !== undefined) return remembered;
    // a rule the run's person set at the fn's system that covers exactly this call (mail to recipients they always
    // allow) stands in for their own card only (their own connection kept on "ask first" included): never for an
    // admin's policy that asks, another person's approval (`ask` by someone else: a shared connection's owner), an
    // admin approver, or a call that can't wait for anyone; the run leaves out `standing` when a chat mode asks
    if (always?.standing === true && always.approver !== 'admins' && input.standing !== undefined && (input.ask === undefined || input.ask.by === 'turn-user')
      && chosen?.decision.effect !== 'ask' && decision.approver.by === 'turn-user' && input.noAsk === undefined) {
      const rule = await input.standing();
      if (rule !== undefined) {
        this.#deps.log.info('approval.standing', { run: input.run, fn: fn.name });
        return { effect: 'allow' };
      }
    }
    if (always === undefined && decision.approver.by === 'turn-user' && input.caller === input.turnUser) return { effect: 'allow' };
    return this.#approval(input, decision.approver, chosen?.decision.effect !== 'ask' || input.ask !== undefined ? undefined : chosen.id);
  }

  /** Make the approval a run waits on, with its preview (asked for only now: a denied, allowed or remembered run costs none). */
  async #approval(input: DecideInput, approver: Approver, policy: Approval['policy']): Promise<RunDecision> {
    const { clock } = this.#deps;
    // a call that can't wait (an args check's read) is denied where it would ask: nobody is asked for it
    if (input.noAsk !== undefined) return { effect: 'deny', reason: input.noAsk };
    const preview = input.preview === undefined ? undefined : await input.preview();
    if (input.preview !== undefined && preview === undefined) return { effect: 'deny', reason: `${input.fn} can't show what it would do` };
    // a choice the preview offered on the card (read once the preview is worked out)
    const ask = input.form?.();
    const approval: Approval = {
      id: mintId('approval', this.#deps.random),
      run: input.run,
      fn: input.fn,
      ...(policy === undefined ? {} : { policy }),
      approver,
      status: 'pending',
      decisions: [],
      createdAt: clock(),
      ...(preview === undefined ? {} : { preview }),
      ...(input.variant === undefined ? {} : { variant: input.variant }),
      ...(ask === undefined ? {} : { ask }),
      ...(input.subagent === undefined ? {} : { subagent: input.subagent }),
      ...(input.timeLeft === undefined ? {} : { timeLeft: input.timeLeft }),
    };
    // an edited call checked again: the approval it would make, never stored nor told
    if (input.probe === true) return { effect: 'ask', approval };
    return { effect: 'ask', approval: await this.#ask(approval, input.turnUser, input.session) };
  }

  async propose(input: ProposeApproval): Promise<Approval> {
    // a proposal made under a subagent's run is shown live in the chat the subagent came from, as its other asks are
    return this.#ask({
      id: mintId('approval', this.#deps.random), run: input.run, fn: input.fn, approver: input.approver, status: 'pending', decisions: [],
      createdAt: this.#deps.clock(), preview: input.preview, proposed: true, ...(input.ask === undefined ? {} : { ask: input.ask }), ...(input.timeLeft === undefined ? {} : { timeLeft: input.timeLeft }),
    }, input.turnUser, await this.#chatOf(input.session));
  }

  async expire(id: RunId): Promise<void> {
    const { store, log } = this.#deps;
    const pending = await allRows(store.table('approvals'), { where: { run: id, status: 'pending' } });
    if (pending.length === 0) return;
    const run = await store.table('runs').get(id);
    const turnUser = (run === undefined ? undefined : (await store.table('turns').get(run.turn))?.user.id) ?? run?.actor;
    for (const approval of pending) {
      const updated = await store.table('approvals').update(approval.id, { status: 'expired' });
      if (turnUser !== undefined) await this.#publish(updated, turnUser, await this.#chatOf(run?.session));
      log.info('approval.expired', { approval: approval.id, run: id, fn: approval.fn });
    }
  }

  /** The chat a run's approvals show in: its own, or for a subagent's run the chat the subagent came from. */
  async #chatOf(session: SessionId | undefined): Promise<SessionId | undefined> {
    if (session === undefined) return undefined;
    return (await this.#deps.store.table('sessions').get(session))?.subagent?.chat ?? session;
  }

  /** Store a new approval, tell its approvers, and have a judge or the hub decide it when it names no person. */
  async #ask(approval: Approval, turnUser: ActorId, session: SessionId | undefined): Promise<Approval> {
    await this.#deps.store.table('approvals').insert(approval);
    await this.#publish(approval, turnUser, session);
    if (approval.approver.by === 'judge' || approval.approver.by === 'hub') this.#decideWithout(approval);
    return approval;
  }

  async answer(id: ApprovalId, input: { by: ActorId; approve: boolean; remember: Remember; reason?: string; answer?: Json; args?: Json }): Promise<Approval> {
    const { store } = this.#deps;
    let approval = await store.table('approvals').get(id);
    if (approval === undefined) throw new Error(`no approval ${id}`);
    if (approval.status !== 'pending') return approval;
    const run = await store.table('runs').get(approval.run);
    if (run === undefined) throw new Error(`approval ${id} names no run`);
    const turn = await store.table('turns').get(run.turn);
    const turnUser = turn?.user.id ?? run.actor;
    const approvers = await this.#deps.approvers.approvers(approval.approver, turnUser);
    if (!approvers.includes(input.by)) throw new Error(`${input.by} can't answer approval ${id}`);
    // edited args: the changed call checked again; one that needs a fresh look waits again on a fresh card
    if (input.args !== undefined) {
      const answered = await this.#edit(approval, run, turnUser, input.by, input.approve, input.args);
      if ('pending' in answered) return answered.pending;
      approval = answered.approval;
    }
    // a fn whose approvals may not be remembered (writes, schema changes) is asked about every time
    // nor is a call that touches sensitive files (its card lists them)
    const flagged = approval.preview?.parts.some((part) => part.type === 'flags') === true;
    // nor is a question: its answer is for this one run (build 9, `ask`)
    // nor is an A/B compare variant's: each variant is approved on its own, and "always" there must not reach the chat
    // (a form that picks among what the run would do, `ask.remember`, a chat_send's chats, may be remembered)
    // nor is an edited call (now or on an earlier answer that asked again): the answer was about args nobody else sent
    const once = approval.edited !== undefined || flagged || (approval.ask !== undefined && approval.ask.remember !== true) || approval.variant !== undefined;
    const remember = once || (await this.#deps.catalog.fn(approval.fn))?.decl.approval?.remember === false ? 'once' : input.remember;
    if (input.approve && approval.ask !== undefined) await this.#fill(approval, run, input.answer);
    const { answer: _answer, args: _args, ...decision } = input;
    return this.#record(approval, run, turnUser, { ...decision, remember });
  }

  /**
   * Approving with edited args: the changed call checked again (`ApprovalEditor`). An edit that changed nothing is a
   * plain answer. Otherwise the run's args become the edited ones (the args as first sent kept on the run and the
   * approval, `edited`), and the approval takes the changed call's card; when that call needs a fresh look
   * (`EditRecheck.asked`) the approval waits again, its decisions cleared, for whoever decides it now.
   */
  async #edit(approval: Approval, run: Run, turnUser: ActorId, by: ActorId, approve: boolean, args: Json): Promise<{ approval: Approval } | { pending: Approval }> {
    const { store, clock, log } = this.#deps;
    if (!approve) throw reject(422, 'EDIT_NEEDS_APPROVE', 'Changed args go with Approve; to decline, decline the call as it is.');
    const editor = this.#editor;
    if (editor === undefined) throw reject(409, 'EDIT_NOT_ALLOWED', 'This hub can\'t check a changed call yet.');
    const checked = await editor.recheckEdit({ approval, run }, args);
    if (checked.same === true) return { approval };
    const at = clock();
    const before = approval.edited?.before ?? run.edited?.before ?? run.args;
    await store.table('runs').update(run.id, { args: checked.args, edited: { by, at, approval: approval.id, before } });
    const edit: ApprovalEdit = { by, at, before, ...(checked.asked === undefined ? {} : { asked: checked.asked }) };
    // the card the changed call has: put whole, so a card that now lists nothing (no sensitive files) loses the old one
    const { preview: _preview, ...rest } = approval;
    const next: Approval = {
      ...rest, edited: edit, approver: checked.approver, ...(checked.preview === undefined ? {} : { preview: checked.preview }),
      ...(checked.asked === undefined ? {} : { decisions: [], status: 'pending' as const }),
    };
    const stored = await store.table('approvals').put(next);
    log.info('approval.edited', { approval: approval.id, run: run.id, fn: approval.fn, by, asked: checked.asked ?? null });
    if (checked.asked === undefined) return { approval: stored };
    await this.#publish(stored, turnUser, await this.#chatOf(run.session));
    return { pending: stored };
  }

  /**
   * Build 9: put the approver's answer to a proposal's form in its run's args (`args[into]`), checked against the form's
   * type and then the fn's args, before the approval lets the run go ahead. A form of an optional type (a card's "always
   * allow" tick) may be left unanswered: the args keep their own default.
   */
  async #fill(approval: Approval, run: Run, answer: Json | undefined): Promise<void> {
    const ask = approval.ask;
    if (ask === undefined) return;
    if (answer === undefined && ask.type.name === 'optional') return;
    if (answer === undefined) throw reject(422, 'ANSWER_NEEDED', 'This asks a question: fill in the form to approve it.');
    const problems = await this.#deps.catalog.check(run.system, ask.type, answer);
    if (problems.length > 0) throw reject(422, 'ANSWER_INVALID', problems.join('; '));
    const current = run.args;
    if (current === null || typeof current !== 'object' || Array.isArray(current)) throw reject(409, 'ARGS_NOT_AN_OBJECT', `${run.fn}'s args take no answer`);
    const args: Json = { ...current, [ask.into]: answer };
    const invalid = invalidArgs((await this.#deps.catalog.signature(run.fn)).check(args));
    if (invalid !== undefined) throw reject(422, 'ANSWER_INVALID', invalid.problems.map(problemLine).join('; '));
    await this.#deps.store.table('runs').update(run.id, { args });
  }

  /**
   * Settle an approval no person answers, once the run has been told to wait: the judge fn's verdict or the hub's
   * rule. A decider that fails, or none being set, denies with the reason.
   */
  #decideWithout(approval: Approval): void {
    const decide = async (): Promise<void> => {
      const { store } = this.#deps;
      const run = await store.table('runs').get(approval.run);
      if (run === undefined) throw new Error(`approval ${approval.id} names no run`);
      const turnUser = (await store.table('turns').get(run.turn))?.user.id ?? run.actor;
      const deciders = this.#deciders;
      if (deciders === undefined) throw new Error('nothing decides approvals without a person yet');
      const by = await deciders.actor();
      const verdict = await this.#verdict(deciders, approval, run);
      const current = await store.table('approvals').get(approval.id);
      if (current?.status !== 'pending') return;
      await this.#record(current, run, turnUser, { by, approve: verdict.approve, remember: 'once', reason: verdict.reason });
    };
    // queued after the caller has seen the ask, so a quick verdict can't settle the run before it is waiting
    queueMicrotask(() => {
      void decide().catch((error: unknown) => { this.#deps.log.error('approval.decide-failed', { approval: approval.id, error: messageOf(error) }); });
    });
  }

  /** The verdict of whoever the approval names; a failing judge denies, saying why. */
  async #verdict(deciders: ApprovalDeciders, approval: Approval, run: Run): Promise<Verdict> {
    try {
      switch (approval.approver.by) {
        case 'judge': return await deciders.judge(approval.approver.fn, approval, run);
        case 'hub': return await deciders.hub(approval, run);
        case 'turn-user': case 'actor': case 'group': case 'admins': throw new Error(`approval ${approval.id} names people`);
      }
    } catch (error) {
      return { approve: false, reason: `the decision failed: ${messageOf(error)}` };
    }
  }

  /** Add a decision to an approval, settle it when it is decided, and publish it. */
  async #record(approval: Approval, run: Run, turnUser: ActorId, input: { by: ActorId; approve: boolean; remember: Remember; reason?: string }): Promise<Approval> {
    const { store, clock } = this.#deps;
    const id = approval.id;
    const decisions = [...approval.decisions, {
      by: input.by, approve: input.approve, remember: input.remember, at: clock(), ...(input.reason === undefined ? {} : { reason: input.reason }),
    }];
    const quorum = approval.approver.by === 'group' ? approval.approver.quorum ?? 1 : 1;
    const approvals = decisions.filter((d) => d.approve).length;
    const status = !input.approve ? 'denied' : approvals >= quorum ? 'approved' : 'pending';
    const updated = await store.table('approvals').update(id, { decisions, status });
    if (status !== 'pending' && input.remember === 'always') await this.#remember(updated, run.actor, input.by, input.approve);
    // a subagent's approval was asked in the chat it was started from, and is answered there
    await this.#publish(updated, turnUser, await this.#chatOf(run.session));
    this.#deps.log.info('approval.answered', { approval: id, run: run.id, fn: approval.fn, status, by: input.by });
    return updated;
  }

  /**
   * The latest "for this session" answer about this fn for this actor in this session, as a decision: it stands in
   * for asking again (whether a policy or the fallback said ask).
   */
  async #rememberedForSession(fn: QualifiedName, actor: ActorId, session: SessionId): Promise<RunDecision | undefined> {
    const { store } = this.#deps;
    // from the session's runs by this actor (indexed by session), never every answer ever given about the fn: this runs
    // before each run of a fn a policy asks about, and a fn's answers grow with every chat it was used in
    // an answer given in a subagent's own chat counts for the chat it was started from: its subagents' chats are
    // found from this chat's hub/subagent calls (each agent run is the call's child), and theirs, by index
    const runs: RunId[] = [];
    const chats: SessionId[] = [session];
    // a for-of over the list reaches the chats added while it runs
    for (const [at, chat] of chats.entries()) {
      if (at >= MAX_SUBAGENT_CHATS) break;
      for await (const run of rows(store.table('runs'), { where: { session: chat, actor } })) {
        runs.push(run.id);
        if (run.fn !== SUBAGENT_FN) continue;
        for (const agent of await allRows(store.table('runs'), { where: { parent: run.id, key: SUBAGENT_KEY } })) {
          if (agent.session !== undefined && !chats.includes(agent.session)) chats.push(agent.session);
        }
      }
    }
    const answered: Approval[] = [];
    for (let at = 0; at < runs.length; at += PAGE) {
      answered.push(...await allRows(store.table('approvals'), { where: { run: { in: runs.slice(at, at + PAGE) }, fn, status: { in: ['approved', 'denied'] } } }));
    }
    // the latest answer first (equal times by id, as the store orders them)
    answered.sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    for (const approval of answered) {
      const last = approval.decisions.at(-1);
      if (last?.remember !== 'session') continue;
      return last.approve ? { effect: 'allow' } : { effect: 'deny', reason: 'refused earlier in this session' };
    }
    return undefined;
  }

  async #remember(approval: Approval, actor: ActorId, by: ActorId, approve: boolean): Promise<void> {
    const policy: Policy = {
      id: mintId('policy', this.#deps.random),
      description: `${approve ? 'Always allow' : 'Never allow'} ${approval.fn} (answered on approval ${approval.id})`,
      subject: { actor },
      target: { fn: approval.fn },
      decision: approve ? { effect: 'allow' } : { effect: 'deny', reason: 'refused earlier, with "always"' },
      priority: 0,
      createdBy: by,
      createdAt: this.#deps.clock(),
    };
    await this.#deps.store.table('policies').insert(policy);
  }

  async #publish(approval: Approval, turnUser: ActorId, session: SessionId | undefined): Promise<void> {
    const approvers = await this.#deps.approvers.approvers(approval.approver, turnUser);
    // asked in a subagent's chat: shown in the chat that started it (`session`) and in its own chat too
    const run = await this.#deps.store.table('runs').get(approval.run);
    const own = run?.session;
    // a pending card goes out with what it may offer to edit (the fn's args type, its locked args)
    const served = approval.status === 'pending' ? withEditOffer(approval, await this.#deps.catalog.fn(approval.fn), run?.args) : approval;
    this.#deps.bus.publish('approval', { approval: served, approvers, turnUser, ...(session === undefined ? {} : { session }), ...(own === undefined || own === session ? {} : { also: own }) });
  }

  async #facts(id: ActorId): Promise<ActorFacts> {
    const { store } = this.#deps;
    const actor = await store.table('actors').get(id);
    const memberships = await allRows(store.table('memberships'), { where: { user: id } });
    return { id, kind: actor?.kind, groups: new Set(memberships.map((m) => m.group)) };
  }
}
