/**
 * The shell's layout on this device: whether the wide-screen sidebar is collapsed to icons, how wide the resource
 * tree is, how wide each kind of chat side panel is (a run, an LLM call, a tree…, each its own) and whether the chat
 * groups fn calls in a row into one collapsed section (saved), whether the chat list is hidden and which of its folders
 * are folded (saved), and whether the narrow-screen navigation drawer is open
 * (not saved: it is a moment, not a place).
 */
import { ref, type Ref } from 'vue';
import { z } from 'zod';
import { clampWidth } from '../ui/split.ts';
import { persisted, type KeyValueStore } from './persisted.ts';

export const LAYOUT_KEY = 'harness.layout';
/** The resource tree's width: its default and the range its divider allows, in px. */
export const TREE_WIDTH = { reset: 260, min: 180, max: 520 } as const;
/**
 * A chat side panel's width: its default, the least, and the most as a share of the window (so the thread keeps room
 * on any screen), in px.
 */
export const PANEL_WIDTH = { reset: 440, min: 360, share: 0.6 } as const;

/** The widest a chat side panel may be in a window `viewport` px wide (never under its least). */
export function panelWidthMax(viewport: number): number {
  return Math.max(PANEL_WIDTH.min, Math.round(viewport * PANEL_WIDTH.share));
}

/** A chat side panel's width as it shows in a window `viewport` px wide: the saved one, kept within its limits. */
export function panelWidthIn(saved: number, viewport: number): number {
  return clampWidth(saved, PANEL_WIDTH.min, panelWidthMax(viewport));
}

const SavedLayout = z.object({
  collapsed: z.boolean(),
  treeWidth: z.number().int().min(TREE_WIDTH.min).max(TREE_WIDTH.max).default(TREE_WIDTH.reset),
  groupRuns: z.boolean().default(true),
  /**
   * Each kind of chat side panel's width, by kind (`run`, `llm`, `tree`…), as last set; a window narrower than it
   * was set in shows it narrower (`panelWidthIn`). A bad entry drops them all, never the rest of the layout.
   */
  panelWidths: z.record(z.string(), z.number().int().min(PANEL_WIDTH.min)).optional().catch(undefined),
  /** The Context page's group tree width. */
  contextTreeWidth: z.number().int().min(TREE_WIDTH.min).max(TREE_WIDTH.max).optional().catch(undefined),
  /** Each person's last "Just this group" choice on the Context page, by person id (off until they turn it on). */
  contextJust: z.record(z.string(), z.boolean()).optional().catch(undefined),
  /** The chat list hidden by its own button (wide screens), until shown again. */
  chatListHidden: z.boolean().optional().catch(undefined),
  /** The chat list's folders folded to their heading, by name. */
  closedFolders: z.array(z.string()).optional().catch(undefined),
  /** The chat list shows its chats flat, not under their folders' headings (grouped unless turned off). */
  chatsUngrouped: z.boolean().optional().catch(undefined),
});

/** The width below which the sidebar becomes a drawer, in px. The shell's styles key off the class it sets. */
export const COMPACT_BELOW = 760;
/**
 * The height below which the shell is compact too, in px: a phone on its side is wide enough for the sidebar but too
 * short to give it a third of the width and still show the thread over the composer (and the keyboard).
 */
export const SHORT_BELOW = 500;
/** The compact shell (drawer navigation, sheets for panels): a narrow screen, or a short one. */
export const COMPACT_QUERY = `not all and (min-width: ${COMPACT_BELOW}px) and (min-height: ${SHORT_BELOW}px)`;

/** The shell's layout state. */
export class LayoutStore {
  readonly #saved: Ref<z.infer<typeof SavedLayout>>;
  /** Whether the navigation drawer is open (narrow screens). */
  readonly drawerOpen = ref(false);
  /**
   * The name of the one thing the page is about (`fs`, `Review fs`), set by a page that keeps its title: the phone's
   * top bar shows it instead of the route's generic name ("System"). Not saved.
   */
  readonly pageTitle = ref<string | undefined>(undefined);

