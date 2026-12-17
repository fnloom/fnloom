/**
 * The before/after slider's rules (`UiImageCompare`): where the divider sits, as a percent of the width from the left
 * (everything left of it shows the before picture), moved by a drag or by the keyboard. Pure, so it is tested alone.
 */

/** How far one arrow key moves the divider, and one Page Up / Page Down (percent). */
export const COMPARE_STEP = 5;
export const COMPARE_PAGE = 25;

/** A percent kept between 0 and 100. */
export function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 50;
  return Math.min(100, Math.max(0, value));
}

/**
 * Where a key moves the divider from `value`, or undefined for a key it doesn't take: the arrows by a step (left and
 * down toward the before side), Page Up / Page Down by a page, Home and End to either side. Shift makes an arrow a page.
 */
export function compareKey(value: number, key: string, shift = false): number | undefined {
  const step = shift ? COMPARE_PAGE : COMPARE_STEP;
  switch (key) {
    case 'ArrowLeft': case 'ArrowDown': return clampPercent(value - step);
    case 'ArrowRight': case 'ArrowUp': return clampPercent(value + step);
    case 'PageDown': return clampPercent(value - COMPARE_PAGE);
    case 'PageUp': return clampPercent(value + COMPARE_PAGE);
    case 'Home': return 0;
    case 'End': return 100;
    default: return undefined;
  }
}

/** The divider under a pointer at `x` over a box from `left`, `width` wide (percent, kept inside the box). */
export function compareAt(x: number, left: number, width: number): number {
  if (width <= 0) return 50;
  return clampPercent(((x - left) / width) * 100);
}
