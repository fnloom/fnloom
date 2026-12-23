/**
 * What was made lately, kept in memory by a key made from everything it is made from, so opening the same document
 * again (or its next page) takes no work. The least recently used go first once it holds more than it may; asking for
 * something while it is being made waits for that one; a failure is not kept.
 */
export class Recent<T> {
  readonly #kept = new Map<string, { readonly value: Promise<T>; weight: number }>();
  readonly #weigh: (value: T) => number;
  readonly #most: number;
  #weight = 0;

  /** `weigh` says how much room a value takes; `most` how much there is. */
  constructor(most: number, weigh: (value: T) => number) {
    this.#most = most;
    this.#weigh = weigh;
  }

  /** The value kept for a key, else the one `make` makes. */
  get(key: string, make: () => Promise<T>): Promise<T> {
    const had = this.#kept.get(key);
    if (had !== undefined) {
      // used now: it goes last
      this.#kept.delete(key);
      this.#kept.set(key, had);
      return had.value;
    }
    const entry = { value: make(), weight: 0 };
    this.#kept.set(key, entry);
    entry.value.then((value) => {
      if (this.#kept.get(key) !== entry) { return; }
      entry.weight = this.#weigh(value);
      this.#weight += entry.weight;
      this.#trim();
    }, () => { if (this.#kept.get(key) === entry) { this.#kept.delete(key); } });
    return entry.value;
  }

  #trim(): void {
    for (const [key, entry] of this.#kept) {
      if (this.#weight <= this.#most) { return; }
      this.#kept.delete(key);
      this.#weight -= entry.weight;
    }
  }
}
