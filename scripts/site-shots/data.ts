/* eslint-disable @typescript-eslint/consistent-type-assertions -- screenshot fixtures: endpoint bodies read loosely and answers written as the hub's JSON, parsed by the app */
/**
 * The site shots' data (`npm run site:shots`): who is signed in, the chats, the curated answers laid over the mock
 * hub's (by endpoint), and the shots. Two scenes: `personal` (Maya at home: her money, her family's calendar, her
 * notes) and `work` (Maya runs operations at Lumenfield, a small outdoor-gear shop online, and is its fnloom admin).
 * Every name, number and date here is made up and meant to read as real.
 */
import { BUILT_IN_ENTRIES, ChatMessage, Json, Notification, rankVisuals, VisualShape, type ApprovalPreview, type ResultColumn, type ResultTable, type RunId, type SessionId, type TurnId } from '@fnloom/core';
import { resultFacts } from '@fnloom/sdk';
import { CHART_FAMILIES, CHART_VISUALS } from '@fnloom/system-widgets/charts';
import type { Page } from 'puppeteer';
import type { MockPages } from '../../packages/web/e2e/mockHub.ts';
import type { MockStory } from '../../packages/web/e2e/mockChat.ts';
import { adminAnswer, MODELS } from './admin.ts';
import { contextOf } from './context.ts';
import { scheduleAnswer, schedulePages } from './schedule.ts';
export { setZone } from './schedule.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** The person signed in (the account; each scene shows its own email). */
export const PERSON = { name: 'Maya Chen', email: 'maya@lumenfield.co' } as const;
const PERSONAL_EMAIL = 'maya@mayachen.design';

export type Scene = 'personal' | 'work';
/** The scene the next shot shows (the script sets it before each). */
let scene: Scene = 'work';
export function setScene(next: Scene): void { scene = next; }

/** One screenshot: an app path (or a story's chat), what to do there first, and which sizes. */
export interface Shot {
  readonly id: string;
  readonly scene?: Scene;
  /** The app path; `{story:Title}` is that story's chat, `{run:Title:n}` its nth run's page. */
  readonly path: string;
  readonly desktop?: boolean;
  readonly phone?: boolean;
  readonly prepare?: (page: Page, at: { phone: boolean; scheme: 'light' | 'dark' }) => Promise<void>;
}

/** What the script gets. */
export interface Site {
  readonly person: { readonly name: string; readonly email: string };
  answer(endpoint: string, body: unknown, own: () => unknown): unknown;
  readonly stories: readonly MockStory[];
  seeded(made: readonly { session: SessionId; runs: RunId[]; turns: TurnId[] }[]): void;
  /** A shot's path with its story and run placeholders filled in. */
  resolve(path: string): string;
  pages(base: MockPages): Promise<MockPages>;
}

// ─── Results ──────────────────────────────────────────────────────────────────

const col = (name: string, kind: ResultColumn['kind']): ResultColumn => ({ name, kind, nullable: false });
const tableOf = (columns: ResultColumn[], rows: ResultTable['rows']): ResultTable => ({ columns, rows, offset: 0, total: rows.length, truncated: false, sort: [] });

/** A widget result drawn as `family` (its best-ranked style unless one is given), with the table under it. */
function chart(title: string, fn: string, table: ResultTable, family: string, style?: string): Json {
  const entries = [...BUILT_IN_ENTRIES, ...CHART_FAMILIES.map((name) => ({ name, shape: VisualShape.parse(CHART_VISUALS[name].shape) }))];
  const facts = resultFacts(table);
  const rank = rankVisuals(entries, facts, table).find((r) => r.visual === family);
  const chosen = style ?? rank?.styles[0] ?? 'default';
  return Json.parse({
    title, table, facts, source: { fn, run: 'run_site', args: {} },
    visuals: [{ visual: family, style: chosen, bind: rank?.bind ?? {} }, { visual: 'table', style: 'table', bind: {} }],
    problems: [], controls: [], presets: [], actions: [], readOnly: true, summary: `${title}, ${String(table.rows.length)} rows`,
  });
}

// ─── Stories ──────────────────────────────────────────────────────────────────

