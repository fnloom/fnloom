/**
 * Action messages on the MCP servers page: the admin's switches as the form edits them, and one action's status
 * templates as the Messages tab shows and edits them (each phase's words for one call and for several, what the model
 * wrote, an admin's edits, what was dropped and why). Pure, so it is tested alone.
 */
import {
  ACTION_LIVE_TIMEOUT_MAX, ACTION_LIVE_TIMEOUT_MIN, ACTION_MESSAGES_DEFAULTS, ACTION_RESULT_CHARS_MAX, ACTION_RESULT_CHARS_MIN, RUN_PHASES, templatesInUse,
  type ActionMessagesSettings, type ActionTemplateProblem, type ActionTemplates, type ActionTemplatesView, type RunPhase,
} from '@fnloom/core';

/** Each phase in words, in the order the tab shows them. */
export const PHASE_WORDS = {
  active: 'Running',
  retry: 'Trying again',
  done: 'Done',
  failed: 'Failed',
} as const satisfies Record<RunPhase, string>;

/** The phases in order. */
export const PHASES: readonly RunPhase[] = RUN_PHASES;

/** The two forms in words. */
export const FORM_WORDS = { one: 'One call', many: 'Several calls' } as const;

/** The switches as the form edits them: numbers as typed, the timeout in seconds. */
export interface MessagesDraft {
  templates: boolean;
  live: boolean;
  resultChars: string;
  liveSeconds: string;
}

/** A draft of the switches as stored (the defaults when nothing is). */
export function messagesDraft(value: ActionMessagesSettings = ACTION_MESSAGES_DEFAULTS): MessagesDraft {
  return { templates: value.templates, live: value.live, resultChars: String(value.resultChars), liveSeconds: String(value.liveTimeoutMs / 1000) };
}

/** The settings a draft says, or its problems by field. */
export function readMessagesDraft(draft: MessagesDraft): { readonly ok: true; readonly value: ActionMessagesSettings } | { readonly ok: false; readonly problems: Readonly<Record<'resultChars' | 'liveSeconds', string>> } {
  const chars = Number(draft.resultChars.trim());
  const seconds = Number(draft.liveSeconds.trim());
  const charsOk = Number.isInteger(chars) && chars >= ACTION_RESULT_CHARS_MIN && chars <= ACTION_RESULT_CHARS_MAX;
  const ms = Math.round(seconds * 1000);
  const secondsOk = Number.isFinite(seconds) && ms >= ACTION_LIVE_TIMEOUT_MIN && ms <= ACTION_LIVE_TIMEOUT_MAX;
  if (!charsOk || !secondsOk) {
    return {
      ok: false,
      problems: {
        resultChars: charsOk ? '' : `A whole number from ${String(ACTION_RESULT_CHARS_MIN)} to ${String(ACTION_RESULT_CHARS_MAX)}.`,
        liveSeconds: secondsOk ? '' : `From ${String(ACTION_LIVE_TIMEOUT_MIN / 1000)} to ${String(ACTION_LIVE_TIMEOUT_MAX / 1000)} seconds.`,
      },
    };
  }
  return { ok: true, value: { templates: draft.templates, live: draft.live, resultChars: chars, liveTimeoutMs: ms } };
}

/** One form's place in an action's draft: `active.one`, `done.many`. */
export type FormKey = `${RunPhase}.${'one' | 'many'}`;

/** An action's templates as the editor holds them: every form as text ('' leaves the generic words). */
export type ActionDraft = Record<FormKey, string>;

/** The templates in use as a draft. */
export function actionDraft(view: ActionTemplatesView): ActionDraft {
  const used = view.record === undefined ? undefined : templatesInUse(view.record);
  const form = (phase: RunPhase, which: 'one' | 'many'): string => used?.[phase][which] ?? '';
  return {
    'active.one': form('active', 'one'), 'active.many': form('active', 'many'), 'retry.one': form('retry', 'one'), 'retry.many': form('retry', 'many'),
    'done.one': form('done', 'one'), 'done.many': form('done', 'many'), 'failed.one': form('failed', 'one'), 'failed.many': form('failed', 'many'),
  };
}

/** A draft as templates: an empty form is left out (the generic words stand in). */
export function draftTemplates(draft: ActionDraft): ActionTemplates {
  const forms = (phase: RunPhase): ActionTemplates[RunPhase] => {
    const one = draft[`${phase}.one`].trim();
    const many = draft[`${phase}.many`].trim();
    return { ...(one === '' ? {} : { one }), ...(many === '' ? {} : { many }) };
  };
  return { active: forms('active'), retry: forms('retry'), done: forms('done'), failed: forms('failed') };
}

/** Problems by form, for the editor's fields. */
export function problemsByForm(problems: readonly ActionTemplateProblem[]): Partial<Record<FormKey, string>> {
  const out: Partial<Record<FormKey, string>> = {};
  for (const problem of problems) out[`${problem.phase}.${problem.form}`] = problem.problem;
  return out;
}

/** Where an action's templates stand, as a badge. */
export function actionLook(view: ActionTemplatesView): { readonly tone: 'neutral' | 'ok' | 'warn' | 'accent'; readonly word: string } {
  const record = view.record;
  if (record === undefined) return { tone: 'neutral', word: 'Not written yet' };
  if (record.edited !== undefined) return { tone: 'accent', word: 'Edited' };
  if (record.problem !== undefined) return { tone: 'warn', word: 'Could not be written' };
  return { tone: 'ok', word: 'Written' };
}

/** The words a form shows: its template, or that the generic words are used. */
export function formText(view: ActionTemplatesView, phase: RunPhase, form: 'one' | 'many'): string | undefined {
  return view.record === undefined ? undefined : templatesInUse(view.record)[phase][form];
}

/**
 * Which words an action's runs use, said plainly: an admin's edits win over what the model wrote (even when its write
 * failed), until they are reset or the model is asked to write them again.
 */
export function wordsInUse(view: ActionTemplatesView): string {
  const record = view.record;
  if (record === undefined) return "In use: the generic words, until the model writes this action's messages.";
  if (record.edited !== undefined) {
    return record.problem === undefined
      ? "In use: the edited messages. The model's are kept for a reset; Write again replaces the edits."
      : 'In use: the edited messages. The model could not write its own; Write again replaces the edits.';
  }
  if (record.problem !== undefined) return 'In use: the generic words. The model could not write them; it tries again later.';
  return "In use: the model's messages.";
}
