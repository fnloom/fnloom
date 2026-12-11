/**
 * The person's chat view preferences (`core/records/chat-view.ts`): which kinds of card start collapsed, how diffs show,
 * the Detail level (`core/chat-settings.ts`) and which chat settings sections are open. Kept for them on the hub, so
 * they hold across chats and devices; a copy on this device lets the chat draw with them before the hub answers. A
 * change shows at once and is saved in the background; one the hub refuses is put back.
 *
 * With them, the person's chat settings policy (`myChatPolicy`): what their admin gave a default, locked or hid. A
 * locked Detail or diffs is the admin's; one never chosen starts at the admin's default.
 *
 * Detail replaced "Hide reasoning" (theirs, on the hub) and "Group fn calls" (per device, `state/layout.ts`): a person
 * who set either and never chose a Detail reads as the nearest level (`detailFrom`), and the first device that loads
 * saves it for them (`migrate`), so their other devices then follow it.
 */
import { ChatDetail, ChatViewPrefs, DEFAULT_CHAT_DETAIL, DiffShow, settingDefault, detailFrom, detailShape, settingState, type CardFold, type ChatPolicyView, type ChatSettingKey, type ChatSettingState, type ChatSettingsPolicy, type ChatSettingsPolicyView } from '@fnloom/core';
import { shallowRef, type Ref } from 'vue';
import { z } from 'zod';
import type { ChatApi } from '../api.ts';
import { persisted, type KeyValueStore } from '../../state/persisted.ts';
import { LAYOUT_KEY } from '../../state/layout.ts';
import { problemText } from '../../state/problems.ts';

/** Where this device keeps its copy. */
export const VIEW_PREFS_KEY = 'harness.chatView';
/** Where this device keeps the dense answers the person opened. */
export const DENSE_OPEN_KEY = 'harness.denseOpen';
/** The most opened dense answers remembered (the oldest are forgotten first). */
export const DENSE_OPEN_MOST = 300;

/** The callers the preferences use. */
export type ViewPrefsApi = Pick<ChatApi, 'myChatView' | 'setMyChatView'> & Partial<Pick<ChatApi, 'myChatPolicy'>>;

/** The one field of this device's layout Detail reads. */
const LegacyLayout = z.object({ groupRuns: z.boolean().optional() });

/** "Group fn calls" as this device last had it (`state/layout.ts`), before Detail replaced it; undefined when never set. */
export function deviceGroupRuns(store: KeyValueStore): boolean | undefined {
  try {
    const raw = store.getItem(LAYOUT_KEY);
    const parsed = LegacyLayout.safeParse(raw === null ? undefined : JSON.parse(raw));
    return parsed.success ? parsed.data.groupRuns : undefined;
  } catch {
    return undefined;
  }
}

/** The card kind of a group of fn calls. */
export const GROUP_KIND = 'group';
/** The card kind of diffs (a file's change) and the call rows that made them. */
export const DIFF_KIND = 'diff';

/** The person's chat view preferences. */
export class ViewPrefsStore {
  readonly #api: ViewPrefsApi;
  readonly prefs: Ref<ChatViewPrefs>;
  /** The person's chat settings policy, once read (none: every setting open). */
  readonly policy = shallowRef<ChatPolicyView | undefined>(undefined);
  /** "Group fn calls" as this device had it, for a person who never chose a Detail. */
  readonly #groupRuns: boolean | undefined;
  /** The dense answers (by their first message) the person opened on this device, newest last. */
  readonly denseOpened: Ref<string[]>;
  /** Bumped on every local change, so an answer to an older save or load doesn't undo a newer change. */
  #edits = 0;

  constructor(api: ViewPrefsApi, store: KeyValueStore) {
    this.#api = api;
    this.prefs = persisted(store, VIEW_PREFS_KEY, ChatViewPrefs, {});
    this.#groupRuns = deviceGroupRuns(store);
    this.denseOpened = persisted(store, DENSE_OPEN_KEY, z.array(z.string()), []);
  }

  /** Whether the person opened a dense answer (by its first message). */
  denseOpen(answer: string): boolean {
    return this.denseOpened.value.includes(answer);
  }

  /** Open or close a dense answer's line, remembered on this device. */
  setDenseOpen(answer: string, open: boolean): void {
    const rest = this.denseOpened.value.filter((id) => id !== answer);
    this.denseOpened.value = open ? [...rest, answer].slice(-DENSE_OPEN_MOST) : rest;
  }

