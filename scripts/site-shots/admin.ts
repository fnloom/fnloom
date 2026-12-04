/* eslint-disable @typescript-eslint/consistent-type-assertions, @typescript-eslint/no-non-null-assertion -- screenshot fixtures: endpoint bodies read loosely and answers written as the hub's JSON, parsed by the app */
/**
 * The site shots' admin data: Lumenfield's systems, fns, models, budgets, policies, people and groups, and hub MCPs
 * (the `work` scene), and Maya's own smaller setup (the `personal` scene). Built with the admin pages' test builders,
 * so every record is parsed through the hub's own schemas.
 */
import { Run, type GinTypeDef } from '@fnloom/core';
import { actor, budget, category, fnRecord, model, policy, systemCounts, systemView } from '../../packages/web/src/admin/test/fakes.ts';
import { fnDay, fnMetrics, mcpSession, mcpView, modelCall, scopePreview } from '../../packages/web/src/admin/test/build2.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

type Scene = 'personal' | 'work';

const num = { name: 'num' } as const;
const text = { name: 'text' } as const;
const date = { name: 'date' } as const;
const optional = (inner: GinTypeDef): GinTypeDef => ({ name: 'optional', generic: { T: inner } });

// ─── Systems ──────────────────────────────────────────────────────────────────

function systems(scene: Scene, now: number) {
  const one = (name: string, description: string, version: string, fns: number, extra: Record<string, unknown> = {}) => ({
    ...systemView({
      name, description, version, status: 'connected', counts: systemCounts({ fns, context: Math.max(1, Math.round(fns / 4)), types: Math.round(fns / 3) }), configType: undefined, config: undefined,
      lastSeenAt: now - 4_000, pairedAt: now - 40 * DAY, pairedBy: 'act_admin', address: '127.0.0.1', ...extra,
    }),
    instances: [],
  });
  const shared = [
    one('fs', 'Files and folders on this computer, with search and a shell.', '0.8.2', 14),
    one('google-calendar', 'Read and add events on the calendars each person connects.', '0.8.2', 7),
    one('schedule', 'Runs fns later by themselves, once or repeating, and reports how each run went.', '0.8.2', 9),
    one('widgets', 'Charts, tables and dashboards made from any fn’s rows.', '0.8.2', 6),
    one('web', 'Searches the web and reads pages, with sources.', '0.8.2', 4),
    one('ollama', 'Local models on this computer: private and free to run.', '0.8.2', 3),
  ];
  if (scene === 'personal') {
    return [one('database', 'Your household budget and other SQL databases: every table a type, every query kept as a fn.', '0.8.2', 11), ...shared];
  }
  return [
    one('database', 'The shop’s Postgres: every table a type, every query asked for kept as a fn.', '0.8.2', 23),
    ...shared,
    one('mcp', 'Connects outside MCP servers (Linear, Sentry, Stripe) and adds their tools as fns.', '0.8.2', 31),
    one('claude', 'Runs Claude Code sessions on the team’s laptops; asks before it edits or runs commands.', '0.8.2', 8),
  ].sort((a, b) => a.name.localeCompare(b.name));
}

// ─── The fn on its own page ───────────────────────────────────────────────────

export const REVENUE_FN = 'database/shop.monthly_revenue';
const REVENUE_SQL = `SELECT date_trunc('month', o.placed_at) AS month,
       SUM(o.total) AS revenue,
       COUNT(*) AS orders
FROM orders o
WHERE o.placed_at >= $1
  AND o.status <> 'refunded'
GROUP BY 1
ORDER BY 1`;