const CLAUDE = { provider: 'anthropic', model: 'anthropic/claude-sonnet-5' } as const;
const MINI = { provider: 'openai', model: 'openai/gpt-5.5-mini' } as const;

const BILLED = tableOf(
  [col('month', 'text'), col('kestrel_labs', 'number'), col('brightline_health', 'number'), col('tidewater_bank', 'number')],
  [['Jun', 6_400, 3_200, 0], ['Jul', 7_200, 4_800, 0], ['Aug', 5_600, 4_000, 2_400], ['Sep', 8_000, 2_400, 4_800], ['Oct', 7_600, 3_600, 5_600], ['Nov', 6_800, 1_600, 7_200]],
);

const WORKSHOPS: ApprovalPreview = {
  title: 'Add 4 events to your Work calendar',
  irreversible: false,
  parts: [
    { type: 'text', text: 'From the **Kestrel Labs onboarding redesign** brief you shared. Each event gets a reminder the evening before.' },
    {
      type: 'table', title: 'Events it adds',
      table: tableOf([col('when', 'text'), col('event', 'text'), col('where', 'text')], [
        ['Tue Jan 13, 10:00 AM', 'Kestrel Labs: discovery workshop', 'Kestrel office, 4th floor'],
        ['Thu Jan 22, 2:00 PM', 'Kestrel Labs: journey mapping', 'Video call (Zoom)'],
        ['Tue Feb 3, 10:00 AM', 'Kestrel Labs: concept review', 'Kestrel office, 4th floor'],
        ['Thu Feb 12, 2:00 PM', 'Kestrel Labs: usability readout', 'Video call (Zoom)'],
      ]),
    },
  ],
};

const SALES = tableOf(
  [col('month', 'text'), col('revenue', 'number')],
  [['Jun', 182_400], ['Jul', 205_900], ['Aug', 231_300], ['Sep', 198_700], ['Oct', 244_100], ['Nov', 297_600]],
);

const REFUND: ApprovalPreview = {
  title: 'Refund 2 orders for Jordan Alvarez',
  irreversible: false,
  parts: [
    { type: 'text', text: 'Refunds the two duplicate charges from Nov 28 to the original card and marks the orders **refunded**. Total: **$318.00**.' },
    {
      type: 'table', title: 'Rows it changes',
      table: tableOf([col('order', 'text'), col('customer', 'text'), col('total', 'number'), col('status', 'text')], [
        ['48213', 'Jordan Alvarez', 159, 'paid'], ['48214', 'Jordan Alvarez', 159, 'paid'],
      ]),
    },
    { type: 'code', language: 'sql', code: "UPDATE orders\nSET status = 'refunded', refunded_at = now()\nWHERE id IN (48213, 48214);" },
  ],
};

