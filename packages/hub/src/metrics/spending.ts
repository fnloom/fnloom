/**
 * Spending, read from the model calls' recorded costs (`modelCalls`), the one source every total comes from so they
 * agree: a chat's whole cost for its status bar (its own calls, its subagents' chats, its summaries, its background
 * work), Admin's spend by provider, model, person and chat with a trend, a person's own spending, and cost by tool
 * (`toolCostShares`, `core/tool-costs.ts`). The hub option "Show people their own spending" says what people who
 * aren't admins see.
 */
import {
  ActorId, BIG_DEFINITION_TOKENS, BIG_RESULT_TOKENS, periodStart, SessionId, SPENDING_VISIBILITY_DEFAULT, SPENDING_VISIBILITY_OPTION,
  type BigResult, type ChatToolCost, type ModelCall, type SessionCost, type SpendBy, type SpendLine, type SpendPeriod,
  type SpendReport, type SpendingVisibility, type SpendingVisibilityView, type ToolCostFlag, type ToolCostShare, type ToolUsageQuery, type ToolUsageReport,
  type ToolUsageRow, type TurnId, type Usd, type LedgerEntry,
} from '@fnloom/core';
import { selectOf, type HubStore, type Where } from '../store/index.ts';
import { subagentTurns } from '../chat/subagents.ts';

/** A compaction's model calls (`compaction.ts`). */
const SUMMARY_PURPOSE = 'compaction';

/** How deep subagents' chats are followed. */
const SUBAGENT_DEPTH = 4;

/** The chats of a chat's subagents, and theirs, by the chat they were started from (`Session.subagent.chat`). */
export async function subagentChats(store: HubStore, session: SessionId): Promise<SessionId[]> {
  const found: SessionId[] = [];
  let level = [session];
  for (let depth = 0; depth < SUBAGENT_DEPTH && level.length > 0; depth++) {
    const next: SessionId[] = [];
    for (const parent of level) {
      for (let offset = 0; ; offset += 500) {
        const page = await store.lists.find({ table: 'sessions', fields: { chat: { column: 'subagent', path: '$.chat' } }, filters: [{ field: 'chat', op: 'is', value: parent }], sort: [], offset, limit: 500, count: false });
        for (const row of page.items) if (!found.includes(row.id) && row.id !== session) next.push(row.id);
        if (page.items.length < 500) break;
      }
    }
    found.push(...next);
    level = next;
  }
  return found;
}

/** The sum of the model calls' cost where `where` holds, and how many there were. */
async function callTotal(store: HubStore, where: Where<ModelCall>): Promise<{ cost: Usd; calls: number }> {
  const [total] = await store.table('modelCalls').totals({ where, sum: ['cost'] });
  return { cost: total?.sums['cost'] ?? 0, calls: total?.count ?? 0 };
}

/** A turn's cost: its model calls and its subagents' turns'. */
async function turnCost(store: HubStore, turn: TurnId): Promise<Usd> {
  const turns = [turn, ...await subagentTurns(store, turn)];
  return (await callTotal(store, { turn: { in: turns } })).cost;
}

/** What each fn cost in these chats (`toolCostShares`), costliest first. */
export async function chatToolCosts(store: HubStore, sessions: readonly SessionId[]): Promise<ChatToolCost[]> {
  const where: Where<ToolCostShare> = { session: { in: sessions }, fn: { exists: true } };
  const [all, estimated, runs] = await Promise.all([
    store.table('toolCostShares').totals({ where, sum: ['cost'], by: 'fn' }),
    store.table('toolCostShares').totals({ where: { ...where, method: { in: ['estimated', 'unpriced'] } }, sum: ['cost'], by: 'fn' }),
    store.table('runs').totals({ where: { session: { in: sessions } }, sum: [], by: 'fn' }),
  ]);
  const guessed = new Set(estimated.flatMap((row) => (typeof row.group === 'string' && row.count > 0 ? [row.group] : [])));
  const calls = new Map(runs.flatMap((row) => (typeof row.group === 'string' ? [[row.group, row.count] as const] : [])));
  return all.flatMap((row) => (typeof row.group === 'string' ? [{ fn: row.group, cost: row.sums['cost'] ?? 0, calls: calls.get(row.group) ?? 0, estimated: guessed.has(row.group) }] : []))
    .sort((a, b) => b.cost - a.cost);
}

/**
 * A chat's whole cost, from the hub: every model call of the chat and its subagents' chats (summaries and background
 * work among them), its newest two turns, what failed, and what each fn cost.
 */
