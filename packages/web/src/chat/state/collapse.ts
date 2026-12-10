/**
 * Which cards are collapsed: fn call rows, groups of calls and result cards. A card the person hasn't touched starts as
 * its kind was last left (`ViewPrefsStore`: kept for the person on the hub, across chats and devices), else by its own
 * default (`collapsedByDefault` for a call row: open while it works or failed, folded to its one line once it finished).
 * Toggling a card sets it in this view and sets its kind, so the next card of that kind starts the same way.
 *
 * Kinds: `group` (a group of calls), `fn:<fn>` (one fn's call rows), `attachment:<name>` (a result card), `diff` (diffs
 * and the call rows that made them, which open and close together). "Collapse all" sets every card it covers and their
 * kinds. A call that waits on the person (an approval, a question) is never folded by a kind's choice.
 */
import type { Run, RunId, RunStatus } from '@fnloom/core';
import { shallowRef } from 'vue';
import { showsRows } from '../../components/tables/tables.ts';
import { GROUP_KIND, type ViewPrefsStore } from './view-prefs.ts';

/** Fns whose finished card stays open: its result is something the person works on (a plan to answer). */
export const OPEN_RESULT_FNS: ReadonlySet<string> = new Set(['hub/ctx_plan', 'hub/ctx_plan_expand']);

/** What a card's default needs to know about its run. */
export interface CollapsibleRun {
  readonly id: RunId;
  readonly fn?: string;
  readonly status: RunStatus;
  readonly asking?: boolean;
  readonly outcome?: Run['outcome'] | undefined;
}

/**
 * Whether an untouched card starts collapsed: only once its run finished well (or was undone), and not when what it
 * returned is rows (a widget or a result table), or a card to work on (a plan: `OPEN_RESULT_FNS`), which is the
 * answer the person asked to see.
 */
export function collapsedByDefault(run: CollapsibleRun): boolean {
  if (run.status === 'done' && run.fn !== undefined && OPEN_RESULT_FNS.has(run.fn)) { return false; }
  if (run.status === 'done' && run.outcome?.status === 'done' && showsRows(run.outcome.result)) { return false; }
  return run.status === 'done' || run.status === 'undone';
}

/** The kind of a fn's call rows. */
export function fnKind(fn: string): string {
  return `fn:${fn}`;
}

/** Whether a run waits on the person, so a kind's choice never hides it. */
function waitsOnPerson(run: CollapsibleRun): boolean {
  return run.status === 'awaiting-approval' || (run.asking === true && run.status !== 'done' && run.status !== 'failed');
}

/** Collapsed and expanded cards. */
export class CollapseStore {
  readonly #prefs: ViewPrefsStore;
  /** What the person set in this view, by card (a run id, a group's or a result card's key). */
  readonly #local = shallowRef<ReadonlyMap<string, boolean>>(new Map());

  constructor(prefs: ViewPrefsStore) {
    this.#prefs = prefs;
  }

  /** The person's own choice for a card in this view, if they made one. */
  choice(key: string): boolean | undefined {
    return this.#local.value.get(key);
  }

  /** The choice last made for a kind of card, if any. */
  kindChoice(kind: string): boolean | undefined {
    const fold = this.#prefs.card(kind);
    return fold === undefined ? undefined : fold === 'collapsed';
  }

  /** Whether a call row is collapsed; `kind` is its row kind (its fn's, or `diff` for a call that made a diff). */
  isCollapsed(run: CollapsibleRun, kind: string = fnKind(run.fn ?? '')): boolean {
    const own = this.choice(run.id);
    if (own !== undefined) { return own; }
    if (waitsOnPerson(run)) { return false; }
    return this.kindChoice(kind) ?? collapsedByDefault(run);
  }

  /** Whether a group or result card is collapsed: its own choice, else its kind's, else `fallback`. */
  isFolded(key: string, kind: string, fallback: boolean): boolean {
    return this.choice(key) ?? this.kindChoice(kind) ?? fallback;
  }

  /** Whether a group starts collapsed: its kind's last choice, else `fallback`. */
  groupStarts(fallback: boolean): boolean {
    return this.kindChoice(GROUP_KIND) ?? fallback;
  }

  /** Collapse or expand one card, and remember that for its kind. */
  set(key: string, collapsed: boolean, kind?: string): void {
    this.setAll([{ key, ...(kind === undefined ? {} : { kind }) }], collapsed);
  }

  /** Collapse or expand several cards at once, and remember that for their kinds. */
  setAll(cards: ReadonlyArray<{ readonly key: string; readonly kind?: string }>, collapsed: boolean): void {
    const next = new Map(this.#local.value);
    for (const card of cards) { next.set(card.key, collapsed); }
    this.#local.value = next;
    const kinds = new Set(cards.flatMap((card) => (card.kind === undefined ? [] : [card.kind])));
    if (kinds.size > 0) { void this.#prefs.setCards(kinds, collapsed ? 'collapsed' : 'open'); }
  }
}
