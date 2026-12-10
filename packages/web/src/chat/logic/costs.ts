/**
 * What a run cost, as its row shows it: what its own model calls (and its callees') cost, plus, for a fn an agent
 * called, its share of the agent's model calls (`Run.toolCost`: its args, and its result in every later call that
 * carried it), so a tool row shows what the tool cost instead of "$0". A share found without reported usage is marked
 * "~" (estimated). Pure, so it is tested alone.
 */
import type { Run, RunToolCost } from '@fnloom/core';
import { formatCost, formatTokens } from './format.ts';

/** A run's cost as a row shows it: the figure, whether it is estimated, and the words of its tooltip. */
export interface RunCostLine {
  readonly text: string;
  readonly estimated: boolean;
  readonly title: string;
  /** The whole figure, in dollars. */
  readonly usd: number;
}

/** A fn's share in words: "its args and its result in 3 later model calls: in 12.4k, out 40 tokens, scaled to actual". */
export function shareWords(cost: RunToolCost): string {
  const carried = cost.calls === 0 ? 'its args' : `its args and its result in ${String(cost.calls)} later model call${cost.calls === 1 ? '' : 's'}`;
  const input = cost.inputTokens + cost.cachedTokens;
  const how = cost.method === 'estimated' ? 'estimated' : 'scaled to actual';
  return `${carried}: ${formatCost(cost.cost)} (in ${formatTokens(Math.round(input))}${cost.cachedTokens > 0 ? `, ${formatTokens(Math.round(cost.cachedTokens))} cached` : ''}, out ${formatTokens(Math.round(cost.outputTokens))} tokens, ${how})`;
}

/**
 * A run's cost line: its own model calls with its callees' (`totalCost`) plus its share as a tool (`toolCost`), "~"
 * when that share is estimated; `of` (the turn's or chat's whole cost) adds its share of it to the tooltip. Undefined
 * for a run that truly cost nothing.
 */
export function runCostLine(run: Pick<Run, 'cost' | 'totalCost'> & { readonly toolCost?: RunToolCost | undefined }, of?: number): RunCostLine | undefined {
  const share = run.toolCost;
  const usd = run.totalCost + (share?.cost ?? 0);
  if (usd <= 0 && share === undefined) { return undefined; }
  const estimated = share?.method === 'estimated';
  const parts: string[] = [];
  if (run.totalCost > 0) { parts.push(run.totalCost === run.cost ? `Its model calls: ${formatCost(run.cost)}` : `Its model calls ${formatCost(run.cost)}, with everything it called ${formatCost(run.totalCost)}`); }
  if (share !== undefined) { parts.push(`As a tool, ${shareWords(share)}`); }
  if (of !== undefined && of > 0 && usd > 0) { parts.push(`${Math.round((usd / of) * 1000) / 10}% of the whole`); }
  return { text: `${estimated ? '~' : ''}${formatCost(usd)}`, estimated, title: parts.join('. '), usd };
}