export async function sessionCost(store: HubStore, session: SessionId): Promise<SessionCost> {
  const subagents = await subagentChats(store, session);
  const all = [session, ...subagents];
  const inBackground = (sessions: readonly SessionId[]): Where<ModelCall> => ({ session: { in: [...sessions] }, run: selectOf('runs', 'id', { session: { in: all }, background: true }) });
  const [whole, own, summaries, ownSummaries, background, ownBackground, failed, byTool, parts] = await Promise.all([
    callTotal(store, { session: { in: all } }),
    callTotal(store, { session }),
    callTotal(store, { session: { in: all }, purpose: SUMMARY_PURPOSE }),
    callTotal(store, { session, purpose: SUMMARY_PURPOSE }),
    callTotal(store, inBackground(all)),
    callTotal(store, inBackground([session])),
    store.table('modelCalls').count({ session: { in: all }, status: { in: ['failed', 'aborted'] } }),
    chatToolCosts(store, all),
    store.table('toolCostShares').totals({ where: { session: { in: all } }, sum: ['cost'], by: 'part' }),
  ]);
  const turns = (await store.table('turns').find({ where: { session }, order: [['createdAt', 'desc']], limit: 2 })).items;
  const [newest, before] = turns;
  const partCost = (part: string): Usd => parts.find((row) => row.group === part)?.sums['cost'] ?? 0;
  const split = parts.reduce((sum, row) => sum + (row.sums['cost'] ?? 0), 0);
  // the breakdown is a partition: each call counted once (summaries and background work said apart, wherever they ran)
  const live: SessionCost = {
    total: whole.cost,
    chat: own.cost - ownSummaries.cost - ownBackground.cost,
    subagents: (whole.cost - own.cost) - (summaries.cost - ownSummaries.cost) - (background.cost - ownBackground.cost),
    summaries: summaries.cost,
    background: background.cost,
    rest: { system: partCost('system'), history: partCost('history'), reasoning: partCost('reasoning'), text: partCost('text'), unsplit: Math.max(0, whole.cost - split) },
    ...(newest === undefined ? {} : { thisTurn: await turnCost(store, newest.id) }),
    ...(before === undefined ? {} : { lastTurn: await turnCost(store, before.id) }),
    calls: whole.calls,
    retries: failed,
    byTool,
  };
  // an imported chat shows what it cost where it came from, beside what it has cost here since (never charged here)
  const imported = (await store.table('sessions').get(session))?.importedView?.cost;
  return imported === undefined ? live : withImportedCost(live, imported);
}

/**
 * A chat's cost here with what it cost on the hub it was imported from (`ImportedView.cost`) added: as it was there
 * until it is carried on here, then the two added up (the newest turns' costs are this hub's).
 */
export function withImportedCost(live: SessionCost, imported: SessionCost): SessionCost {
  const { hidden: _hidden, limitsHidden: _limitsHidden, ...was } = imported;
  if (live.calls === 0 && live.total === 0) return was;
  const byTool = new Map<string, SessionCost['byTool'][number]>();
  for (const tool of [...was.byTool, ...live.byTool]) {
    const one = byTool.get(tool.fn);
    byTool.set(tool.fn, one === undefined ? tool : { fn: tool.fn, cost: one.cost + tool.cost, calls: one.calls + tool.calls, estimated: one.estimated || tool.estimated });
  }
  return {
    total: live.total + was.total, chat: live.chat + was.chat, subagents: live.subagents + was.subagents, summaries: live.summaries + was.summaries, background: live.background + was.background,
    rest: { system: live.rest.system + was.rest.system, history: live.rest.history + was.rest.history, reasoning: live.rest.reasoning + was.rest.reasoning, text: live.rest.text + was.rest.text, unsplit: live.rest.unsplit + was.rest.unsplit },
    ...(live.thisTurn === undefined ? {} : { thisTurn: live.thisTurn }), ...(live.lastTurn === undefined ? {} : { lastTurn: live.lastTurn }),
    calls: live.calls + was.calls, retries: live.retries + was.retries, byTool: [...byTool.values()].sort((a, b) => b.cost - a.cost),
  };
}

/** A session cost with every figure hidden (`SpendingVisibility` off, for someone who isn't an admin). */
export function hiddenCost(): SessionCost {
  return { total: 0, chat: 0, subagents: 0, summaries: 0, background: 0, calls: 0, retries: 0, byTool: [], rest: { system: 0, history: 0, reasoning: 0, text: 0, unsplit: 0 }, hidden: true };
}