const STORIES: Record<Scene, MockStory[]> = {
  personal: [
    {
      title: 'Billing by client', ago: 3 * MINUTE,
      turns: [{
        ask: 'How much did I bill each client per month since June?', ago: 4 * MINUTE,
        answer: 'You billed **$97,600** since June. Kestrel Labs is steady at about **$6,900 a month**, Tidewater Bank has grown every month since August to **$7,200 in November**, and Brightline Health is winding down.',
        runs: [{ fn: 'database/invoices.billed_by_month', args: { from: '2026-06-01' }, result: chart('Billed by month', 'database/invoices.billed_by_month', BILLED, 'category'), cost: 0, ms: 140 }],
        calls: [{ ...CLAUDE, cost: 0.0124, input: 6_180, output: 214, ms: 4_100, firstToken: 820 }],
      }],
    },
    {
      title: 'Kestrel workshops', ago: 40 * MINUTE,
      turns: [{
        ask: 'Put my four client workshops from the Kestrel brief on my calendar, with a reminder the evening before.', ago: 42 * MINUTE,
        answer: 'I found 4 workshops in the brief, two on site and two on video. They’re ready to add; approve and I’ll put them on your Work calendar.',
        runs: [{ fn: 'google-calendar/create_events', args: { calendar: 'Work', events: 4 }, status: 'awaiting-approval', preview: WORKSHOPS }],
        calls: [{ ...CLAUDE, cost: 0.0187, input: 8_420, output: 391, ms: 5_600, firstToken: 910 }],
      }],
    },
    { title: 'Plan the Lisbon conference trip', ago: 5 * HOUR, turns: [{ ask: 'Plan my trip to the Lisbon design conference in April: flights, a hotel near the venue, and two client dinners.', ago: 5 * HOUR, answer: 'Here is a plan for Apr 8 to 12, with a hotel ten minutes’ walk from the venue and both dinners booked near Chiado.', calls: [{ ...CLAUDE, cost: 0.0213, input: 3_900, output: 1_204, ms: 14_200, firstToken: 760 }] }] },
    { title: 'Q1 invoices', ago: DAY + 2 * HOUR, turns: [{ ask: 'Draft the January invoices for Kestrel and Tidewater from my time log.', ago: DAY + 2 * HOUR, answer: 'Two drafts, net 30, with hours by project.' }] },
    { title: 'Proposal for Orchard Studio', ago: 3 * DAY, turns: [{ ask: 'Outline a proposal for Orchard Studio’s design system audit, three phases.', ago: 3 * DAY, answer: 'A three-phase outline with a fixed fee for the audit and a day rate after.' }] },
    { title: 'Reading list', ago: 6 * DAY, turns: [{ ask: 'Pick five books on service design I haven’t read yet.', ago: 6 * DAY, answer: 'Five picks, each with why it’s worth your time.' }] },
  ],
  work: [
    {
      title: 'November sales', ago: 2 * MINUTE,
      turns: [{
        ask: 'How did revenue and orders do each month since June? Chart it.', ago: 3 * MINUTE,
        answer: 'November was the best month yet: **$297,600** from **3,688 orders**, up **22%** on October, driven by the Black Friday sale. September was the only dip.',
        runs: [{ fn: 'database/shop.monthly_revenue', args: { from: '2026-06-01' }, result: chart('Revenue by month', 'database/shop.monthly_revenue', SALES, 'category'), cost: 0, ms: 212 }],
        calls: [
          { ...CLAUDE, cost: 0.0131, input: 6_540, output: 188, ms: 3_200, firstToken: 640 },
          { ...CLAUDE, cost: 0.0096, input: 7_020, output: 142, ms: 2_400, firstToken: 590 },
        ],
      }],
    },
    {
      title: 'Refund for Jordan Alvarez', ago: 25 * MINUTE,
      turns: [{
        ask: 'Jordan Alvarez was charged twice on Nov 28. Refund the duplicates.', ago: 27 * MINUTE,
        answer: 'Orders **48213** and **48214** are identical, placed 40 seconds apart. The refund is ready for your approval.',
        runs: [
          { fn: 'database/shop.find_orders', args: { customer: 'Jordan Alvarez', since: '2026-11-28' }, result: 'Found 2 orders on Nov 28: 48213 at 7:41 PM and 48214 at 7:42 PM, $159.00 each, same items and card.', cost: 0, ms: 96 },
          { fn: 'database/shop.refund_orders', args: { ids: [48213, 48214] }, status: 'awaiting-approval', preview: REFUND },
        ],
        calls: [
          { ...CLAUDE, cost: 0.0142, input: 7_380, output: 166, ms: 2_900, firstToken: 610 },
          { ...CLAUDE, cost: 0.0158, input: 7_940, output: 205, ms: 3_300, firstToken: 650 },
        ],
      }],
    },
    {
      title: 'Restock the winter jackets', ago: 3 * HOUR,
      turns: [{
        ask: 'Which winter jackets will sell out before the next delivery on Dec 18?', ago: 3 * HOUR,
        answer: 'Three will run out first: the **Ridge Down Parka** (M, L) in 6 days, the **Alpine Shell** (S) in 9 days and the **Trail Puffer** (XL) in 11. I drafted a reorder for Northline Supply.',
        runs: [
          { fn: 'database/shop.stock_levels', args: { category: 'jackets' }, result: Json.parse(tableOf([col('product', 'text'), col('size', 'text'), col('on_hand', 'integer')], [['Ridge Down Parka', 'M', 14], ['Ridge Down Parka', 'L', 11], ['Alpine Shell', 'S', 9], ['Trail Puffer', 'XL', 7]])), cost: 0, ms: 88 },
          { fn: 'database/shop.daily_sales', args: { category: 'jackets', days: 30 }, result: Json.parse(tableOf([col('product', 'text'), col('per_day', 'number')], [['Ridge Down Parka', 2.1], ['Alpine Shell', 1.0], ['Trail Puffer', 0.6]])), cost: 0, ms: 131 },
          { fn: 'web/search', args: { query: 'Northline Supply holiday delivery schedule 2026' }, result: '5 results', cost: 0.005, ms: 1_840 },
          { fn: 'fs/write_file', args: { path: 'purchasing/reorder-northline-dec.md' }, result: 'Wrote 1.2 KB', cost: 0, ms: 42 },
        ],
        calls: [
          { ...CLAUDE, cost: 0.0168, input: 8_100, output: 240, ms: 3_600, firstToken: 700 },
          { ...MINI, cost: 0.0009, input: 2_410, output: 96, ms: 1_100, firstToken: 280 },
          { ...CLAUDE, cost: 0.0203, input: 9_260, output: 512, ms: 7_900, firstToken: 720 },
        ],
      }],
    },
    {
      title: 'Winter clearance email', ago: 50 * MINUTE,
      turns: [{ ask: 'Write the subject line and first paragraph for the winter clearance email. Warm, no hype, mention free returns until Jan 31.', ago: 52 * MINUTE }],
    },
    { title: 'Holiday shipping cutoffs', ago: 7 * HOUR, turns: [{ ask: 'What are the last ship dates for Christmas delivery with each carrier?', ago: 7 * HOUR, answer: 'UPS Ground Dec 17, USPS Ground Advantage Dec 18, FedEx 2Day Dec 22.', runs: [{ fn: 'web/search', args: { query: 'UPS USPS FedEx holiday shipping deadlines 2026' }, result: '8 results', cost: 0.005, ms: 1_620 }, { fn: 'web/read_page', args: { url: 'https://www.usps.com/holiday/shipping-deadlines.htm' }, result: 'Read 14 KB', cost: 0, ms: 2_210 }, { fn: 'fs/write_file', args: { path: 'support/macros/holiday-cutoffs.md' }, result: 'Wrote 2.1 KB', cost: 0, ms: 38 }], calls: [{ ...CLAUDE, cost: 0.0241, input: 11_200, output: 380, ms: 6_100, firstToken: 700 }] }] },
    { title: 'Supplier price changes', ago: DAY + 3 * HOUR, turns: [{ ask: 'Summarize the price changes in the new Northline Supply catalog.', ago: DAY + 3 * HOUR, answer: '41 items changed; most went up 3 to 6%.', runs: [{ fn: 'fs/read_file', args: { path: 'purchasing/northline-catalog-2027.pdf' }, result: 'Read 38 pages', cost: 0, ms: 3_400 }, { fn: 'database/shop.product_costs', args: { supplier: 'Northline Supply' }, result: '212 rows', cost: 0, ms: 140 }], calls: [{ ...CLAUDE, cost: 0.0912, input: 41_800, output: 1_120, ms: 18_400, firstToken: 900 }] }] },
    { title: 'Weekly support themes', ago: 2 * DAY, turns: [{ ask: 'What were the top support themes this week?', ago: 2 * DAY, answer: 'Sizing questions, late deliveries in the Midwest, and one batch of faulty zippers.', runs: [{ fn: 'mcp/zendesk.search_tickets', args: { since: '2026-11-25' }, result: '318 tickets', cost: 0, ms: 2_900 }, { fn: 'database/shop.late_shipments', args: { days: 7 }, result: '46 rows', cost: 0, ms: 230 }], calls: [{ ...CLAUDE, cost: 0.1184, input: 52_300, output: 1_640, ms: 21_000, firstToken: 950 }] }] },
    { title: 'Draft the January newsletter', ago: 4 * DAY, turns: [{ ask: 'Draft the January newsletter around the winter clearance.', ago: 4 * DAY, answer: 'A draft with three sections and two subject lines to test.', runs: [{ fn: 'database/shop.clearance_items', args: { season: 'winter' }, result: '64 rows', cost: 0, ms: 120 }, { fn: 'fs/write_file', args: { path: 'marketing/newsletter-2027-01.md' }, result: 'Wrote 4.8 KB', cost: 0, ms: 40 }], calls: [{ ...CLAUDE, cost: 0.0476, input: 9_800, output: 2_210, ms: 31_000, firstToken: 800 }] }] },
  ],
};

