/**
 * How many items one call takes. A decision model's answers cost nothing and don't run into each other, so its packs are
 * large; a model that writes its answers gets smaller ones, since a long list of answers is cut off or mixes items up
 * more easily. The sizes were chosen by measuring items whose right answers are known (`scripts/eval-packs.ts`).
 */
import type { EvalModel } from './models.ts';
import type { Item, Tokens } from './types.ts';

/** The most text items one text call answers: as right at 10 as at 160, past 40 only slower (3.5 s a call, 12 s at 160) and no cheaper. */
export const TEXT_PACK = 40;
/** The most pictures one vision call answers: as right up to 32, and 16 is only 2% cheaper than 8 but answers later. */
export const PICTURE_PACK = 8;
/** The most pictures one decision call judges: all right at 16, a third wrong at 32. */
export const DECIDE_PICTURES = 16;
/** The most questions one decision call takes, also when the model allows more: all right at 500, the first wrong ones at 1,000. */
export const DECIDE_QUESTIONS = 500;
/** The most tokens of items a text call reads: long sections are packed fewer to a call. */
export const TEXT_TOKENS = 24_000;
/** The part of a model's window a pack may fill; token counts here are estimates. */
const FILL = 0.75;
/** The window assumed of a model that doesn't say. */
const WINDOW = 32_000;
/** The most bytes a call may be: a system's message to the hub may be 4 MB (pictures go beside it). */
const MOST_BYTES = 3_000_000;
/** What a picture counts as, in tokens. */
export const PICTURE_TOKENS = 1_600;

/** About how many tokens text is: four letters to one, fewer where a sign is a word. */
export function tokensOf(text: string): number {
  // eslint-disable-next-line no-control-regex
  const wide = text.replace(/[\x00-ɏ]/g, '').length;
  return Math.ceil((text.length - wide) / 4 + wide / 1.4);
}

/** What one item takes in a call: its content and what is around it. */
export function itemTokens(item: Item): number {
  return tokensOf(item.text) + 12 + (item.picture === undefined ? 0 : PICTURE_TOKENS);
}

/** The limits of one pack. */
export interface PackSize { readonly items: number; readonly tokens: number; readonly bytes: number }

/** How big a decision pack may be: every limit of the model's, whichever comes first. */
export function decidePack(model: EvalModel, fields: number, pictures: boolean): PackSize {
  const questions = Math.max(1, Math.floor(Math.min(model.maxQuestions ?? DECIDE_QUESTIONS, DECIDE_QUESTIONS) / Math.max(1, fields)));
  return { items: pictures ? Math.min(DECIDE_PICTURES, questions) : questions, tokens: Math.floor((model.window || WINDOW) * FILL), bytes: Math.min(MOST_BYTES, Math.floor((model.maxRequestBytes ?? MOST_BYTES) * 0.9)) };
}

/** How big a pack may be for a model that writes its answers. */
export function writtenPack(model: EvalModel, pictures: boolean): PackSize {
  return { items: pictures ? PICTURE_PACK : TEXT_PACK, tokens: Math.min(TEXT_TOKENS, Math.floor((model.window || WINDOW) * 0.5)), bytes: MOST_BYTES };
}

/**
 * Items in packs, in order. `head` is what every call holds beside its items, `each` what a question about an item
 * adds, in tokens and bytes. An item too large for a pack of its own still gets one: the model says so then.
 */
export function packed(items: readonly Item[], size: PackSize, head: Tokens['input'], each: number): Item[][] {
  const packs: Item[][] = [];
  let pack: Item[] = [];
  let tokens = head;
  let bytes = head * 4;
  for (const item of items) {
    const [adds, weighs] = [itemTokens(item) + each, Buffer.byteLength(item.text) + each * 4 + 40];
    if (pack.length > 0 && (pack.length >= size.items || tokens + adds > size.tokens || bytes + weighs > size.bytes)) {
      packs.push(pack);
      [pack, tokens, bytes] = [[], head, head * 4];
    }
    pack.push(item);
    tokens += adds;
    bytes += weighs;
  }
  if (pack.length > 0) { packs.push(pack); }
  return packs;
}
