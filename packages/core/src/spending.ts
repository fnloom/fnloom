/**
 * What was spent on models, read from one source, the model calls' recorded costs (every call of every chat, its
 * subagents, summaries and background work, the hub's own work too), so every total agrees: a chat's total in the
 * status bar and its breakdown, Admin's spend by provider, model, person and chat, and a person's own spending.
 * Who sees what is the hub option "Show people their own spending" (`SpendingVisibility`); admins see everything.
 */
import { z } from 'zod';
import { Timestamp, Usd } from './primitives.ts';

/** The hub option that says what people who aren't admins see of spending. */
export const SPENDING_VISIBILITY_OPTION = 'spendingVisibility';

/**
 * What people who aren't admins see of spending: `off` (no cost figures at all), `own` (what they spent: their chats'
 * totals, their spending page), `own-and-limits` (that, and the budgets that apply to them, with what is left).
 */
export const SpendingVisibility = z.enum(['off', 'own', 'own-and-limits']);
export type SpendingVisibility = z.infer<typeof SpendingVisibility>;

/** What a hub shows people when no admin chose: their own spend and their limits, as chats always showed. */
export const SPENDING_VISIBILITY_DEFAULT: SpendingVisibility = 'own-and-limits';

/** The setting in use, with who set it. */
export const SpendingVisibilityView = z.object({ value: SpendingVisibility, setBy: z.string().optional(), updatedAt: Timestamp.optional() });
export type SpendingVisibilityView = z.infer<typeof SpendingVisibilityView>;

/** A period spend is read over: today (since midnight on the hub), the last 7 days, the last 30 days, all time. */
export const SpendPeriod = z.enum(['today', 'week', 'month', 'all']);
export type SpendPeriod = z.infer<typeof SpendPeriod>;

/** What spend is grouped by. */
export const SpendBy = z.enum(['provider', 'model', 'person', 'chat']);
export type SpendBy = z.infer<typeof SpendBy>;

/** One group's spend: what it cost, its calls (and how many failed), its tokens, and its trend (cost per bucket, oldest first). */
export const SpendLine = z.object({
  key: z.string(),
  /** Its name for people (a person's name, a chat's title), when it isn't the key itself. */
  label: z.string().optional(),
  cost: Usd,
  calls: z.number().int().min(0),
  failed: z.number().int().min(0),
  tokens: z.number().int().min(0),
  trend: z.array(Usd),
});
export type SpendLine = z.infer<typeof SpendLine>;

/** Spend over a period, grouped: every line, the whole, and where each trend bucket starts. */
export const SpendReport = z.object({
  by: SpendBy,
  period: SpendPeriod,
  since: Timestamp.optional(),
  total: Usd,
  calls: z.number().int().min(0),
  lines: z.array(SpendLine),
  buckets: z.array(Timestamp),
});
export type SpendReport = z.infer<typeof SpendReport>;

/** Asking for spend by a grouping over a period; a person's own spending names no `by` beyond `chat` and `model`. */
export const SpendQuery = z.object({ by: SpendBy, period: SpendPeriod.default('month') });
export type SpendQuery = z.infer<typeof SpendQuery>;

/** One fn's share of a chat's cost (`tool-costs.ts`): what it cost, and whether that is scaled to actual or estimated. */
export const ChatToolCost = z.object({ fn: z.string(), cost: Usd, calls: z.number().int().min(0), estimated: z.boolean() });
export type ChatToolCost = z.infer<typeof ChatToolCost>;

/**
 * A chat's whole cost, as its status bar shows it: every model call of the chat, its subagents' chats, its summaries
 * and its background work, from the hub (never only what a window has loaded), so it only ever goes up. The breakdown
 * says what the total is made of; `retries` counts model calls that failed or were stopped.
 */
export const SessionCost = z.object({
  total: Usd,
  /** The chat's own model calls (its agent's and its fns'), its summaries and background work left out. */
  chat: Usd,
  /** Its subagents' chats, their summaries and background work left out. */
  subagents: Usd,
  /** Summaries of older messages, the chat's and its subagents'. */
  summaries: Usd,
  /** Work moved to the background, the chat's and its subagents'. `chat + subagents + summaries + background = total`. */
  background: Usd,
  /** The newest turn's cost, and the one before it (part of the total, not beside it). */
  thisTurn: Usd.optional(),
  lastTurn: Usd.optional(),
  calls: z.number().int().min(0),
  retries: z.number().int().min(0),
  /** What each fn cost the chat (its args, its definition while loaded, its results while carried), costliest first. */
  byTool: z.array(ChatToolCost),
  /**
   * The rest of the total, beside the fns: the system prompt, the conversation, reasoning and answer text of the calls
   * split by part, and the calls not split (summaries, the hub's own work). Fns and these add up to `total`.
   */
  rest: z.object({ system: Usd, history: Usd, reasoning: Usd, text: Usd, unsplit: Usd }),
  /** Hidden: the hub doesn't show this person spending (`SpendingVisibility` `off`); every figure is 0. */
  hidden: z.boolean().optional(),
  /** The hub shows this person their spend but not their limits (`own`): the budget bar and list stay hidden. */
  limitsHidden: z.boolean().optional(),
});
export type SessionCost = z.infer<typeof SessionCost>;

/**
 * The instant a day starts in a zone: midnight there (on a day a daylight saving change skips midnight, the first
 * moment of the day). An unknown zone is UTC.
 */
export function dayStartIn(now: number, timeZone: string): number {
  let format: Intl.DateTimeFormat;
  try {
    format = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  } catch {
    return now - (now % 86_400_000);
  }
  // the zone's offset at a moment: its wall clock read as UTC, less the moment
  const offset = (at: number): number => {
    const parts = Object.fromEntries(format.formatToParts(new Date(at)).map((p) => [p.type, p.value]));
    const wall = Date.UTC(Number(parts['year']), Number(parts['month']) - 1, Number(parts['day']), Number(parts['hour']), Number(parts['minute']), Number(parts['second']));
    return wall - Math.floor(at / 1_000) * 1_000;
  };
  const wallNow = now + offset(now);
  const midnight = wallNow - (((wallNow % 86_400_000) + 86_400_000) % 86_400_000);
  // midnight's own offset may differ from now's (a change earlier today): settle it
  const first = midnight - offset(midnight - offset(now));
  const second = midnight - offset(first);
  // a skipped midnight has no instant: `second` then reads as the day before, and `first` is the change itself
  return second + offset(second) === midnight ? second : first;
}

/**
 * Where a period starts, at `now`: midnight in `timeZone` for today (the viewer's, else UTC); `week` and `month` are
 * rolling, the last 7 and 30 days to `now` (the UI says "Last 7 days" and "Last 30 days"); undefined for all time.
 */
export function periodStart(period: SpendPeriod, now: number, timeZone = 'UTC'): number | undefined {
  const day = 24 * 60 * 60 * 1_000;
  switch (period) {
    case 'today': return dayStartIn(now, timeZone);
    case 'week': return now - 7 * day;
    case 'month': return now - 30 * day;
    case 'all': return undefined;
  }
}
