/**
 * What a chat's fn mode lets its agent run. `none` runs nothing; `read`, `write` and `delete` run fns up to that mode
 * (a fn's mode is worked out deeply, `FnFacts`) and approve nothing: they are ceilings, and each call still asks when
 * the policies say so; `auto` runs reads and asks the classifier about the rest (and about any call that touches sensitive files, with
 * their flags); `full` lets every call go ahead
 * without asking, sensitive files included. A fn that always asks (an install, a schema change) still asks in every
 * mode. A session with no fn mode set leaves it all to the policies, as before. Where the mode lets a call through to
 * a card anyway, the verdict's `note` says why on the card.
 *
 * The plan agent's chat (`Session.plan`, a plan's research) is held to `read` whatever the chat it came from allows,
 * with one exemption: the plan agent's own hub tools (`PLAN_AGENT_TAG`), which write only staged context and
 * people-only notes that nothing outside the plan sees; they go ahead without asking (the research was approved). Its calls also keep to the research's instances (a system's
 * call on an instance it didn't choose is refused) and to each source's caps (calls and US dollars of one system, or of
 * one system on one instance, within this research), refused in words the model reads once a cap is used up.
 */
import { effectsLine, flagsVerdict, formatCost, PLAN_AGENT_TAG, sourceCapOf, TELLS_PERSON_TAG, type FnMode, type FnRecord, type InstanceName, type Json, type RunId, type SensitivityFlag, type Session, type SessionId, type SystemName } from '@fnloom/core';
import { MODE_RANK, type AutoModeClassifier, type FnFactsService, type FnModeGate, type ModeVerdict } from './index.ts';

/** The words for what each mode allows. */
const ALLOWS = { read: 'only reads', write: 'reads and writes, but not deletes', delete: 'everything' } as const;

/** The mode picker's words for the ceiling modes, for the card's note. */
const CEILING = { read: 'Read only', write: 'Up to write', delete: 'Up to delete' } as const;

/** Why a chat set to use no fns refuses every call. */
const NO_FNS = 'This chat is set to use no fns. Answer without them, or ask the person to change the chat\'s mode.';

/** Why a chat's ceiling mode (`read`, `write`, `delete`) refuses a fn above it. */
function overCeiling(chat: keyof typeof ALLOWS, fn: string, mode: FnMode): string {
  return `This chat is set to ${chat} mode, which allows ${ALLOWS[chat]}; ${fn} ${mode === 'delete' ? 'deletes' : 'writes'}. Tell the person what you would do, or ask them to change the chat's mode.`;
}

/**
 * Why a chat's fn mode keeps a fn from its model, or undefined when it doesn't: `none` keeps every fn, a ceiling mode
 * (`read`, `write`, `delete`) the fns above it (a fn of no known mode counts as a write), except the plan agent's own
 * tools in its chat; `auto`, `full` and no mode keep none (each call is asked about as it runs). The one rule for what
 * a turn shows (the planner) and what a fn called by name resolves to (`hub/fns_load`'s checks, dynamic tool calling).
 */
export function fnModeHides(session: Partial<Pick<Session, 'fnMode' | 'plan'>> | undefined, fn: Pick<FnRecord, 'name' | 'system' | 'decl'>, mode: FnMode | undefined): string | undefined {
  const chat = session?.fnMode;
  if (chat === 'none') return NO_FNS;
  if (chat !== 'read' && chat !== 'write' && chat !== 'delete') return undefined;
  const own = mode ?? 'write';
  if (MODE_RANK[own] <= MODE_RANK[chat] || (session?.plan !== undefined && planAgentTool(fn))) return undefined;
  return overCeiling(chat, fn.name, own);
}

/** Whether a fn is a hub fn that only tells the chat's own person something (`TELLS_PERSON_TAG`). */
export function tellsPerson(fn: Pick<FnRecord, 'system' | 'decl'>): boolean {
  return fn.system === 'hub' && fn.decl.tags.includes(TELLS_PERSON_TAG);
}

/** Why the plan agent's own tools go ahead without asking in its chat. */
export const PLAN_TOOL_ALLOWED = 'The plan agent\'s own tools change only what its plan holds (staged context waits for your approval of the plan), so they go ahead in its research.';

/** Whether a fn is one of the plan agent's own hub tools (`PLAN_AGENT_TAG`). */
export function planAgentTool(fn: Pick<FnRecord, 'system' | 'decl'>): boolean {
  return fn.system === 'hub' && fn.decl.tags.includes(PLAN_AGENT_TAG);
}

/** What a plan agent's calls of one source have used so far in its chat: how many, and what they cost. */
export type SourceUse = (input: { readonly session: SessionId; readonly system: SystemName; readonly instance?: InstanceName | undefined; readonly except: RunId }) => Promise<{ readonly calls: number; readonly cost: number }>;

/** The gate over the facts and the classifier (and, for the plan agent's caps, what its calls have used). */
export class SessionModeGate implements FnModeGate {
  readonly #facts: () => Pick<FnFactsService, 'modes' | 'registry'>;
  readonly #classifier: () => Pick<AutoModeClassifier, 'classify'>;
  readonly #used: SourceUse | undefined;