  constructor(store: KeyValueStore) {
    this.#saved = persisted(store, LAYOUT_KEY, SavedLayout, { collapsed: false, treeWidth: TREE_WIDTH.reset, groupRuns: true });
  }

  /** Whether the sidebar is collapsed to icons (wide screens). */
  get collapsed(): boolean {
    return this.#saved.value.collapsed;
  }

  set collapsed(collapsed: boolean) {
    this.#saved.value = { ...this.#saved.value, collapsed };
  }

  /** The resource tree's width in px (wide screens). */
  get treeWidth(): number {
    return this.#saved.value.treeWidth;
  }

  set treeWidth(treeWidth: number) {
    this.#saved.value = { ...this.#saved.value, treeWidth };
  }

  /** The Context page's group tree width in px (wide screens). */
  get contextTreeWidth(): number {
    return this.#saved.value.contextTreeWidth ?? TREE_WIDTH.reset;
  }

  set contextTreeWidth(contextTreeWidth: number) {
    this.#saved.value = { ...this.#saved.value, contextTreeWidth };
  }

  /** Whether a person last chose "Just this group" on the Context page (off by default: a group shows everything under it). */
  contextJust(person: string | undefined): boolean {
    return person === undefined ? false : this.#saved.value.contextJust?.[person] ?? false;
  }

  setContextJust(person: string | undefined, just: boolean): void {
    if (person === undefined) { return; }
    this.#saved.value = { ...this.#saved.value, contextJust: { ...this.#saved.value.contextJust, [person]: just } };
  }

  /** How wide a kind of chat side panel was set, in px (its default until it is dragged). */
  panelWidth(kind: string): number {
    return this.#saved.value.panelWidths?.[kind] ?? PANEL_WIDTH.reset;
  }

  /** Set how wide a kind of chat side panel is, kept to at least its least; the others keep theirs. */
  setPanelWidth(kind: string, width: number): void {
    const panelWidths = { ...this.#saved.value.panelWidths, [kind]: clampWidth(width, PANEL_WIDTH.min, Number.MAX_SAFE_INTEGER) };
    this.#saved.value = { ...this.#saved.value, panelWidths };
  }

  /**
   * "Group fn calls" as this device had it (on by default). Replaced by the person's Detail level (`chat-settings.ts`):
   * nothing draws by it now; the chat's view preferences read it once to pick the nearest level (`detailFrom`).
   */
  get groupRuns(): boolean {
    return this.#saved.value.groupRuns;
  }

  set groupRuns(groupRuns: boolean) {
    this.#saved.value = { ...this.#saved.value, groupRuns };
  }

  /** Whether the chat list is hidden (wide screens: the chat takes its column until it is shown again). */
  get chatListHidden(): boolean {
    return this.#saved.value.chatListHidden ?? false;
  }

  set chatListHidden(chatListHidden: boolean) {
    this.#saved.value = { ...this.#saved.value, chatListHidden };
  }

  /** Whether the chat list groups its chats under their folders (on by default). */
  get groupChats(): boolean {
    return this.#saved.value.chatsUngrouped !== true;
  }

  set groupChats(group: boolean) {
    this.#saved.value = { ...this.#saved.value, chatsUngrouped: !group };
  }

  /** Whether a chat list folder is folded to its heading (open until folded). */
  folderClosed(name: string): boolean {
    return this.#saved.value.closedFolders?.includes(name) ?? false;
  }

  /** Fold a chat list folder, or open it. */
  setFolderClosed(name: string, closed: boolean): void {
    const others = (this.#saved.value.closedFolders ?? []).filter((n) => n !== name);
    this.#saved.value = { ...this.#saved.value, closedFolders: closed ? [...others, name] : others };
  }

  toggleSidebar(): void {
    this.collapsed = !this.collapsed;
  }
}
