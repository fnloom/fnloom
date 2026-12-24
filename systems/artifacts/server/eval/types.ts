/**
 * What an eval is made of: the items it looks at (cells, rows, sections, slides, pages), the questions asked about
 * each, and the step that answers a pack of items. The engine (`engine.ts`) owns everything around the step: packs,
 * retries, the cost limit, stopping and what is remembered, so another way to answer an item is one more step.
 */

/** One answer an item may be given, with what it means when its name alone doesn't say. */
export interface Option { readonly value: string; readonly means?: string }

/** One question asked about every item. */
export interface Field {
  /** What its answers are kept under. */
  readonly name: string;
  /** What this one asks, beside the instructions all of them share. */
  readonly asks?: string;
  /** The answers there are; without them the answer is free text. */
  readonly options?: readonly Option[];
  /** The answer is a place on these levels, lowest first, as a number from 0 to 100. */
  readonly levels?: readonly string[];
}

/** A picture an item is, made only once it is sent. */
export interface ItemPicture { readonly mime: string; bytes(): Promise<Uint8Array> }

/** One thing looked at. */
export interface Item {
  /** What it is called in results: B2, 5, "Results > Q3". */
  readonly at: string;
  /** Its content as text; for a picture, what it is a picture of. */
  readonly text: string;
  readonly picture?: ItemPicture;
  /** What tells its content apart from others': the same key is the same question, asked once. */
  readonly key: string;
}

/** The answers to one item, by field name. */
export interface Answer {
  readonly values: Readonly<Record<string, string | number>>;
  /** How sure the model was of each answer, 0 to 1, when it says so. */
  readonly sure?: Readonly<Record<string, number>>;
  /** Not kept for the next time (it was looked up, or making it changed something). */
  readonly fresh?: true;
  /** What was done to answer it. */
  readonly calls?: readonly ItemCall[];
}

/** A fn called to answer an item, how often, and how many of those calls failed. */
export interface ItemCall { readonly fn: string; readonly count: number; readonly failed: number }

/** Why an item has no answer. */
export interface Unanswered {
  readonly why: string;
  /** Asking again could do something twice, so it isn't asked again. */
  readonly final?: true;
  /** Nobody answered an approval it needs, so the items after it would only pile up more: no more are started. */
  readonly halt?: true;
  readonly calls?: readonly ItemCall[];
}

/** What a step made of a pack. An item in neither map is one the model left out. */
export interface Packed {
  readonly answers: ReadonlyMap<Item, Answer>;
  readonly unanswered: ReadonlyMap<Item, Unanswered>;
  /** What it cost, in US dollars. */
  readonly cost: number;
}

/** Tokens some calls take. */
export interface Tokens { readonly input: number; readonly output: number }

/** A way to answer items: a packed decision, text or picture call. */
export interface Step {
  /** Packs of these items, each what one call takes. */
  packs(items: readonly Item[]): Item[][];
  /** The tokens one pack should take. */
  tokens(items: readonly Item[]): Tokens;
  /** What one pack should cost in US dollars, or undefined when the model has no known price. */
  cost(items: readonly Item[]): number | undefined;
  answer(items: readonly Item[], signal: AbortSignal): Promise<Packed>;
}

/** Everything an eval asks. */
export interface Asked {
  readonly instructions: string;
  readonly fields: readonly Field[];
  /** What the items are, for the model: "row of a sheet", "slide". */
  readonly what: string;
  /** A ranking: the highest are listed first, this many. */
  readonly top?: number;
}
