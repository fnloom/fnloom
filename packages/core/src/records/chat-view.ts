/**
 * How a person likes the chat drawn, kept for them on the hub (an actor setting), so it holds across their chats and
 * devices: which kinds of card start open or collapsed, how diffs show, and whether reasoning shows.
 */
import { z } from 'zod';
import { QualifiedName } from '../primitives.ts';

/** Whether a kind of card starts open or collapsed. */
export const CardFold = z.enum(['open', 'collapsed']);
export type CardFold = z.infer<typeof CardFold>;

/**
 * How diff cards (a file's change) start: `open` with their lines, `collapsed` to their header (file, +5 −0), or
 * `summary` as one line with no card around it.
 */
export const DiffShow = z.enum(['open', 'collapsed', 'summary']);
export type DiffShow = z.infer<typeof DiffShow>;

/** A person's chat view preferences. Each left out is the chat's default. */
export const ChatViewPrefs = z.object({
  /**
   * The last choice made per kind of card: `group` (a group of fn calls), `fn:<fn>` (one fn's call rows, with the result
   * cards they attach), `attachment:<name>` (a result card). A card the person toggles sets its kind.
   */
  cards: z.record(z.string().max(200), CardFold).optional(),
  /** How diff cards, and the call rows that made them, start. Unset: diffs collapsed to their one line, rows as other rows. */
  diffs: DiffShow.optional(),
  /** Leave the model's reasoning out of the chat. */
  hideReasoning: z.boolean().optional(),
  /** Show fn signatures as gin code rather than a list of args. */
  signatureCode: z.boolean().optional(),
  /**
   * "Waiting for review" banners the person dismissed: per system, what it waited on then (the chat capabilities'
   * `heldKey`). The banner stays down in every chat while the system waits on that same change, and shows again for a
   * new one.
   */
  heldDismissed: z.record(z.string().max(100), z.string().max(200)).optional(),
});
export type ChatViewPrefs = z.infer<typeof ChatViewPrefs>;

/** The actor setting a person's chat view preferences are kept under. */
export const CHAT_VIEW_SETTING = QualifiedName.parse('hub/chat_view');