  /** Read them and the policy from the hub (theirs win over this device's copy). A failure keeps the copy. */
  async load(): Promise<void> {
    const edits = this.#edits;
    const policy = this.#api.myChatPolicy?.call({}).then((view) => { this.policy.value = view; }).catch(() => undefined);
    try {
      const prefs = await this.#api.myChatView.call({});
      if (edits === this.#edits) { this.prefs.value = prefs; }
      await policy;
      await this.migrate();
    } catch { /* this device's copy stands */ }
  }

  /** A chat setting's state for the person: its admin default, and whether it is locked or hidden. */
  setting(key: ChatSettingKey): ChatSettingState {
    return settingState(this.policy.value, key);
  }

  /**
   * How much of an answer's work shows: the admin's when they locked it, else the person's choice, else the nearest to
   * their older "Hide reasoning" and this device's "Group fn calls", else the admin's default, else grouped with
   * reasoning.
   */
  get detail(): ChatDetail {
    const policy = this.policy.value;
    const admin = settingDefault(policy, 'detail', ChatDetail);
    if (this.setting('detail').locked && admin !== undefined) { return admin; }
    const prefs = this.prefs.value;
    if (prefs.detail !== undefined) { return prefs.detail; }
    if (prefs.hideReasoning !== undefined || this.#groupRuns === false) { return detailFrom({ hideReasoning: prefs.hideReasoning, groupRuns: this.#groupRuns }); }
    return admin ?? DEFAULT_CHAT_DETAIL;
  }

  /** Save the Detail level a person had before there was one, once, so it follows them to every device. */
  async migrate(): Promise<void> {
    const prefs = this.prefs.value;
    if (prefs.detail !== undefined || this.setting('detail').locked) { return; }
    if (prefs.hideReasoning === undefined && this.#groupRuns !== false) { return; }
    const { hideReasoning: _old, ...rest } = prefs;
    await this.save({ ...rest, detail: detailFrom({ hideReasoning: prefs.hideReasoning, groupRuns: this.#groupRuns }) });
  }

  setDetail(detail: ChatDetail): Promise<void> {
    const { hideReasoning: _old, ...rest } = this.prefs.value;
    return this.save({ ...rest, detail });
  }

  /** The chat settings sections left open (none chosen yet: undefined, so the panel opens its first ones). */
  get settingsOpen(): readonly string[] | undefined {
    return this.prefs.value.settingsOpen;
  }

  setSettingsOpen(open: readonly string[]): Promise<void> {
    return this.save({ ...this.prefs.value, settingsOpen: [...open] });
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
    const admin = settingDefault(this.policy.value, 'diffs', DiffShow);
    if (this.setting('diffs').locked && admin !== undefined) { return admin; }
    return this.prefs.value.diffs ?? admin ?? 'collapsed';
  }

  /** Whether reasoning is left out (the Detail level's). */
  get hideReasoning(): boolean {
    return !detailShape(this.detail).reasoning;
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

/** The callers Admin › Chat settings uses. */
export type ChatPolicyAdminApi = Pick<ChatApi, 'chatSettingsPolicy' | 'setChatSettingsPolicy'>;

/**
 * Admin › Chat settings: the policy as admins set it, read and saved whole. A save the hub refuses (a default that
 * doesn't fit its setting) leaves the page as it was, with the hub's words.
 */
export class ChatPolicyAdminStore {
  readonly #api: ChatPolicyAdminApi;
  readonly view = shallowRef<ChatSettingsPolicyView | undefined>(undefined);
  readonly loading = shallowRef(false);
  readonly saving = shallowRef(false);
  readonly problem = shallowRef('');

  constructor(api: ChatPolicyAdminApi) {
    this.#api = api;
  }

  async load(): Promise<void> {
    this.loading.value = true;
    this.problem.value = '';
    try {
      this.view.value = await this.#api.chatSettingsPolicy.call({});
    } catch (error) {
      this.problem.value = problemText(error, 'Couldn’t read the chat settings policy.');
    } finally {
      this.loading.value = false;
    }
  }

  async save(value: ChatSettingsPolicy): Promise<boolean> {
    this.saving.value = true;
    this.problem.value = '';
    try {
      this.view.value = await this.#api.setChatSettingsPolicy.call({ value });
      return true;
    } catch (error) {
      this.problem.value = problemText(error, 'Couldn’t save the chat settings policy.');
      return false;
    } finally {
      this.saving.value = false;
    }
  }
}