// ─── A compare ────────────────────────────────────────────────────────────────

const VARIANT_A = 'Subject: **Winter gear, now 40% off**\n\nThe snow’s still falling, and so are our prices. Through January, our warmest jackets, base layers and boots are up to 40% off: the Ridge Down Parka, the Alpine Shell and the rest of the gear you’ve had your eye on. Not quite right? Returns are free until **Jan 31**.';
const VARIANT_B = 'Subject: **Make room for spring: winter gear up to 40% off**\n\nOur winter clearance starts today. Parkas, shells and boots are marked down up to 40% while sizes last, and every order ships free over $75. Changed your mind? Send it back free until **Jan 31**.';

function compareView(story: { session: SessionId; turns: TurnId[] } | undefined, now: number): unknown {
  if (story === undefined) { return undefined; }
  const turn = story.turns[0];
  const message = (variant: number, text: string) => ChatMessage.parse({
    id: `msg_site_cmp_${String(variant)}`, session: `ses_site_fork_${String(variant)}`, turn: `trn_site_fork_${String(variant)}`, author: 'act_agent', role: 'assistant', status: 'done',
    parts: [{ type: 'text', text }], runs: [], replyAll: false, answerers: [], createdAt: now - 51 * MINUTE,
  });
  const variant = (index: number, label: string, model: string, spent: number, tokens: number, time: number, text: string) => ({
    variant: index, label, settings: { model: { model } }, session: `ses_site_fork_${String(index)}`, turn: `trn_site_fork_${String(index)}`,
    status: 'done', spent, tokens, startedAt: now - 52 * MINUTE, endedAt: now - 52 * MINUTE + time, time, messages: [message(index, text)], approvals: [],
  });
  return {
    turn, session: story.session, message: 'msg_site_cmp_ask', status: 'done', reserved: 0.25, discarded: [],
    variants: [
      variant(0, 'Claude Sonnet 5', 'anthropic/claude-sonnet-5', 0.0214, 5_870, 8_400, VARIANT_A),
      variant(1, 'GPT-5.5 mini', 'openai/gpt-5.5-mini', 0.0019, 5_410, 3_100, VARIANT_B),
    ],
  };
}

