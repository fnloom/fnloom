/**
 * The Context page's group-first layout and its insight tabs, as plain functions: which tabs show for every group and
 * for one group (by the person's level and what extensions add), the "Just this group" scope, a context trace as a
 * tree, CSV of the rows behind a chart, and the words and numbers each tab shows.
 */
import { formatCost, type ContextGroupView, type ContextScopeQuery, type ContextTrace, type CostSlice, type TraceHit, type TraceNode } from '@fnloom/core';
import type { IconName } from '../../ui/index.ts';

/** Every tab the Context page has, in order. */
export const CONTEXT_PAGE_TABS = ['items', 'settings', 'search', 'sources', 'contributors', 'review', 'costs', 'activity'] as const;
export type ContextPageTab = (typeof CONTEXT_PAGE_TABS)[number] | `ext-${string}`;

/** A tab as the bar shows it. */
export interface PageTab {
  readonly value: ContextPageTab;
  readonly label: string;
  readonly icon: IconName;
  readonly count?: number;
}

/** What decides which tabs show. */
export interface TabRules {
  /** The group chosen; undefined for Every group. */
  readonly group: Pick<ContextGroupView, 'level'> | undefined;
  readonly admin: boolean;
  /** Whether an extension adds a Contributors tab (the enterprise edition); the open app shows what it would hold. */
  readonly contributors: 'extension' | 'placeholder';
  readonly reviewCount?: number;
}

/**
 * The tabs for a group, or for every group: a tab the person lacks the level for is hidden, never shown
 * disabled.
 *
 * - One group: Items; Settings (managers); Search; Sources; Contributors (managers); Review; Costs (managers); Activity.
 * - Every group: Items, Search, Review, Costs (admins), Contributors (admins), and All sources (read only).
 */
export function visibleTabs(rules: TabRules): PageTab[] {
  const manages = rules.admin || rules.group?.level === 'manage';
  const review: PageTab = { value: 'review', label: 'Review', icon: 'check', ...(rules.reviewCount === undefined ? {} : { count: rules.reviewCount }) };
  if (rules.group === undefined) {
    return [
      { value: 'items', label: 'Items', icon: 'book' },
      { value: 'search', label: 'Search', icon: 'search' },
      review,
      ...(rules.admin ? [{ value: 'costs', label: 'Costs', icon: 'chart' } as const] : []),
      ...(rules.admin ? [{ value: 'contributors', label: 'Contributors', icon: 'users' } as const] : []),
      { value: 'sources', label: 'All sources', icon: 'folder' },
    ];
  }
  return [
    { value: 'items', label: 'Items', icon: 'book' },
    ...(manages ? [{ value: 'settings', label: 'Settings', icon: 'settings' } as const] : []),
    { value: 'search', label: 'Search', icon: 'search' },
    { value: 'sources', label: 'Sources', icon: 'folder' },
    ...(manages ? [{ value: 'contributors', label: 'Contributors', icon: 'users' } as const] : []),
    review,
    ...(manages ? [{ value: 'costs', label: 'Costs', icon: 'chart' } as const] : []),
    { value: 'activity', label: 'Activity', icon: 'clock' },
  ];
}

/** The tab shown: the one asked for when it is visible, else Items. */
export function shownTab(asked: string, tabs: readonly PageTab[]): ContextPageTab {
  return tabs.find((tab) => tab.value === asked)?.value ?? 'items';
}

/** The scope a tab reads: the group (and those under it unless "just this group"), or every group. */
export function scopeOf(group: string, just: boolean): ContextScopeQuery {
  return group === '' ? {} : { group, ...(just ? { justThisGroup: true } : {}) };
}

/** A group and every group under it, from the tree the person sees. */
export function subtree(group: string, groups: ReadonlyArray<Pick<ContextGroupView, 'id' | 'parent'>>): string[] {
  const out = [group];
  for (let at = 0; at < out.length; at++) {
    for (const one of groups) { if (one.parent === out[at] && !out.includes(one.id)) { out.push(one.id); } }
  }
  return out;
}

// ─── Traces as a tree ───

/** A crawl node with the nodes it led to. */
export interface TraceBranch {
  readonly node: TraceNode;
  readonly children: readonly TraceBranch[];
}

/** A crawl's nodes as a tree: each start, with what it imported and the links it was asked about, level by level. */
export function traceTree(nodes: readonly TraceNode[]): TraceBranch[] {
  const roots = nodes.filter((node) => node.from === undefined);
  const childrenOf = (name: string, depth: number, seen: ReadonlySet<string>): TraceBranch[] => nodes
    .filter((node) => node.from === name && node.depth >= depth && !seen.has(node.id))
    .map((node) => ({ node, children: node.loaded ? childrenOf(node.name, node.depth, new Set([...seen, node.id])) : [] }));
  return roots.map((node) => ({ node, children: childrenOf(node.name, node.depth, new Set([node.id])) }));
}

