/**
 * The person's chat view preferences (`core/records/chat-view.ts`): which kinds of card start collapsed, how diffs show,
 * and whether reasoning shows. Kept for them on the hub, so they hold across chats and devices; a copy on this device
 * lets the chat draw with them before the hub answers. A change shows at once and is saved in the background; one the
 * hub refuses is put back.
 */
import { ChatViewPrefs, type CardFold, type DiffShow } from '@fnloom/core';
import type { Ref } from 'vue';
import type { ChatApi } from '../api.ts';
import { persisted, type KeyValueStore } from '../../state/persisted.ts';

/** Where this device keeps its copy. */
export const VIEW_PREFS_KEY = 'harness.chatView';

/** The callers the preferences use. */
export type ViewPrefsApi = Pick<ChatApi, 'myChatView' | 'setMyChatView'>;

/** The card kind of a group of fn calls. */
export const GROUP_KIND = 'group';
/** The card kind of diffs (a file's change) and the call rows that made them. */
export const DIFF_KIND = 'diff';

/** The person's chat view preferences. */
export class ViewPrefsStore {
  readonly #api: ViewPrefsApi;
  readonly prefs: Ref<ChatViewPrefs>;
  /** Bumped on every local change, so an answer to an older save or load doesn't undo a newer change. */
  #edits = 0;

  constructor(api: ViewPrefsApi, store: KeyValueStore) {
    this.#api = api;
    this.prefs = persisted(store, VIEW_PREFS_KEY, ChatViewPrefs, {});
  }

  /** Read them from the hub (theirs win over this device's copy). A failure keeps the copy. */
  async load(): Promise<void> {
    const edits = this.#edits;
    try {
      const prefs = await this.#api.myChatView.call({});
      if (edits === this.#edits) { this.prefs.value = prefs; }
    } catch { /* this device's copy stands */ }
  }

  /**
   * The last choice for a kind of card, if one was made. For diffs this is what the call rows that made them follow:
   * "summary only" folds them as "collapsed" does (a row has no summary line of its own); the diff cards themselves
   * read `diffs`.
   */
  card(kind: string): CardFold | undefined {
    if (kind === DIFF_KIND) {
      const diffs = this.prefs.value.diffs;
      return diffs === undefined ? undefined : diffs === 'open' ? 'open' : 'collapsed';
    }
    return this.prefs.value.cards?.[kind];
  }

  /**
   * How diff cards start: the person's choice, else collapsed to their one line (file, +N −M), so a few edits don't fill
   * the screen.
   */
  get diffs(): DiffShow {
    return this.prefs.value.diffs ?? 'collapsed';
  }

  get hideReasoning(): boolean {
    return this.prefs.value.hideReasoning === true;
  }

  /** Remember a choice for kinds of card (a diff's sets how diffs show). */
  setCards(kinds: Iterable<string>, fold: CardFold): Promise<void> {
    const cards = { ...this.prefs.value.cards };
    let diffs = this.prefs.value.diffs;
    for (const kind of kinds) {
      if (kind === DIFF_KIND) { diffs = fold; } else { cards[kind] = fold; }
    }
    return this.save({ ...this.prefs.value, cards, ...(diffs === undefined ? {} : { diffs }) });
  }

  setDiffs(diffs: DiffShow): Promise<void> {
    return this.save({ ...this.prefs.value, diffs });
  }

  setHideReasoning(hide: boolean): Promise<void> {
    return this.save({ ...this.prefs.value, hideReasoning: hide });
  }

  /**
   * Dismiss a system's "waiting for review" banner for what it waits on now (`key`, the capabilities' `heldKey`): it
   * stays down in every chat until the system waits on something else.
   */
  dismissHeld(system: string, key: string): Promise<void> {
    return this.save({ ...this.prefs.value, heldDismissed: { ...this.prefs.value.heldDismissed, [system]: key } });
  }

  /** Show the change now and save it; put the old ones back when the hub refuses. */
  async save(next: ChatViewPrefs): Promise<void> {
    const before = this.prefs.value;
    this.prefs.value = next;
    const edits = ++this.#edits;
    try {
      const saved = await this.#api.setMyChatView.call(next);
      if (edits === this.#edits) { this.prefs.value = saved; }
    } catch {
      if (edits === this.#edits) { this.prefs.value = before; }
    }
  }
}
