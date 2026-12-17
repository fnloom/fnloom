/**
 * The stack of open overlays (popovers, menus, sheets, dialogs). Escape closes only the top one, and a press outside
 * the top one closes only it when it asks for that, so a menu inside a dialog closes before the dialog does.
 *
 * Each open overlay has a level (`level`), one above the overlay on top when it opened, and is drawn by it (a
 * `z-index` from it), so the newest shows over the others whatever order their elements sit in on the page: a dialog
 * opened from inside a sheet shows over the sheet, and closing it leaves the sheet as it was.
 */

/** An open overlay. */
export interface Layer {
  /** Close it. */
  close(): void;
  /** The elements that count as inside it (its panel, and its anchor). A press on none of them is outside. */
  contains(target: Node): boolean;
  /** Close on a press outside it. */
  readonly dismissOnOutside: boolean;
}

/** The open overlays, newest last. */
export class LayerStack {
  readonly #layers: Layer[] = [];
  readonly #levels = new WeakMap<Layer, number>();

  /** Add an overlay on top, a level above the one on top before; returns the function that removes it. */
  push(layer: Layer): () => void {
    const below = this.top;
    this.#levels.set(layer, below === undefined ? 0 : this.level(below) + 1);
    this.#layers.push(layer);
    return () => {
      const at = this.#layers.indexOf(layer);
      if (at >= 0) { this.#layers.splice(at, 1); }
    };
  }

  /** The overlay on top, if any. */
  get top(): Layer | undefined {
    return this.#layers.at(-1);
  }

  /** How high an open overlay is drawn: 0 when nothing else was open, one above the top one otherwise; -1 when closed. */
  level(layer: Layer): number {
    return this.#layers.includes(layer) ? this.#levels.get(layer) ?? 0 : -1;
  }

  /** How many overlays are open. */
  get size(): number {
    return this.#layers.length;
  }

  /** Handle Escape: close the top overlay. Returns whether one was closed. */
  escape(): boolean {
    const top = this.top;
    if (top === undefined) { return false; }
    top.close();
    return true;
  }

  /** Handle a press: close the top overlay when the press is outside it and it asks for that. */
  press(target: Node): boolean {
    const top = this.top;
    if (top === undefined || !top.dismissOnOutside || top.contains(target)) { return false; }
    top.close();
    return true;
  }

  /** Listen on a document for Escape and presses. Returns the function that stops listening. */
  listen(doc: Document): () => void {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !event.defaultPrevented && this.escape()) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    const onPress = (event: PointerEvent): void => {
      if (event.target instanceof Node) { this.press(event.target); }
    };
    doc.addEventListener('keydown', onKey, true);
    doc.addEventListener('pointerdown', onPress, true);
    return () => {
      doc.removeEventListener('keydown', onKey, true);
      doc.removeEventListener('pointerdown', onPress, true);
    };
  }
}

/** The app's one stack, listening on the page's document from the first import in a browser. */
export const layers = new LayerStack();
if (typeof document !== 'undefined') { layers.listen(document); }
