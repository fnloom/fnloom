/* eslint-disable @typescript-eslint/consistent-type-assertions, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call -- screenshot fixtures: endpoint bodies read loosely and answers written as the hub's JSON, parsed by the app */
/**
 * The site shots' schedules: the schedule system's calendar page (its client built as the hub serves it) with a scene's
 * schedules (read through `searchFns` and `hub/fns_get`) and their past firings (`schedule/Firing` records).
 */
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SystemPageView, type Json, type ReadFnArgs } from '@fnloom/core';
import { buildClient } from '@fnloom/sdk/build';
import type { MockPages } from '../../packages/web/e2e/mockHub.ts';

type Scene = 'personal' | 'work';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

interface Plan {
  readonly local: string;
  readonly fn: string;
  readonly description: string;
  readonly when: Record<string, unknown>;
  readonly summary: (day: Date) => string;
  readonly cost: number;
}

const PLANS: Record<Scene, readonly Plan[]> = {
  work: [
    { local: 'daily_sales_report', fn: 'database/shop.daily_report', description: 'Yesterday’s sales to #sales at 8:00 AM.', when: { dayOfWeek: [1, 2, 3, 4, 5], times: ['08:00'] }, summary: () => 'Sent: revenue, orders and the top 5 products.', cost: 0.012 },
    { local: 'weekly_report', fn: 'hub/chat', description: 'The Monday report: revenue, returns and late shipments.', when: { dayOfWeek: [1], times: ['09:00'] }, summary: () => 'Report ready: revenue up 9% on last week.', cost: 0.084 },
    { local: 'stock_check', fn: 'database/shop.low_stock', description: 'Flags products with less than 14 days of stock.', when: { dayOfWeek: [1, 3, 5], times: ['07:00'] }, summary: () => '3 products under 14 days of stock.', cost: 0.004 },
    { local: 'inventory_sync', fn: 'mcp/northline.sync_inventory', description: 'Pulls Northline’s stock feed into the shop.', when: { dayOfWeek: [0, 1, 2, 3, 4, 5, 6], times: ['06:00'] }, summary: () => 'Synced 1,284 products.', cost: 0 },
    { local: 'support_digest', fn: 'hub/chat', description: 'Friday digest of the week’s support themes.', when: { dayOfWeek: [5], times: ['16:00'] }, summary: () => 'Digest sent to the support team.', cost: 0.11 },
  ],
  personal: [
    { local: 'due_this_week', fn: 'hub/chat', description: 'Monday: what’s due this week, from your calendar and notes.', when: { dayOfWeek: [1], times: ['08:30'] }, summary: () => '3 things due: a proposal, a review and invoices.', cost: 0.02 },
    { local: 'unpaid_invoices', fn: 'database/invoices.unpaid', description: 'Friday: invoices past due, with reminders drafted.', when: { dayOfWeek: [5], times: ['16:00'] }, summary: () => '1 invoice past due; reminder drafted.', cost: 0.006 },
    { local: 'inbox_digest', fn: 'hub/chat', description: 'Daily: a digest of client email that needs you.', when: { dayOfWeek: [1, 2, 3, 4, 5], times: ['09:00'] }, summary: () => '4 emails need a reply today.', cost: 0.008 },
    { local: 'time_log', fn: 'schedule/remind', description: 'Log today’s hours, weekdays at 6 PM.', when: { dayOfWeek: [1, 2, 3, 4, 5], times: ['18:00'] }, summary: () => 'Reminder sent.', cost: 0 },
    { local: 'month_end', fn: 'schedule/remind', description: 'Send the month’s invoices on the 28th.', when: { dayOfMonth: [28], times: ['10:00'] }, summary: () => 'Reminder sent.', cost: 0 },
  ],
};

/** The viewer's zone (the script's clock) and its offset east of UTC in hours: the schedules run in it, so the calendar's times read as set. */
let ZONE = 'Etc/UTC';
let OFFSET = 0;
export function setZone(zone: string, offset: number): void { ZONE = zone; OFFSET = offset; }

function storedOf(plan: Plan, now: number): Json {
  return {
    fn: `schedule/${plan.local}`, kind: 'schedule/schedule', description: plan.description, version: 3, owner: 'act_admin', available: true,
    payload: { fn: plan.fn, when: plan.when, zone: ZONE, args: { kind: 'new', type: { name: 'obj' }, value: {} }, notify: 'always', overlap: 'skip', missed: 'latest', runsAllowed: { at: now - 20 * DAY, by: 'act_admin' } },
  } as unknown as Json;
}

