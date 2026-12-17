/**
 * A bottom sheet's sizes and how a drag on its handle moves between them (`UiSheet`): it opens part of the way up
 * (`half`), a drag up takes it to the whole screen (`full`), and a drag down shrinks it from full, or closes it.
 * Pure, so it is tested alone.
 */

/** Where a sheet rests. */
export type SheetSize = 'half' | 'full';

/** How far (px) a drag must go to change where the sheet rests: a small share of the screen, never under a thumb's twitch. */
export function sheetThreshold(viewport: number): number {
  return Math.max(56, Math.round(viewport * 0.12));
}

/**
 * Where a sheet resting at `size` goes after a drag of `dy` px (down is positive) on a screen `viewport` px tall:
 * up past the threshold is full; down past it closes a half sheet, and shrinks a full one to half (or closes it when
 * dragged most of the way down); anything shorter springs back.
 */
export function sheetAfterDrag(size: SheetSize, dy: number, viewport: number): SheetSize | 'closed' {
  const threshold = sheetThreshold(viewport);
  if (dy <= -threshold) { return 'full'; }
  if (dy < threshold) { return size; }
  if (size === 'half') { return 'closed'; }
  return dy >= viewport * 0.5 ? 'closed' : 'half';
}

/** The browser's `CloseWatcher` (Android's Back closes the newest one), where it has one. */
interface CloseWatcherLike {
  onclose: (() => void) | null;
  destroy(): void;
}
type CloseWatcherClass = new () => CloseWatcherLike;
/** A constructor found on the global object is taken as the browser's `CloseWatcher`. */
function isWatcherClass(value: unknown): value is CloseWatcherClass {
  return typeof value === 'function';
}

/**
 * Close on the device's Back (Android's back button or gesture) while open: a `CloseWatcher`, where the browser has
 * one. Returns the function that stops watching; a no-op where there is none (iOS has no Back to press).
 */
export function watchBack(onBack: () => void, scope: object = globalThis): () => void {
  const Watcher: unknown = Reflect.get(scope, 'CloseWatcher');
  if (!isWatcherClass(Watcher)) { return () => undefined; }
  let watcher: CloseWatcherLike | undefined;
  try {
    watcher = new Watcher();
  } catch {
    return () => undefined;
  }
  watcher.onclose = () => { watcher = undefined; onBack(); };
  return () => { watcher?.destroy(); watcher = undefined; };
}