// ─── The data ─────────────────────────────────────────────────────────────────

export function siteData(): Site {
  const all = [...STORIES.personal, ...STORIES.work];
  const made = new Map<string, { session: SessionId; runs: RunId[]; turns: TurnId[] }>();
  const titles = (which: Scene): Set<string> => new Set(STORIES[which].map((story) => story.title));
  const now = Date.now();
  const context = contextOf('act_admin', now);
  const notification = (input: Record<string, unknown>): Notification => Notification.parse({ user: 'act_admin', read: false, pushed: false, ...input });

  const inbox = (): Notification[] => {
    const story = (title: string): { session: SessionId; runs: RunId[] } => made.get(title) ?? { session: 'ses_none', runs: [] };
    if (scene === 'personal') {
      const workshops = story('Kestrel workshops');
      return [
        notification({ id: 'ntf_p1', reason: 'approval-needed', title: 'Add 4 events to your Work calendar', body: 'The Kestrel Labs workshops, each with a reminder the evening before.', link: { run: workshops.runs[0] ?? 'run_none' }, createdAt: now - 40 * MINUTE }),
        notification({ id: 'ntf_p2', reason: 'system-message', tone: 'ok', title: 'Unpaid invoices', body: 'One invoice is past due: Brightline Health, $1,600, 6 days late. The reminder is drafted.', link: { session: story('Q1 invoices').session }, createdAt: now - 2 * HOUR }),
        notification({ id: 'ntf_p3', reason: 'turn-finished', tone: 'ok', title: 'Your Lisbon trip plan is ready', body: 'Apr 8 to 12, a hotel near the venue, and two client dinners near Chiado.', link: { session: story('Plan the Lisbon conference trip').session }, createdAt: now - 5 * HOUR }),
        notification({ id: 'ntf_p4', reason: 'system-message', tone: 'ok', title: 'What’s due this week', body: 'Orchard proposal Wednesday, Tidewater review Thursday, January invoices Friday.', link: { session: story('Proposal for Orchard Studio').session }, read: true, createdAt: now - DAY }),
        notification({ id: 'ntf_p5', reason: 'spend-limit', tone: 'info', title: 'Trip planning reached its $1.00 limit', body: 'The chat paused at its own limit. Raise it or carry on tomorrow.', link: { session: story('Plan the Lisbon conference trip').session }, read: true, createdAt: now - 2 * DAY }),
      ];
    }
    const refund = story('Refund for Jordan Alvarez');
    return [
      notification({ id: 'ntf_w1', reason: 'approval-needed', title: 'Refund 2 orders for Jordan Alvarez', body: 'Refunds the duplicate charges from Nov 28: $318.00 back to the original card.', link: { run: refund.runs[1] ?? 'run_none' }, createdAt: now - 25 * MINUTE }),
      notification({ id: 'ntf_w2', reason: 'context', title: '3 context suggestions to review', body: 'The weekly sweep found a duplicate and a contradiction in Support › Returns.', link: { context: '', tab: 'review' }, createdAt: now - 70 * MINUTE }),
      notification({ id: 'ntf_w3', reason: 'system-message', tone: 'ok', title: 'Daily sales report sent', body: 'Yesterday: $11,940 from 152 orders. Sent to #sales at 8:00 AM.', link: { session: story('November sales').session }, createdAt: now - 3 * HOUR }),
      notification({ id: 'ntf_w4', reason: 'turn-finished', tone: 'ok', title: 'Reorder drafted for Northline Supply', body: '3 jackets will sell out before the Dec 18 delivery. The draft is in purchasing/.', link: { session: story('Restock the winter jackets').session }, read: true, createdAt: now - 3 * HOUR - 10 * MINUTE }),
      notification({ id: 'ntf_w5', reason: 'spend-limit', tone: 'info', title: 'Support team reached 80% of its budget', body: '$160 of $200 this month. Their chats keep going until the limit.', link: { budget: 'bgt_support' }, read: true, createdAt: now - DAY }),
      notification({ id: 'ntf_w6', reason: 'turn-failed', tone: 'failed', title: 'Inventory sync failed', body: 'Northline’s feed timed out at 6:00 AM. It will try again at 7:00 AM.', link: { session: story('Supplier price changes').session }, read: true, createdAt: now - DAY - 2 * HOUR }),
    ];
  };

  return {
    person: PERSON,
    stories: all,
    seeded: (list) => { list.forEach((one, i) => { const title = all[i]?.title; if (title !== undefined) { made.set(title, one); } }); },
    resolve: (path) => path.replace(/\{story:([^}]+)\}/g, (_, title: string) => `/chat/${made.get(title)?.session ?? 'missing'}`)
      .replace(/\{run:([^}:]+):(\d+)\}/g, (_, title: string, n: string) => `/run/${made.get(title)?.runs[Number(n)] ?? 'missing'}`)
      .replace(/\{compare:([^}]+)\}/g, (_, title: string) => `/chat/${made.get(title)?.session ?? 'missing'}?compare=${made.get(title)?.turns[0] ?? 'missing'}`)
      .replace(/\{tree:([^}]+)\}/g, (_, title: string) => `/chat/${made.get(title)?.session ?? 'missing'}/turn/${made.get(title)?.turns[0] ?? 'missing'}/tree`),
    answer: (endpoint, _body, own) => {
      // the generated answers these would get are not valid (or never end)
      if (endpoint === 'hubCapabilities') { return { capabilities: ['store.sqlite', 'files.local', 'queue.store', 'marketplace.public'], seats: 1, notices: [] }; }
      const fromSchedule = scheduleAnswer(scene, endpoint, _body, now);
      if (fromSchedule !== undefined) { return fromSchedule; }
      const fromContext = context(scene, endpoint, _body);
      if (fromContext !== undefined) { return fromContext; }
      if (endpoint === 'me' && scene === 'personal') { return { ...(own() as Record<string, unknown>), email: PERSONAL_EMAIL }; }
      if (endpoint === 'sessions') {
        const page = own() as { items: { title: string }[] };
        const wanted = titles(scene);
        return { ...page, items: page.items.filter((item) => wanted.has(item.title)) };
      }
      if (endpoint === 'capabilities') {
        const caps = own() as Record<string, unknown>;
        const names = scene === 'personal' ? ['database', 'fs', 'google-calendar', 'schedule', 'widgets', 'web'] : ['database', 'fs', 'google-calendar', 'schedule', 'widgets', 'web', 'mcp'];
        return { ...caps, systems: names.map((name) => ({ name, status: 'connected', enabled: true })), models: MODELS.filter((m) => !m.capabilities.includes('embedding')) };
      }
      if (endpoint === 'runs' && typeof (_body as Record<string, unknown> | undefined)?.['fn'] !== 'string') {
        // every run, then this scene's
        if (_body !== null && typeof _body === 'object') { Object.assign(_body, { limit: 200, cursor: undefined }); }
        const page = own() as { items: { session?: string }[] };
        const wanted = new Set(STORIES[scene].map((story) => made.get(story.title)?.session));
        return { ...page, items: page.items.filter((run) => wanted.has(run.session as SessionId)) };
      }
      if (endpoint === 'compareView') { return compareView(made.get('Winter clearance email'), now); }
      if (endpoint === 'controls') { return { pause: false, cancel: false, uncancellable: [], undoLastTurn: true }; }
      if (endpoint === 'notifications') { return { items: inbox() }; }
      if (endpoint === 'signIn' && scene === 'personal') {
        const tokens = own() as { user: Record<string, unknown> };
        return { ...tokens, user: { ...tokens.user, email: PERSONAL_EMAIL } };
      }
      return adminAnswer(scene, endpoint, _body, own, now);
    },
    pages: async (base) => schedulePages(base),
  };
}