/** Where a period's trend buckets start: hours of today, days of the week or month, months of all time (from the first call). */
export function bucketsOf(period: SpendPeriod, now: number, first: number | undefined, timeZone?: string): number[] {
  const hour = 60 * 60 * 1_000;
  const day = 24 * hour;
  const start = periodStart(period, now, timeZone);
  switch (period) {
    case 'today': return Array.from({ length: Math.max(1, Math.ceil((now - (start ?? now)) / (3 * hour))) }, (_, i) => (start ?? now) + i * 3 * hour);
    case 'week': return Array.from({ length: 7 }, (_, i) => now - (7 - i) * day);
    case 'month': return Array.from({ length: 30 }, (_, i) => now - (30 - i) * day);
    case 'all': {
      const from = first ?? now;
      const months = Math.min(24, Math.max(1, Math.ceil((now - from) / (30 * day))));
      return Array.from({ length: months }, (_, i) => now - (months - i) * 30 * day);
    }
  }
}

/** The column spend is grouped by. */
const BY_COLUMN = { provider: 'provider', model: 'model', person: 'actor', chat: 'session' } as const satisfies Record<SpendBy, string>;

/**
 * Spend over a period grouped by provider, model, person or chat, with each group's calls, failed calls, tokens and
 * trend. Person groups come from the ledger (who each call was charged to); the rest from the model calls. `actor`
 * narrows it to one person's own spending. "Today" starts at midnight in `timeZone`: the viewer's (UTC when absent).
 */
export async function spendReport(store: HubStore, input: { by: SpendBy; period: SpendPeriod; now: number; actor?: ActorId | undefined; timeZone?: string | undefined }): Promise<SpendReport> {
  const since = periodStart(input.period, input.now, input.timeZone);
  const [firstCall] = input.period === 'all' ? (await store.table('modelCalls').find({ order: [['startedAt', 'asc']], limit: 1 })).items : [];
  const buckets = bucketsOf(input.period, input.now, firstCall?.startedAt, input.timeZone);
  const lines = input.by === 'person' ? await personLines(store, since, buckets, input.now) : await callLines(store, input.by, since, buckets, input.now, input.actor);
  lines.sort((a, b) => b.cost - a.cost);
  return {
    by: input.by, period: input.period, ...(since === undefined ? {} : { since }),
    total: lines.reduce((sum, line) => sum + line.cost, 0), calls: lines.reduce((sum, line) => sum + line.calls, 0), lines, buckets,
  };
}

/** Lines from the model calls (provider, model, chat), with tokens from the ledger lines of those calls. */
async function callLines(store: HubStore, by: Exclude<SpendBy, 'person'>, since: number | undefined, buckets: readonly number[], now: number, actor: ActorId | undefined): Promise<SpendLine[]> {
  const column = BY_COLUMN[by];
  const mine: Where<ModelCall> = actor === undefined ? {} : { run: selectOf('runs', 'id', { actor }) };
  const within = (from: number | undefined, to: number | undefined): Where<ModelCall> => ({ ...mine, ...(from === undefined && to === undefined ? {} : { startedAt: { ...(from === undefined ? {} : { gte: from }), ...(to === undefined ? {} : { lt: to }) } }) });
  const [totals, failed] = await Promise.all([
    store.table('modelCalls').totals({ where: within(since, undefined), sum: ['cost'], by: column }),
    store.table('modelCalls').totals({ where: { ...within(since, undefined), status: { in: ['failed', 'aborted'] } }, sum: [], by: column }),
  ]);
  // tokens: the ledger keeps each call's tokens by model; by provider and chat they are read through the model calls
  const tokenWhere = { ...(since === undefined ? {} : { at: { gte: since } }), ...(actor === undefined ? {} : { actor }) };
  const tokens = by === 'model'
    ? new Map((await store.table('ledger').totals({ where: tokenWhere, sum: ['tokens'], by: 'model' })).map((row) => [String(row.group), row.sums['tokens'] ?? 0]))
    : by === 'chat'
      ? new Map((await store.table('ledger').totals({ where: tokenWhere, sum: ['tokens'], by: 'session' })).map((row) => [String(row.group), row.sums['tokens'] ?? 0]))
      : await providerTokens(store, tokenWhere);
  const trend = await Promise.all(buckets.map(async (start, i) => {
    const end = buckets[i + 1] ?? now;
    return store.table('modelCalls').totals({ where: within(start, end), sum: ['cost'], by: column });
  }));
  const failedBy = new Map(failed.map((row) => [String(row.group), row.count]));
  return totals.filter((row) => row.group !== undefined).map((row) => {
    const key = String(row.group);
    return {
      key, cost: row.sums['cost'] ?? 0, calls: row.count, failed: failedBy.get(key) ?? 0, tokens: Math.round(tokens.get(key) ?? 0),
      trend: trend.map((bucket) => bucket.find((one) => String(one.group) === key)?.sums['cost'] ?? 0),
    };
  });
}

