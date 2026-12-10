/**
 * How result cards (an attachment: a diff, a preview, a table) open and close, given to them by the thread: whether a
 * card is open, collapsed to its header, or a one-line summary (diffs, when the person chose "summary only"), and
 * toggling one. A card with no thread around it (a system page's conversation) keeps its own state.
 */
import type { Json, QualifiedName } from '@fnloom/core';
import type { InjectionKey } from 'vue';
import { changeData } from '../logic/plain-diff.ts';
import { DIFF_KIND } from './view-prefs.ts';

/** How a card shows now. */
export type CardFoldState = 'open' | 'collapsed' | 'summary';

/** A result card as its fold goes by: its key (its run's, so its call row opens and closes with it) and its kind. */
export interface FoldCard {
  readonly key: string;
  readonly kind: string;
}

/** What the thread gives result cards. */
export interface CardFolds {
  foldOf(card: FoldCard): CardFoldState;
  toggle(card: FoldCard, collapsed: boolean): void;
}

export const CARD_FOLDS: InjectionKey<CardFolds> = Symbol('cardFolds');

/** Whether an attachment is a diff: a change's data (`before` and `after`) or an attachment named `…/diff`. */
export function isDiff(attachment: QualifiedName, data: Json): boolean {
  return attachment.endsWith('/diff') || changeData(data) !== undefined;
}

/** A result card's kind: `diff`, else `attachment:<name>`. */
export function attachmentKind(attachment: QualifiedName, data: Json): string {
  return isDiff(attachment, data) ? DIFF_KIND : `attachment:${attachment}`;
}
