/**
 * The one way money is written, everywhere a cost shows (the status bar, the run tree, tool rows, pills, Admin tables,
 * breakdowns, the hub's own messages), so every place agrees: dollars to at most four decimal places, at least two from
 * the cents up ("$0.70", "$0.0123", "$12.3456", "$1,240.00"), and a cost too small for four places as "<$0.0001",
 * never "$0". Only nothing at all is "$0".
 */

/** The smallest amount written with digits; anything above zero and below it is "<$0.0001". */
export const SMALLEST_COST = 0.0001;

/** An amount rounded to four decimal places, without the float noise of `x * 10000` (0.00235 rounds up, to 0.0024). */
function toTenThousandths(usd: number): number {
  return Math.round(Number((usd * 10_000).toPrecision(12)));
}

/** Dollars as people read them: "$0", "<$0.0001", "$0.0001", "$0.0024", "$0.70", "$12.3456", "$1,240.00". */
export function formatCost(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return '$0';
  const units = toTenThousandths(usd);
  if (units < 1) return `<$${String(SMALLEST_COST)}`;
  const whole = Math.floor(units / 10_000);
  // four places, trailing zeros dropped down to the cents
  const fraction = String(units % 10_000).padStart(4, '0').replace(/0+$/, '').padEnd(2, '0');
  return `$${whole.toLocaleString('en-US')}.${fraction}`;
}