/** Opens the chat's model picker (the composer's model chip). */
async function openModels(page: Page): Promise<void> {
  await page.click('[data-testid="model-chip"]');
}

export const SHOTS: readonly Shot[] = [
  // personal
  { id: 'personal-chat-chart', scene: 'personal', path: '{story:Billing by client}', phone: true },
  { id: 'personal-approval', scene: 'personal', path: '{story:Kestrel workshops}', phone: true },
  { id: 'personal-schedule', scene: 'personal', path: '/s/schedule/calendar' },
  { id: 'personal-inbox', scene: 'personal', path: '/inbox', phone: true },
  { id: 'personal-context', scene: 'personal', path: '/context' },
  { id: 'personal-models', scene: 'personal', path: '{story:Plan the Lisbon conference trip}', prepare: openModels },
  { id: 'personal-budgets', scene: 'personal', path: '/admin/limits' },
  { id: 'personal-providers', scene: 'personal', path: '/admin/models' },
  // work
  { id: 'work-chat-chart', scene: 'work', path: '{story:November sales}', phone: true },
  { id: 'work-approval', scene: 'work', path: '{story:Refund for Jordan Alvarez}', phone: true },
  { id: 'work-inbox', scene: 'work', path: '/inbox', phone: true },
  { id: 'work-tree', scene: 'work', path: '{tree:Restock the winter jackets}', phone: true },
  { id: 'work-compare', scene: 'work', path: '{compare:Winter clearance email}' },
  { id: 'work-fn', scene: 'work', path: '/admin/systems/database/fns/shop.monthly_revenue' },
  { id: 'work-systems', scene: 'work', path: '/admin/systems' },
  { id: 'work-providers', scene: 'work', path: '/admin/models' },
  { id: 'work-models', scene: 'work', path: '/admin/models/models' },
  { id: 'work-budgets', scene: 'work', path: '/admin/limits' },
  { id: 'work-policies', scene: 'work', path: '/admin/policies' },
  { id: 'work-mcp', scene: 'work', path: '/admin/mcps/mcp_cursor' },
  { id: 'work-mcps', scene: 'work', path: '/admin/mcps' },
  { id: 'work-model-calls', scene: 'work', path: '/admin/model-calls' },
  { id: 'work-runs', scene: 'work', path: '/admin/runs' },
  { id: 'work-schedule', scene: 'work', path: '/s/schedule/calendar' },
  { id: 'work-context', scene: 'work', path: '/context' },
  { id: 'work-review', scene: 'work', path: '/context?tab=review' },
];