/** The firings of the last 3 weeks: each planned time that has passed, mostly ran, one failed. */
function firings(scene: Scene, from: number, to: number, now: number): Json[] {
  const out: Json[] = [];
  let n = 0;
  for (const plan of PLANS[scene]) {
    const days = (plan.when['dayOfWeek'] as number[] | undefined) ?? [];
    const months = (plan.when['dayOfMonth'] as number[] | undefined) ?? [];
    const [hh, mm] = String((plan.when['times'] as string[])[0]).split(':').map(Number);
    for (let t = now - 21 * DAY; t < now; t += DAY) {
      // the day in the schedule's zone
      const local = new Date(t + OFFSET * HOUR);
      if (!days.includes(local.getUTCDay()) && !months.includes(local.getUTCDate())) { continue; }
      const at = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), (hh ?? 0) - OFFSET, mm ?? 0);
      if (at >= now || at < from || at >= to) { continue; }
      const failed = plan.local === 'inventory_sync' && now - at < 1.2 * DAY;
      const key = `${local.toISOString().slice(0, 10)}T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
      n += 1;
      out.push({
        id: `rec_site_fire_${String(n)}`, type: 'schedule/Firing', owner: 'act_admin', title: `schedule/${plan.local}`, version: 1, createdAt: at, updatedAt: at + 30_000,
        value: {
          schedule: `schedule/${plan.local}`, version: 3, at, key, manual: false, status: failed ? 'failed' : 'ran', run: `run_site_fire_${String(n)}`, args: {},
          startedAt: at + 400, endedAt: at + 28_000, cost: plan.cost, summary: failed ? 'Northline’s feed timed out; it will try again tomorrow.' : plan.summary(local), notified: true,
        },
      });
    }
  }
  return out.sort((a, b) => (a as { createdAt: number }).createdAt - (b as { createdAt: number }).createdAt);
}

/** The schedule pages, and the answers their reads need. */
export async function schedulePages(base: MockPages): Promise<MockPages> {
  const outDir = join(tmpdir(), 'fnloom-site-shots-clients', 'schedule');
  await buildClient({ entry: fileURLToPath(new URL('../../systems/schedule/client/index.ts', import.meta.url)), outDir });
  const client = { url: '/api/mock-clients/schedule/index.js', hash: 'site' };
  // the schedule contract's pages (`systems/schedule/shared/index.ts`), written out: its module needs dayspan, which Vite's SSR can't load
  const declared = [
    { segment: 'calendar', title: 'Schedule', description: 'Your scheduled runs on a calendar.', icon: 'calendar', nav: 'main', component: 'CalendarPage' },
    { segment: 'item', title: 'Schedule', description: 'One schedule: when it runs, its history, and its controls.', nav: 'hidden', component: 'SchedulePage' },
    { segment: 'all', title: 'All schedules', description: 'Every schedule on the hub, by owner, with pause.', nav: 'hidden', access: 'admin', component: 'AllSchedulesPage' },
  ];
  const pages = declared.map((page) => SystemPageView.parse({ ...page, system: 'schedule', client }));
  return {
    ...base,
    pages: [...base.pages, ...pages],
    clients: { ...base.clients, 'schedule/index.js': join(outDir, 'index.js'), 'schedule/index.css': join(outDir, 'index.css') },
    read: (args: ReadFnArgs) => base.read(args),
  };
}

/** A schedule endpoint's answer in the scene, or undefined. */
export function scheduleAnswer(scene: Scene, endpoint: string, body: unknown, now: number): unknown {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- each endpoint's own body
  const data = body as any;
  if (endpoint === 'searchFns' && Array.isArray(data?.kinds) && data.kinds.includes('schedule/schedule')) {
    return { items: PLANS[scene].map((plan) => ({ item: 'fn', name: `schedule/${plan.local}`, system: 'schedule', description: plan.description, kind: 'schedule/schedule', mode: 'write', signature: `${plan.local}()`, available: true })) };
  }
  if (endpoint === 'readFn' && data?.fn === 'hub/fns_get') {
    const plan = PLANS[scene].find((one) => `schedule/${one.local}` === data.args?.fn);
    return plan === undefined ? undefined : storedOf(plan, now);
  }
  if (endpoint === 'records' && data?.type === 'schedule/Firing') {
    const filters: { field: string; op: string; value: unknown }[] = data.query?.filters ?? [];
    const from = Number(filters.find((f) => f.field === 'at' && f.op === 'gte')?.value ?? 0);
    const to = Number(filters.find((f) => f.field === 'at' && f.op === 'lt')?.value ?? Number.MAX_SAFE_INTEGER);
    const items = firings(scene, from, to, now);
    return { items };
  }
  return undefined;
}
