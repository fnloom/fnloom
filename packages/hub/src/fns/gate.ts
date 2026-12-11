/**
 * What a chat's fn mode lets its agent run. `none` runs nothing; `read`, `write` and `delete` run fns up to that mode
 * (a fn's mode is worked out deeply, `FnFacts`) and approve nothing: they are ceilings, and each call still asks when
 * the policies say so; `auto` runs reads and asks the classifier about the rest (and about any call that touches sensitive files, with
 * their flags); `full` lets every call go ahead
 * without asking, sensitive files included. A fn that always asks (an install, a schema change) still asks in every
 * mode. A session with no fn mode set leaves it all to the policies, as before. Where the mode lets a call through to
 * a card anyway, the verdict's `note` says why on the card.
 */
import { effectsLine, flagsVerdict, TELLS_PERSON_TAG, type FnRecord, type Json, type RunId, type SensitivityFlag, type Session } from '@fnloom/core';
import { MODE_RANK, type AutoModeClassifier, type FnFactsService, type FnModeGate, type ModeVerdict } from './index.ts';

/** The words for what each mode allows. */
const ALLOWS = { read: 'only reads', write: 'reads and writes, but not deletes', delete: 'everything' } as const;

/** The mode picker's words for the ceiling modes, for the card's note. */
const CEILING = { read: 'Read only', write: 'Up to write', delete: 'Up to delete' } as const;

/** Whether a fn is a hub fn that only tells the chat's own person something (`TELLS_PERSON_TAG`). */
export function tellsPerson(fn: Pick<FnRecord, 'system' | 'decl'>): boolean {
  return fn.system === 'hub' && fn.decl.tags.includes(TELLS_PERSON_TAG);
}

/** The gate over the facts and the classifier. */
export class SessionModeGate implements FnModeGate {
  readonly #facts: () => Pick<FnFactsService, 'modes' | 'registry'>;
  readonly #classifier: () => Pick<AutoModeClassifier, 'classify'>;

  constructor(facts: () => Pick<FnFactsService, 'modes' | 'registry'>, classifier: () => Pick<AutoModeClassifier, 'classify'>) {
    this.#facts = facts;
    this.#classifier = classifier;
  }

  async check(input: { readonly session: Session; readonly chat?: Session; readonly fn: FnRecord; readonly args: Json; readonly run: RunId; readonly flags: readonly SensitivityFlag[] }): Promise<ModeVerdict> {
    const chat = input.session.fnMode;
    if (chat === undefined) return { effect: 'pass' };
    if (chat === 'none') return { effect: 'refuse', reason: 'This chat is set to use no fns. Answer without them, or ask the person to change the chat\'s mode.' };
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
    return { effect: 'refuse', reason: `This chat is set to ${chat} mode, which allows ${ALLOWS[chat]}; ${input.fn.name} ${mode === 'delete' ? 'deletes' : 'writes'}. Tell the person what you would do, or ask them to change the chat's mode.` };
  }
}