function shopFns(now: number) {
  const query = (local: string, description: string, sql: string, args: GinTypeDef, returns: GinTypeDef, runs: number, ms: number) => fnRecord({
    name: `database/shop.${local}`, system: 'database', version: 'v3', origin: 'runtime', available: true, paused: false, disabled: false, updatedAt: now - 9 * DAY,
    stats: { outcomes: { done: runs - 3, 'invalid-input': 2, failed: 1, cancelled: 0 }, averageCost: 0, averageTime: ms, tokens: 0, lastRunAt: now - 3 * MINUTE },
    decl: {
      ...fnRecord().decl, name: `shop.${local}`, description, kind: 'database/query',
      payload: { instance: 'shop', description, query: { kind: 'select', from: 'Orders' }, sorters: ['month'], list: true },
      readable: { language: 'sql', code: sql }, args, returns, deps: ['database/shop.Orders'], tags: ['database', 'query', 'read'], routing: { to: 'instance', instance: 'shop' },
    },
  });
  return [
    query('monthly_revenue', 'Revenue and orders per month since a date, refunds left out.', REVENUE_SQL,
      { name: 'obj', props: { from: { type: date, docs: 'The first month to count.' } } },
      { name: 'list', generic: { V: { name: 'obj', props: { month: { type: date }, revenue: { type: num, docs: 'In USD.' }, orders: { type: num } } } } }, 412, 212),
    query('find_orders', 'A customer’s orders since a date.', 'SELECT id, total, placed_at FROM orders WHERE customer = $1 AND placed_at >= $2', { name: 'obj', props: { customer: { type: text }, since: { type: optional(date) } } }, { name: 'any' }, 1_284, 64),
    query('stock_levels', 'Units on hand per product and size.', 'SELECT product, size, on_hand FROM stock WHERE category = $1', { name: 'obj', props: { category: { type: text } } }, { name: 'any' }, 233, 88),
  ];
}

/** Seven days of a fn's runs with a weekday rhythm and a bad Tuesday. */
function days(count: number, fn: string, now: number) {
  return Array.from({ length: count }, (_, i) => {
    const at = new Date(now - (count - 1 - i) * DAY);
    const weekend = at.getUTCDay() === 0 || at.getUTCDay() === 6;
    const runs = weekend ? 21 + (i % 5) : 58 + ((i * 13) % 27);
    return fnDay(at.toISOString().slice(0, 10), runs, { fn, system: 'database' });
  });
}

// ─── Models ───────────────────────────────────────────────────────────────────

export const MODELS = [
  model({ id: 'anthropic/claude-sonnet-5', provider: 'anthropic', name: 'Claude Sonnet 5', contextWindow: 1_000_000, pricing: { input: 3, output: 15 }, capabilities: ['chat', 'tools', 'vision', 'reasoning'] }),
  model({ id: 'anthropic/claude-haiku-5-5', provider: 'anthropic', name: 'Claude Haiku 5.5', contextWindow: 200_000, pricing: { input: 1, output: 5 }, capabilities: ['chat', 'tools', 'vision'] }),
  model({ id: 'openai/gpt-5.5', provider: 'openai', name: 'GPT-5.5', contextWindow: 400_000, pricing: { input: 1.25, output: 10 }, capabilities: ['chat', 'tools', 'vision', 'reasoning'] }),
  model({ id: 'openai/gpt-5.5-mini', provider: 'openai', name: 'GPT-5.5 mini', contextWindow: 400_000, pricing: { input: 0.25, output: 2 }, capabilities: ['chat', 'tools', 'vision'] }),
  model({ id: 'google/gemini-3-flash', provider: 'google', name: 'Gemini 3 Flash', contextWindow: 1_000_000, pricing: { input: 0.3, output: 2.5 }, capabilities: ['chat', 'tools', 'vision', 'reasoning'] }),
  model({ id: 'ollama/qwen3:14b', provider: 'ollama', name: 'Qwen3 14B (local)', contextWindow: 40_960, pricing: { input: 0, output: 0 }, capabilities: ['chat', 'tools'] }),
  model({ id: 'ollama/gemma3:12b', provider: 'ollama', name: 'Gemma 3 12B (local)', contextWindow: 131_072, pricing: { input: 0, output: 0 }, capabilities: ['chat', 'vision'] }),
  model({ id: 'ollama/embeddinggemma', provider: 'ollama', name: 'EmbeddingGemma (local)', contextWindow: 2_048, pricing: { input: 0, output: 0 }, capabilities: ['embedding'] }),
];

// ─── People ───────────────────────────────────────────────────────────────────

