/**
 * Spending and tool usage as the panels show them: the period choices, sorting, a trend as a small line, and each tool
 * flag's fix in words. Pure, so it is tested alone.
 */
import { TOOL_COST_FIXES, type SpendLine, type SpendPeriod, type ToolCostFlag, type ToolUsageRow } from '@fnloom/core';
import type { SegmentOption } from '../../ui/types.ts';

/** The periods a spending panel offers. */
export const SPEND_PERIODS: readonly SegmentOption<SpendPeriod>[] = [
  { value: 'today', label: 'Today' }, { value: 'week', label: 'This week' }, { value: 'month', label: 'This month' }, { value: 'all', label: 'All time' },
];

/** What a spend table is sorted by, largest first. */
export type SpendSort = 'cost' | 'calls' | 'tokens' | 'failed';

/** Spend lines, largest first by `by` (ties by cost). */
export function sortSpend(lines: readonly SpendLine[], by: SpendSort): SpendLine[] {
  return [...lines].sort((a, b) => b[by] - a[by] || b.cost - a.cost);
}

/** A trend as the points of a polyline `width` × `height`, the largest at the top; flat at the bottom when all are 0. */
export function sparkline(values: readonly number[], width: number, height: number): string {
  if (values.length === 0) { return ''; }
  const most = Math.max(...values);
  const step = values.length === 1 ? 0 : width / (values.length - 1);
  return values.map((value, i) => `${(i * step).toFixed(1)},${(most <= 0 ? height : height - (value / most) * (height - 1)).toFixed(1)}`).join(' ');
}

/** What a tool usage table is sorted by, largest first. */
export type ToolSort = 'cost' | 'calls' | 'inputTokens' | 'outputTokens' | 'share';

/** Tool rows, largest first by `by`. */
export function sortTools(rows: readonly ToolUsageRow[], by: ToolSort): ToolUsageRow[] {
  return [...rows].sort((a, b) => b[by] - a[by] || b.cost - a.cost);
}

/** A flag in a few words. */
export const FLAG_WORDS: Record<ToolCostFlag, string> = { 'big-result': 'Large results', 'big-definition': 'Big definition', repeated: 'Called again with the same args' };

/** What usually fixes a flag. */
export function flagFix(flag: ToolCostFlag): string {
  return TOOL_COST_FIXES[flag];
}