  constructor(facts: () => Pick<FnFactsService, 'modes' | 'registry'>, classifier: () => Pick<AutoModeClassifier, 'classify'>, used?: SourceUse) {
    this.#facts = facts;
    this.#classifier = classifier;
    this.#used = used;
  }

  async check(input: { readonly session: Session; readonly chat?: Session; readonly fn: FnRecord; readonly args: Json; readonly run: RunId; readonly flags: readonly SensitivityFlag[]; readonly instance?: InstanceName | undefined }): Promise<ModeVerdict> {
    if (input.session.plan !== undefined) {
      // its own tools write only what nothing outside the plan sees (staged items, people-only notes, the plan's own
      // questions), so they go ahead without asking, through the read ceiling: the research itself was approved
      if (planAgentTool(input.fn)) return { effect: 'allow', reason: PLAN_TOOL_ALLOWED };
      const held = await this.#research(input.session, input);
      if (held !== undefined) return held;
    }
    const chat = input.session.plan === undefined ? input.session.fnMode : 'read';
    if (chat === undefined) return { effect: 'pass' };
    if (chat === 'none') return { effect: 'refuse', reason: NO_FNS };
    // a fn that always asks (an install, a schema change) is never let through by a mode: its approver answers
    const always = input.fn.decl.approval !== undefined;
    if (chat === 'full') {
      return always
        ? { effect: 'pass', note: `${input.fn.name} always asks, even with Full access.` }
        : { effect: 'allow', reason: 'This chat has Full access, so it went ahead without asking.', full: true };
    }
    const mode = (await this.#facts().modes([input.fn.name])).get(input.fn.name) ?? 'write';
    if (chat === 'auto') {
      // a hub fn that only tells the chat's own person something (`hub/notify_me`) needs no classifier
      if (tellsPerson(input.fn) && !always) return { effect: 'allow', reason: `${input.fn.name} only tells you something, so auto mode let it go ahead.` };
      // a read goes ahead on its own, unless it touches sensitive files its rules ask about: the classifier weighs those
      const sensitive = flagsVerdict(input.flags).effect !== 'pass';
      if (mode === 'read' && !sensitive) return { effect: 'pass' };
      if (always) return { effect: 'pass', note: `${input.fn.name} always asks: auto mode doesn't decide it.` };
      // a call that touches sensitive files goes to the classifier with its flags: one that uses a secret without
      // showing it (to the model or anywhere untrusted) may go ahead; a refusing rule stopped the call before this
      // what it changes in the hub (build 6) is part of what the classifier weighs
      const changes = effectsLine((await this.#facts().registry([input.fn.name])).get(input.fn.name) ?? []);
      const verdict = await this.#classifier().classify({
        session: input.session, ...(input.chat === undefined ? {} : { chat: input.chat }), fn: input.fn, mode, args: input.args, run: input.run,
        ...(changes === undefined ? {} : { changes }), ...(input.flags.length === 0 ? {} : { flags: input.flags }),
      });
      return verdict.allow ? { effect: 'allow', reason: verdict.reason } : { effect: 'ask', reason: verdict.reason };
    }
    if (MODE_RANK[mode] <= MODE_RANK[chat]) {
      return { effect: 'pass', note: `This chat is set to ${CEILING[chat]}: a limit on what the agent may run, not an approval. With Full access calls like this go ahead without asking.` };
    }
    if (input.session.plan !== undefined) return { effect: 'refuse', reason: `Plan research may only read, and ${input.fn.name} ${mode === 'delete' ? 'deletes' : 'writes'}. Read with read fns; stage what you find with hub/plan_stage.` };
    return { effect: 'refuse', reason: overCeiling(chat, input.fn.name, mode) };
  }

  /** A plan agent's call held to its research: the instances it chose, and each source's caps. */
  async #research(session: Session, input: { readonly fn: FnRecord; readonly run: RunId; readonly instance?: InstanceName | undefined }): Promise<ModeVerdict | undefined> {
    const plan = session.plan;
    if (plan === undefined || input.fn.system === 'hub') return undefined;
    const system = input.fn.system;
    const chosen = plan.instances[system];
    if (chosen !== undefined && input.instance !== undefined && !chosen.includes(input.instance)) {
      return { effect: 'refuse', reason: `This research reads ${system} only on ${chosen.join(', ')}, not on ${input.instance}.` };
    }
    const capped = sourceCapOf(plan.perSource, system, input.instance);
    if (capped === undefined || this.#used === undefined) return undefined;
    const used = await this.#used({ session: session.id, system, ...(capped.key === system ? {} : { instance: input.instance }), except: input.run });
    if (capped.cap.calls !== undefined && used.calls >= capped.cap.calls) {
      return { effect: 'refuse', reason: `${capped.key}'s ${String(capped.cap.calls)}-call cap for this research is used up; stage what you have.` };
    }
    if (capped.cap.cost !== undefined && used.cost >= capped.cap.cost) {
      return { effect: 'refuse', reason: `${capped.key}'s ${formatCost(capped.cap.cost)} cap for this research is used up; stage what you have.` };
    }
    return undefined;
  }
}