const PEOPLE = [
  actor({ id: 'act_admin', name: 'Maya Chen', email: 'maya@lumenfield.co', role: 'admin', about: 'Operations' }),
  actor({ id: 'act_dev', name: 'Dev Patel', email: 'dev@lumenfield.co', role: 'member', about: 'Engineering' }),
  actor({ id: 'act_rosa', name: 'Rosa Alvarez', email: 'rosa@lumenfield.co', role: 'member', about: 'Support lead' }),
  actor({ id: 'act_sam', name: 'Sam Okafor', email: 'sam@lumenfield.co', role: 'member', about: 'Marketing' }),
  actor({ id: 'act_support', kind: 'group', name: 'Support', about: 'Customer support, 6 people', email: undefined, role: undefined }),
  actor({ id: 'act_eng', kind: 'group', name: 'Engineering', about: 'The web shop and integrations', email: undefined, role: undefined }),
  actor({ id: 'act_marketing', kind: 'group', name: 'Marketing', about: 'Campaigns and the newsletter', email: undefined, role: undefined }),
];

// ─── Answers ──────────────────────────────────────────────────────────────────

/** An admin endpoint's answer in the scene, or undefined for the mock's own. */
export function adminAnswer(scene: Scene, endpoint: string, body: unknown, own: () => unknown, now: number): unknown {
  const data = (body ?? {}) as Record<string, unknown>;
  switch (endpoint) {
    case 'systems': return systems(scene, now);
    case 'pairings': return [];
    case 'systemFns': return data['system'] === 'database' ? shopFns(now) : undefined;
    case 'fnMetrics': {
      const fn = typeof data['fn'] === 'string' ? data['fn'] : REVENUE_FN;
      const period = typeof data['days'] === 'number' ? data['days'] : 7;
      const runs = 412 * period / 7;
      return [fnMetrics({
        fn, system: 'database', from: new Date(now - period * DAY).toISOString().slice(0, 10), to: new Date(now).toISOString().slice(0, 10), runs: Math.round(runs),
        outcomes: { done: Math.round(runs * 0.976), 'invalid-input': Math.round(runs * 0.017), failed: Math.round(runs * 0.007), cancelled: 0 },
        p50: 212, p95: 640, averageQueued: 9, averageCost: 0, cost: 0, tokens: 0, retries: Math.round(runs * 0.017), lastRunAt: now - 3 * MINUTE,
      })];
    }
    case 'fnMetricsDays': return days(typeof data['days'] === 'number' ? data['days'] : 7, typeof data['fn'] === 'string' ? data['fn'] : REVENUE_FN, now);
    case 'fnFacts': {
      const fn = typeof data['fn'] === 'string' ? data['fn'] : REVENUE_FN;
      return {
        fn, kind: 'database/query', mode: 'read', reads: ['database/shop.Orders'], writes: [], uses: [fn], free: true, registry: [],
        cost: { min: 0, typical: 0, max: 0, basis: 'free', runs: 2_318 }, times: { runs: 2_318, typical: 212, slow: 640, longest: 1_910 }, longRunning: false,
      };
    }
    case 'fnExamples': {
      const fn = typeof data['fn'] === 'string' ? data['fn'] : REVENUE_FN;
      const items = [
        { id: 'fex_site_1', args: { from: '2026-06-01' }, note: 'Since the summer sale.' },
        { id: 'fex_site_2', args: { from: '2026-01-01' }, note: 'This year so far.' },
        { id: 'fex_site_3', args: { from: '2025-11-01' } },
      ];
      return { fn, items, total: items.length };
    }
    case 'runs': {
      if (typeof data['fn'] === 'string') {
        const page = own() as { items: Run[] };
        const template = page.items[0] ?? [...(own() as { items: Run[] }).items][0];
        if (template === undefined) { return undefined; }
        const who = ['act_admin', 'act_sam', 'act_admin', 'act_dev', 'act_rosa'];
        return {
          items: Array.from({ length: 5 }, (_, i) => Run.parse({
            ...template, id: `run_site_rev_${String(i)}`, key: `run_site_rev_${String(i)}`, root: `run_site_rev_${String(i)}`, actor: who[i], args: { from: ['2026-06-01', '2026-11-01', '2026-01-01', '2026-10-01', '2026-06-01'][i] },
            status: i === 3 ? 'failed' : 'done', createdAt: now - (3 + i * 47) * MINUTE, startedAt: now - (3 + i * 47) * MINUTE, endedAt: now - (3 + i * 47) * MINUTE + [212, 188, 240, 1_910, 205][i]!,
          })),
        };
      }
      return undefined;
    }
    case 'providers': return scene === 'personal'
      ? [
        { id: 'prv_site_1', provider: 'anthropic', models: 9, settings: { provider: 'anthropic', apiKey: '7Qx2' } },
        { id: 'prv_site_3', provider: 'ollama', models: 3, settings: { provider: 'ollama', baseURL: 'http://127.0.0.1:11434' } },
      ]
      : [
        { id: 'prv_site_1', provider: 'anthropic', models: 9, settings: { provider: 'anthropic', apiKey: '7Qx2', zdrAccount: true } },
        { id: 'prv_site_2', provider: 'openai', models: 14, settings: { provider: 'openai', apiKey: 'm4Lk', zdrAccount: true } },
        { id: 'prv_site_4', provider: 'google', models: 6, settings: { provider: 'google', apiKey: 'Z0e8' } },
        { id: 'prv_site_3', provider: 'ollama', models: 3, settings: { provider: 'ollama', baseURL: 'http://10.0.4.20:11434' } },
      ];
    case 'models': return MODELS;
    case 'modelCategories': return [
      category({ id: 'mct_fast', name: 'fast', description: 'Quick answers and sorting', models: ['openai/gpt-5.5-mini', 'google/gemini-3-flash'] }),
      category({ id: 'mct_careful', name: 'careful', description: 'Money, customers and anything that changes data', models: ['anthropic/claude-sonnet-5', 'openai/gpt-5.5'] }),
      category({ id: 'mct_private', name: 'private', description: 'Stays on our own machine', models: ['ollama/qwen3:14b', 'ollama/gemma3:12b'] }),
    ];
    case 'zdr': return { value: { required: scene === 'work' }, problems: [] };
    case 'actors': return PEOPLE;
    case 'budgets': return scene === 'personal'
      ? [
        budget({ id: 'bgt_hub', target: { scope: 'hub' }, period: { window: 30 * DAY }, maxCost: 15, spent: 6.42, onLimit: 'ask' }),
        budget({ id: 'bgt_model', target: { scope: 'model', model: 'anthropic/claude-sonnet-5' }, period: { window: 30 * DAY }, maxCost: 8, spent: 4.87, onLimit: 'ask' }),
        budget({ id: 'bgt_day', target: { scope: 'hub' }, period: { window: DAY }, maxCost: 1.5, spent: 0.38, onLimit: 'refuse' }),
        budget({ id: 'bgt_msg', target: { scope: 'user', user: 'act_admin' }, period: 'per-turn', maxCost: 0.25, maxTime: 10 * MINUTE, spent: 0, onLimit: 'refuse' }),
      ]
      : [
        budget({ id: 'bgt_hub', target: { scope: 'hub' }, period: { window: 30 * DAY }, maxCost: 900, spent: 412.6, onLimit: 'ask' }),
        budget({ id: 'bgt_support', target: { scope: 'group', group: 'act_support' }, period: { window: 30 * DAY }, maxCost: 200, spent: 160.4, share: 'pooled', onLimit: 'ask' }),
        budget({ id: 'bgt_eng', target: { scope: 'group', group: 'act_eng' }, period: { window: 30 * DAY }, maxCost: 40, spent: 18.9, share: 'each', onLimit: 'refuse' }),
        budget({ id: 'bgt_marketing', target: { scope: 'group', group: 'act_marketing' }, period: { window: 7 * DAY }, maxCost: 25, spent: 9.75, share: 'pooled', onLimit: 'wait' }),
        budget({ id: 'bgt_turn', target: { scope: 'user', user: 'act_sam' }, period: 'per-turn', maxCost: 0.5, maxTime: 10 * MINUTE, spent: 0, onLimit: 'refuse' }),
        budget({ id: 'bgt_claude', target: { scope: 'system', system: 'claude' }, period: { window: DAY }, maxCost: 30, spent: 11.2, onLimit: 'ask' }),
      ];
    case 'hubWork': return scene === 'personal'
      ? { day: [{ purpose: 'search', cost: 0.01, calls: 41 }, { purpose: 'index', cost: 0, calls: 120 }], month: [{ purpose: 'search', cost: 0.29, calls: 1_204 }, { purpose: 'index', cost: 0, calls: 3_870 }, { purpose: 'dictation', cost: 0.12, calls: 86 }] }
      : { day: [{ purpose: 'search', cost: 0.18, calls: 612 }, { purpose: 'suggestions', cost: 0.07, calls: 233 }, { purpose: 'index', cost: 0, calls: 1_904 }], month: [{ purpose: 'search', cost: 5.12, calls: 17_480 }, { purpose: 'suggestions', cost: 2.04, calls: 6_912 }, { purpose: 'context sweep', cost: 1.38, calls: 96 }, { purpose: 'index', cost: 0, calls: 52_300 }] };
    case 'priorityRules': return [];
    case 'policies': return [
      policy({ id: 'pol_refunds', description: 'Every refund is approved by Maya', subject: { everyone: true }, target: { fn: 'database/shop.refund_orders' }, decision: { effect: 'ask', approver: { by: 'actor', actor: 'act_admin' } }, priority: 30 }),
      policy({ id: 'pol_support_write', description: 'Support confirms every change to an order', subject: { group: 'act_support' }, target: { system: 'database', tags: ['write'] }, decision: { effect: 'ask', approver: { by: 'turn-user' } }, priority: 20 }),
      policy({ id: 'pol_marketing_db', description: 'Marketing reads sales, never changes them', subject: { group: 'act_marketing' }, target: { system: 'database', tags: ['write'] }, decision: { effect: 'deny', reason: 'Marketing has read-only access to the shop database.' }, priority: 25 }),
      policy({ id: 'pol_shell', description: 'No shell commands from agents', subject: { kind: 'agent' }, target: { fn: 'fs/bash' }, decision: { effect: 'deny', reason: 'Agents may not run shell commands.' }, priority: 40 }),
      policy({ id: 'pol_read', description: 'Reading is fine for everyone', subject: { everyone: true }, target: { tags: ['read'] }, decision: { effect: 'allow' }, priority: 0 }),
    ];
    case 'mcps': return [
      mcpView({ id: 'mcp_claude', slug: 'claude-code', name: 'Claude Code (engineering)', instructions: 'Look up orders, stock and the shop’s docs while working on the web shop.', rules: { include: { systems: ['database'] }, exclude: { fns: [{ fn: 'database/shop.refund_orders' }] } }, user: 'act_dev', grantees: ['claude'], url: 'https://hub.lumenfield.co/mcp/claude-code', sessions: 3, callsToday: 184, createdBy: 'act_admin', createdAt: now - 20 * DAY, updatedAt: now - 2 * DAY }),
      mcpView({ id: 'mcp_cursor', slug: 'support-desk', name: 'Support desk', instructions: 'Order lookups and the returns policy for the help desk’s assistant.', rules: { include: { fns: [{ fn: 'database/shop.find_orders' }, { fn: 'database/shop.stock_levels' }], context: ['hub/returns-policy'] }, exclude: {} }, user: 'act_rosa', grantees: ['support'], url: 'https://hub.lumenfield.co/mcp/support-desk', sessions: 6, callsToday: 512, createdBy: 'act_admin', createdAt: now - 41 * DAY, updatedAt: now - 6 * DAY }),
      mcpView({ id: 'mcp_reports', slug: 'reports', name: 'Sales reports', instructions: 'Monthly revenue and stock, read only.', rules: { include: { fns: [{ fn: REVENUE_FN }, { fn: 'database/shop.stock_levels' }] }, exclude: {} }, user: 'act_sam', grantees: ['marketing'], url: 'https://hub.lumenfield.co/mcp/reports', sessions: 1, callsToday: 23, createdBy: 'act_admin', createdAt: now - 9 * DAY, updatedAt: now - 9 * DAY, enabled: true, toolMode: 'each' }),
    ];
    case 'mcp': return mcpView({
      id: 'mcp_cursor', slug: 'support-desk', name: 'Support desk', instructions: 'Order lookups and the returns policy for the help desk’s assistant. Never refund without a person.',
      rules: { include: { fns: [{ fn: 'database/shop.find_orders' }, { fn: 'database/shop.stock_levels' }, { fn: 'database/shop.order_status' }] }, exclude: { fns: [{ fn: 'database/shop.refund_orders' }] } },
      user: 'act_rosa', grantees: ['support'], url: 'https://hub.lumenfield.co/mcp/support-desk', sessions: 6, callsToday: 512, createdBy: 'act_admin', createdAt: now - 41 * DAY, updatedAt: now - 6 * DAY,
    });
    case 'previewMcp': return scopePreview({
      fns: ['database/shop.find_orders', 'database/shop.stock_levels', 'database/shop.order_status'], types: ['database/shop.Orders'], closure: ['database/shop.Customers'],
      context: ['hub/returns-policy', 'hub/shipping-times'], resources: [], reach: [], warnings: [],
    });
    case 'mcpSessions': return [
      mcpSession({ mcp: 'mcp_cursor', session: 'mcs_a', label: 'Help desk assistant', client: { name: 'zendesk-ai', version: '4.2.0' }, since: now - 5 * HOUR, lastCallAt: now - MINUTE, calls: 211 }),
      mcpSession({ mcp: 'mcp_cursor', session: 'mcs_b', label: 'Rosa’s Claude Desktop', client: { name: 'claude-desktop', version: '1.8.3' }, since: now - 2 * HOUR, lastCallAt: now - 9 * MINUTE, calls: 37 }),
    ];
    case 'modelCalls': {
      const call = (i: number, input: Record<string, unknown>) => modelCall({ id: `mdl_site_${String(i)}`, startedAt: now - (i * 7 + 2) * MINUTE, endedAt: now - (i * 7 + 2) * MINUTE + 2_000, ...input });
      return {
        items: [
          call(1, { provider: 'anthropic', model: 'anthropic/claude-sonnet-5', fn: 'hub/chat', units: { modality: 'chat', input: 7_020, output: 142 }, cost: 0.0232, total: 2_400, firstByte: 590 }),
          call(2, { provider: 'openai', model: 'openai/gpt-5.5-mini', fn: 'hub/chat', units: { modality: 'chat', input: 2_410, output: 96 }, cost: 0.0008, total: 1_100, firstByte: 280 }),
          call(3, { modality: 'embed', provider: 'ollama', model: 'ollama/embeddinggemma', units: { modality: 'embed', texts: 48, characters: 31_200, dimensions: 768 }, purpose: 'index', run: undefined, session: undefined, fn: undefined, cost: 0, total: 420, firstByte: undefined }),
          call(4, { provider: 'anthropic', model: 'anthropic/claude-haiku-5-5', fn: 'hub/context_sweep', units: { modality: 'chat', input: 18_400, output: 820 }, cost: 0.0225, total: 6_100, firstByte: 400 }),
          call(5, { modality: 'transcribe', provider: 'openai', model: 'openai/gpt-5.5-transcribe', units: { modality: 'transcribe', seconds: 21.4, bytes: 340_000 }, fn: 'hub/dictate', cost: 0.0021, total: 1_700 }),
          call(6, { provider: 'ollama', model: 'ollama/qwen3:14b', fn: 'hub/chat', units: { modality: 'chat', input: 3_900, output: 610 }, cost: 0, total: 9_400, firstByte: 1_100 }),
          call(7, { provider: 'google', model: 'google/gemini-3-flash', fn: 'web/summarize', units: { modality: 'chat', input: 22_800, output: 540 }, cost: 0.0082, total: 3_900, firstByte: 520 }),
          call(8, { modality: 'image', provider: 'openai', model: 'openai/gpt-image-1.5', units: { modality: 'image', images: 1, size: '1536x1024' }, system: 'fs', fn: 'fs/illustrate', cost: 0.063, total: 11_200 }),
          call(9, { provider: 'anthropic', model: 'anthropic/claude-sonnet-5', fn: 'hub/chat', units: { modality: 'chat', input: 9_260, output: 512 }, cost: 0.0355, total: 7_900, firstByte: 720 }),
          call(10, { provider: 'openai', model: 'openai/gpt-5.5', fn: 'hub/chat', status: 'failed', error: 'The provider was busy (429); it was retried on Claude Sonnet 5.', units: { modality: 'chat', input: 8_100, output: 0 }, cost: 0, total: 300, firstByte: undefined }),
        ],
      };
    }
    default: return undefined;
  }
}