/** How a node was reached, in words. */
export function viaText(node: Pick<TraceNode, 'via' | 'choice'>): string {
  switch (node.via) {
    case 'start': return 'start';
    case 'import': return 'import';
    case 'choice': return node.choice === undefined ? 'choice' : `choice "${node.choice}"`;
  }
}

/** Why a node was not loaded, in words. */
export const SKIP_WORDS = {
  'declined': 'declined', 'max-tokens': 'over the token budget', 'max-decisions': 'out of questions', 'max-depth': 'past the last level', 'unavailable': 'not available to this person',
  'failed': 'the decision call failed',
} as const;

/** A node's verdict line: yes or no with the probability against the threshold. */
export function verdictText(node: Pick<TraceNode, 'probability' | 'threshold'>): string | undefined {
  if (node.probability === undefined) { return undefined; }
  const yes = node.probability >= (node.threshold ?? 0.5);
  return `${yes ? 'yes' : 'no'} ${node.probability.toFixed(2)}${node.threshold === undefined ? '' : ` (needs ${node.threshold.toFixed(2)})`}`;
}

/** A hit's scores in one line. */
export function hitScores(hit: TraceHit): string {
  const parts: string[] = [];
  if (hit.hit.rank !== undefined) { parts.push(`rank ${hit.hit.rank.toFixed(2)}`); }
  const words = hit.hit.scores?.words?.score;
  if (words !== undefined) { parts.push(`words ${words.toFixed(1)}`); }
  if (hit.hit.similarity !== undefined) { parts.push(`meaning ${hit.hit.similarity.toFixed(2)}`); }
  const decision = hit.hit.decision;
  if (decision?.by === 'decision') { parts.push(`judge yes ${decision.probability.toFixed(2)}`); }
  if (decision?.by === 'llm') { parts.push('kept by the LLM'); }
  return parts.join(' · ');
}

/** A trace's head line: its parts' times, cost and the tokens it would load. */
export function traceSummary(trace: Pick<ContextTrace, 'search' | 'crawl' | 'cost' | 'tokens' | 'ms'>): string {
  const parts: string[] = [];
  if (trace.search !== undefined) { parts.push(`search ${duration(trace.search.ms)}`); }
  if (trace.crawl !== undefined) { parts.push(`crawl ${duration(trace.crawl.ms)}`); }
  parts.push(money(trace.cost));
  parts.push(`${trace.tokens.toLocaleString('en-US')} tokens loaded`);
  return parts.join(' · ');
}

/** How a crawl stopped, in words. */
export const STOP_WORDS = { 'complete': 'nothing left to follow', 'max-depth': 'reached the last level', 'max-decisions': 'out of questions', 'max-tokens': 'the token budget is full', 'failed': 'a decision call failed' } as const;

// ─── Numbers ───

/** A cost in dollars, the one way every place writes them (`formatCost`). */
export function money(usd: number): string {
  return formatCost(usd);
}

/** A time in ms, in words. */
export function duration(ms: number): string {
  if (ms < 1000) { return `${String(Math.round(ms))} ms`; }
  if (ms < 60_000) { return `${(ms / 1000).toFixed(1)} s`; }
  return `${(ms / 60_000).toFixed(1)} min`;
}

/** The change from one window to the next, in words ("up 12%"). */
export function changeText(now: number, before: number): string {
  if (before <= 0) { return now <= 0 ? 'no spend either time' : 'nothing the window before'; }
  const change = (now - before) / before;
  if (Math.abs(change) < 0.005) { return 'the same as the window before'; }
  return `${change > 0 ? 'up' : 'down'} ${String(Math.round(Math.abs(change) * 100))}% on the window before`;
}

// ─── CSV ───

/** One CSV cell, quoted when it must be. */
function cell(value: string | number): string {
  const text = String(value);
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** Rows as CSV with a header line. */
export function csv(header: readonly string[], rows: ReadonlyArray<ReadonlyArray<string | number>>): string {
  return [header, ...rows].map((row) => row.map(cell).join(',')).join('\n') + '\n';
}

/** A breakdown's slices as CSV. */
export function slicesCsv(name: string, slices: readonly CostSlice[]): string {
  return csv([name, 'cost', 'calls', 'tokens', 'computer ms'], slices.map((slice) => [slice.label, slice.cost.toFixed(6), slice.calls, Math.round(slice.tokens), Math.round(slice.computeMs)]));
}

/** Save text as a file from the browser. */
export function download(name: string, text: string, type = 'text/csv'): void {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
}
