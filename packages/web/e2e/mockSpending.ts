/**
 * The mock hub's spending: a chat's whole cost with its breakdown (its subagents, summaries, retries and costliest
 * tools), spend by provider, model, person and chat with trends, tool usage with flags, and the setting for what people
 * see, all fixed figures so the screens show the same thing every run.
 */
import { overThreshold, RunId, type RequestEstimate, type RequestWarning, type SessionCost, type SpendBy, type SpendingVisibility, type SpendPeriod, type SpendReport, type ToolUsageReport } from '@fnloom/core';

/** A chat's whole cost, as the status bar shows it (the subagents' work is most of it, as on 2026-12-08). */
export function mockSessionCost(): SessionCost {
  return {
    total: 5.6342, chat: 1.21, subagents: 3.9715, summaries: 0.3327, background: 0.12, thisTurn: 0.7036, lastTurn: 0.2604, calls: 66, retries: 3,
    rest: { system: 0.81, history: 2.21, reasoning: 0.6, text: 0.19, unsplit: 0.32946 },
    byTool: [
      { fn: 'fs/read', cost: 0.9123, calls: 14, estimated: false }, { fn: 'fs/grep', cost: 0.4419, calls: 22, estimated: false },
      { fn: 'hub/ctx_search', cost: 0.1384, calls: 3, estimated: false }, { fn: 'fs/bash', cost: 0.0021, calls: 2, estimated: true }, { fn: 'fs/list', cost: 0.00004, calls: 1, estimated: false },
    ],
  };
}

const NAMES: Record<SpendBy, readonly [string, string, string?][]> = {
  provider: [['anthropic', 'anthropic'], ['openrouter', 'openrouter'], ['openai', 'openai']],
  model: [['claude-opus-5-5', 'claude-opus-5-5'], ['claude-sonnet-5-5', 'claude-sonnet-5-5'], ['~deepseek/deepseek-flash-latest', '~deepseek/deepseek-flash-latest']],
  person: [['act_ada', 'Ada'], ['act_bo', 'Bo'], ['act_hub', 'The hub']],
  chat: [['ses_plan', 'Plan the fixes'], ['ses_research', 'Research: subagents'], ['ses_trip', 'Trip ideas']],
};

/** Spend by a grouping over a period: three groups, the first the costliest, a trend each. */
export function mockSpendReport(by: SpendBy, period: SpendPeriod, now: number): SpendReport {
  const scale = { today: 0.05, week: 0.3, month: 1, all: 2.4 }[period];
  const buckets = period === 'today' ? 8 : period === 'week' ? 7 : period === 'month' ? 30 : 12;
  const shape = (seed: number): number[] => Array.from({ length: buckets }, (_, i) => Math.max(0, Math.round((Math.sin(i / 2 + seed) + 1.2) * 100 * scale) / 1000));
  const lines = NAMES[by].map(([key, label], index) => {
    const trend = shape(index * 1.7).map((value) => value / (index + 1));
    return {
      key, ...(label === key ? {} : { label }), cost: trend.reduce((a, b) => a + b, 0), calls: Math.round((80 - index * 25) * scale) + 1, failed: index === 0 ? Math.round(6 * scale) : 0,
      tokens: Math.round((2_400_000 - index * 700_000) * scale), trend,
    };
  });
  return {
    by, period, total: lines.reduce((sum, line) => sum + line.cost, 0), calls: lines.reduce((sum, line) => sum + line.calls, 0), lines,
    buckets: Array.from({ length: buckets }, (_, i) => now - (buckets - i) * 24 * 60 * 60 * 1_000),
  };
}

/** Tool usage: a large-result reader, a big-definition search, a repeated grep. */
export function mockToolUsage(now: number): ToolUsageReport {
  return {
    total: 7.3, other: { system: 0.82, history: 1.94, reasoning: 0.61, text: 0.28 },
    rows: [
      { fn: 'fs/read', calls: 48, inputTokens: 1_820_000, outputTokens: 2_100, cachedTokens: 640_000, definitionCost: 0.04, argsCost: 0.03, resultCost: 2.08, resultReads: 312, cost: 2.15, share: 0.2945, estimated: false, definitionTokens: 260, largestResult: 38_400, flags: ['big-result'] },
      { fn: 'fs/grep', calls: 71, inputTokens: 610_000, outputTokens: 4_300, cachedTokens: 90_000, definitionCost: 0.05, argsCost: 0.06, resultCost: 0.71, resultReads: 280, cost: 0.82, share: 0.1123, estimated: false, definitionTokens: 310, largestResult: 9_800, flags: ['big-result', 'repeated'] },
      { fn: 'hub/ctx_search', calls: 6, inputTokens: 380_000, outputTokens: 400, cachedTokens: 300_000, definitionCost: 0.52, argsCost: 0.004, resultCost: 0.06, resultReads: 14, cost: 0.584, share: 0.08, estimated: false, definitionTokens: 1_480, largestResult: 2_200, flags: ['big-definition'] },
      { fn: 'fs/bash', calls: 4, inputTokens: 9_000, outputTokens: 600, cachedTokens: 0, definitionCost: 0.03, argsCost: 0.009, resultCost: 0.0161, resultReads: 9, cost: 0.0551, share: 0.0075, estimated: true, definitionTokens: 420, largestResult: 1_100, flags: [] },
    ],
    biggest: [
      { fn: 'fs/read', tokens: 38_400, cost: 0.1152, run: RunId.parse('run_read1'), agentRun: RunId.parse('run_agent'), at: now - 3_600_000 },
      { fn: 'fs/grep', tokens: 9_800, cost: 0.0294, run: RunId.parse('run_grep1'), agentRun: RunId.parse('run_agent'), at: now - 7_200_000 },
    ],
  };
}

/** The setting, kept while the mock runs. */
export const spendingState: { visibility: SpendingVisibility; warning: RequestWarning } = { visibility: 'own-and-limits', warning: {} };

/**
 * A draft's estimate on the mock hub: a long chat on claude-opus-5-5 ($5 / $25 / $0.50 cached per million) whose last
 * request, 3 minutes ago, read 180,000 tokens from its cache; about $0.13 for a short draft.
 */
export function mockRequestEstimate(text: string, attachments: number, now: number): RequestEstimate {
  const threshold = spendingState.warning.threshold;
  if (threshold === undefined) { return { warn: false }; }
  const input = 182_400 + Math.ceil(text.length / 4) + attachments * 1_000;
  const cached = 180_000;
  const output = 1_200;
  const cost = ((input - cached) * 5 + cached * 0.5 + output * 25) / 1_000_000;
  return { warn: overThreshold(cost, threshold), threshold, estimate: { cost, model: 'claude-opus-5-5', input, cached, output, cache: 'warm', lastAt: now - 3 * 60_000, cacheMinutes: 5 } };
}