/** Tokens by provider: the ledger's by model, each model put under the provider its calls went to. */
async function providerTokens(store: HubStore, where: Where<LedgerEntry>): Promise<Map<string, number>> {
  const byModel = await store.table('ledger').totals({ where, sum: ['tokens'], by: 'model' });
  const out = new Map<string, number>();
  for (const row of byModel) {
    if (typeof row.group !== 'string') continue;
    const [call] = (await store.table('modelCalls').find({ where: { model: row.group }, limit: 1 })).items;
    const provider = call?.provider ?? 'unknown';
    out.set(provider, (out.get(provider) ?? 0) + (row.sums['tokens'] ?? 0));
  }
  return out;
}

/** Lines by person, from the ledger: who each call was charged to. */
async function personLines(store: HubStore, since: number | undefined, buckets: readonly number[], now: number): Promise<SpendLine[]> {
  const within = (from: number | undefined, to: number | undefined): Where<LedgerEntry> => (from === undefined && to === undefined ? {} : { at: { ...(from === undefined ? {} : { gte: from }), ...(to === undefined ? {} : { lt: to }) } });
  const totals = await store.table('ledger').totals({ where: within(since, undefined), sum: ['cost', 'tokens'], by: 'actor' });
  const trend = await Promise.all(buckets.map(async (start, i) => store.table('ledger').totals({ where: within(start, buckets[i + 1] ?? now), sum: ['cost'], by: 'actor' })));
  const lines: SpendLine[] = [];
  for (const row of totals) {
    if (typeof row.group !== 'string') continue;
    const actor = await store.table('actors').get(ActorId.parse(row.group));
    lines.push({
      key: row.group, ...(actor === undefined ? {} : { label: actor.name }), cost: row.sums['cost'] ?? 0, calls: row.count, failed: 0, tokens: Math.round(row.sums['tokens'] ?? 0),
      trend: trend.map((bucket) => bucket.find((one) => one.group === row.group)?.sums['cost'] ?? 0),
    });
  }
  return lines;
}

/** Chat titles for a report by chat. */
export async function withChatTitles(store: HubStore, report: SpendReport): Promise<SpendReport> {
  if (report.by !== 'chat') return report;
  const lines = await Promise.all(report.lines.map(async (line) => {
    const id = SessionId.safeParse(line.key);
    const session = id.success ? await store.table('sessions').get(id.data) : undefined;
    return session === undefined ? line : { ...line, label: session.title };
  }));
  return { ...report, lines };
}

/** The setting in use: the stored choice, else the default. */
export async function readSpendingVisibility(store: HubStore): Promise<SpendingVisibilityView> {
  const row = await store.table('hubOptions').get(SPENDING_VISIBILITY_OPTION);
  return row?.key === SPENDING_VISIBILITY_OPTION ? { value: row.value, setBy: row.setBy, updatedAt: row.updatedAt } : { value: SPENDING_VISIBILITY_DEFAULT };
}

/** Store the admin's choice. */
export async function setSpendingVisibility(store: HubStore, value: SpendingVisibility, by: ActorId, now: number): Promise<SpendingVisibilityView> {
  await store.table('hubOptions').put({ key: SPENDING_VISIBILITY_OPTION, value, setBy: by, updatedAt: now });
  return readSpendingVisibility(store);
}

/**
 * Tool usage over a period: per fn its calls, tokens, the cost of its definition, args and results (scaled to actual
 * where usage was reported), its share of every model call's cost, flags with what to fix, and the largest single
 * results with their runs.
 */
export async function toolUsage(store: HubStore, query: ToolUsageQuery, now: number, timeZone?: string): Promise<ToolUsageReport> {
  const since = periodStart(query.period, now, timeZone);
  const where: Where<ToolCostShare> = {
    ...(since === undefined ? {} : { at: { gte: since } }),
    ...(query.model === undefined ? {} : { model: query.model }),
    ...(query.person === undefined ? {} : { actor: query.person }),
  };
  const fnWhere: Where<ToolCostShare> = { ...where, fn: query.system === undefined ? { exists: true } : { gte: `${query.system}/`, lt: `${query.system}0` } };
  const sums = ['cost', 'inputTokens', 'cachedTokens', 'outputTokens'] as const;
  const [parts, byFnPart, estimated, largest, defSize] = await Promise.all([
    store.table('toolCostShares').totals({ where, sum: ['cost'], by: 'part' }),
    Promise.all((['definition', 'args', 'result'] as const).map(async (part) => [part, await store.table('toolCostShares').totals({ where: { ...fnWhere, part }, sum: [...sums], by: 'fn' })] as const)),
    store.table('toolCostShares').totals({ where: { ...fnWhere, method: { in: ['estimated', 'unpriced'] } }, sum: [], by: 'fn' }),
    store.table('toolCostShares').find({ where: { ...fnWhere, part: 'result' }, order: [['estimate', 'desc']], limit: 60 }),
    store.table('toolCostShares').find({ where: { ...fnWhere, part: 'definition' }, order: [['estimate', 'desc']], limit: 200 }),
  ]);
  const total = parts.reduce((sum, row) => sum + (row.sums['cost'] ?? 0), 0);
  const partCost = (part: string): Usd => parts.find((row) => row.group === part)?.sums['cost'] ?? 0;
  const rows = new Map<string, ToolUsageRow>();
  const row = (fn: string): ToolUsageRow => {
    const known = rows.get(fn);
    if (known !== undefined) return known;
    const made: ToolUsageRow = { fn, calls: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0, definitionCost: 0, argsCost: 0, resultCost: 0, resultReads: 0, cost: 0, share: 0, estimated: false, definitionTokens: 0, largestResult: 0, flags: [] };
    rows.set(fn, made);
    return made;
  };
  for (const [part, totals] of byFnPart) {
    for (const one of totals) {
      if (typeof one.group !== 'string') continue;
      const line = row(one.group);
      const cost = one.sums['cost'] ?? 0;
      line.inputTokens += one.sums['inputTokens'] ?? 0;
      line.cachedTokens += one.sums['cachedTokens'] ?? 0;
      line.outputTokens += one.sums['outputTokens'] ?? 0;
      line.cost += cost;
      if (part === 'definition') line.definitionCost += cost;
      else if (part === 'args') { line.argsCost += cost; line.calls += one.count; } else { line.resultCost += cost; line.resultReads += one.count; }
    }
  }
  for (const one of estimated) if (typeof one.group === 'string' && one.count > 0) row(one.group).estimated = true;
  for (const share of defSize.items) if (share.fn !== undefined) { const line = row(share.fn); line.definitionTokens = Math.max(line.definitionTokens, share.estimate); }
  for (const share of largest.items) if (share.fn !== undefined) { const line = row(share.fn); line.largestResult = Math.max(line.largestResult, share.estimate); }
  const repeated = await repeatedCalls(store, since);
  for (const line of rows.values()) {
    line.share = total > 0 ? line.cost / total : 0;
    const flags: ToolCostFlag[] = [];
    if (line.largestResult > BIG_RESULT_TOKENS) flags.push('big-result');
    if (line.definitionTokens > BIG_DEFINITION_TOKENS) flags.push('big-definition');
    if (repeated.has(line.fn)) flags.push('repeated');
    line.flags = flags;
  }
  // the largest results, each fn call once (a result is carried by every later call: its first share stands for it)
  const seen = new Set<string>();
  const biggest: BigResult[] = [];
  for (const share of largest.items) {
    const key = `${share.run}:${share.toolCall ?? share.id}`;
    if (seen.has(key) || share.fn === undefined) continue;
    seen.add(key);
    biggest.push({ fn: share.fn, tokens: share.estimate, cost: share.cost, agentRun: share.run, at: share.at, ...(share.fnRun === undefined ? {} : { run: share.fnRun }), ...(share.session === undefined ? {} : { session: share.session }) });
    if (biggest.length >= 10) break;
  }
  return {
    ...(since === undefined ? {} : { since }), total,
    other: { system: partCost('system'), history: partCost('history'), reasoning: partCost('reasoning'), text: partCost('text') },
    rows: [...rows.values()].sort((a, b) => b.cost - a.cost), biggest,
  };
}

/** Fns called again with the same args in one run tree, at least three times, in the period (`repeated`). */
async function repeatedCalls(store: HubStore, since: number | undefined): Promise<Set<string>> {
  const runs = (await store.table('runs').find({ where: { ...(since === undefined ? {} : { createdAt: { gte: since } }), parent: { exists: true } }, order: [['createdAt', 'desc']], limit: 2_000 })).items;
  const counts = new Map<string, number>();
  for (const run of runs) {
    const key = `${run.root}|${run.fn}|${JSON.stringify(run.args)}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const out = new Set<string>();
  for (const [key, count] of counts) if (count >= 3) out.add(key.split('|')[1] ?? '');
  return out;
}

