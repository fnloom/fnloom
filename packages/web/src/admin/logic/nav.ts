/**
 * The admin nav: one entry per section, in the order `AdminSection` lists them, and which one is current; and the
 * sections in groups, so the strip holds a handful of links at any width (the open group shows its sections). The
 * live systems' admin pages (`area: 'admin'`, `nav: 'main'`, such as the mcp system's MCP servers) join the Systems
 * group after the hub's own sections, and leave it when their system is switched off or removed.
 */
import type { SystemPageView } from '@fnloom/core';
import type { RouteLocationRaw } from 'vue-router';
import { links, ROUTES, type RouteName } from '../../app/routes.ts';
import type { IconName } from '../../ui/index.ts';
import { pageIcon } from '../../system-pages/logic.ts';
import { AdminSection } from '../sections.ts';

/** One entry of the admin nav: a section of the hub's own, or a system's admin page (`<system>-<segment>`). */
export interface AdminNavEntry {
  readonly id: AdminSection | `${string}-${string}`;
  readonly label: string;
  readonly icon: IconName;
  readonly to: RouteLocationRaw;
  readonly active: boolean;
  /** A count on the entry; hidden when 0. */
  readonly count: number;
  /** A short word beside the label ("Pro" on a locked page fnloom Pro adds, `pro/`). */
  readonly tag?: string;
}

const SECTIONS = {
  systems: { label: 'Systems', icon: 'server', to: links.systems(), routes: [ROUTES.systems, ROUTES.system, ROUTES.review, ROUTES.instance] },
  fns: { label: 'Fns', icon: 'fn', to: links.fns(), routes: [ROUTES.fns, ROUTES.fn] },
  graph: { label: 'Graph', icon: 'tree', to: links.graph(), routes: [ROUTES.graph] },
  models: { label: 'Models', icon: 'sparkles', to: links.models(), routes: [ROUTES.models] },
  limits: { label: 'Budgets', icon: 'coins', to: links.limits(), routes: [ROUTES.limits] },
  people: { label: 'People', icon: 'users', to: links.people(), routes: [ROUTES.people] },
  policies: { label: 'Policies', icon: 'shield', to: links.policies(), routes: [ROUTES.policies] },
  'actor-settings': { label: 'Actor settings', icon: 'users', to: links.actorSettings(), routes: [ROUTES.actorSettings] },
  'chat-settings': { label: 'Chat settings', icon: 'chat', to: links.chatSettings(), routes: [ROUTES.chatSettings] },
  runs: { label: 'Runs', icon: 'play', to: links.runs(), routes: [ROUTES.runs] },
  'model-calls': { label: 'Model calls', icon: 'cpu', to: links.modelCalls(), routes: [ROUTES.modelCalls, ROUTES.llmCalls] },
  workers: { label: 'Workers', icon: 'cpu', to: links.adminWorkers(), routes: [ROUTES.adminWorkers] },
  events: { label: 'Catalog', icon: 'list', to: links.adminEvents(), routes: [ROUTES.adminEvents] },
  'event-log': { label: 'Log', icon: 'timeline', to: links.adminEventLog(), routes: [ROUTES.adminEventLog, ROUTES.adminEvent] },
  listeners: { label: 'Listeners', icon: 'users', to: links.adminEventListeners(), routes: [ROUTES.adminEventListeners] },
  webhooks: { label: 'Webhooks', icon: 'link', to: links.adminWebhooks(), routes: [ROUTES.adminWebhooks] },
  'event-settings': { label: 'Settings', icon: 'settings', to: links.adminEventSettings(), routes: [ROUTES.adminEventSettings] },
  mcps: { label: 'Hub MCP', icon: 'link', to: links.mcps(), routes: [ROUTES.mcps, ROUTES.mcp] },
  vault: { label: 'Vault', icon: 'key', to: links.adminVault(), routes: [ROUTES.adminVault, ROUTES.adminVaultEntry] },
} as const satisfies Record<AdminSection, { label: string; icon: IconName; to: RouteLocationRaw; routes: readonly RouteName[] }>;

const isRouteName = (name: unknown): name is RouteName => typeof name === 'string' && Object.values<string>(ROUTES).includes(name);

/** Where the admin area is now: its route's name, and a system admin page's system and segment. */
export interface AdminHere {
  readonly name?: unknown;
  readonly params?: Readonly<Record<string, unknown>>;
}

/**
 * The entries on this route. `counts` puts a number on a section (pairing requests on Systems); `also` names more
 * routes a section is current on (an extension's People tab keeps People current).
 */
export function adminNav(route: AdminHere, counts: Partial<Record<AdminSection, number>> = {}, also: Partial<Record<AdminSection, readonly string[]>> = {}): AdminNavEntry[] {
  const current = isRouteName(route.name) ? route.name : undefined;
  const named = typeof route.name === 'string' ? route.name : undefined;
  return AdminSection.options.map((id) => {
    const section = SECTIONS[id];
    const routes: readonly RouteName[] = section.routes;
    const active = (current !== undefined && routes.includes(current)) || (named !== undefined && (also[id]?.includes(named) ?? false));
    return { id, label: section.label, icon: section.icon, to: section.to, active, count: counts[id] ?? 0 };
  });
}

/**
 * The admin nav entries the live systems' admin pages add: the `main` ones of the admin area, in the order the hub lists
 * them. One is current on its own page and the paths under it.
 */
export function adminPageEntries(route: AdminHere, pages: readonly SystemPageView[]): AdminNavEntry[] {
  const here = route.name === ROUTES.adminSystemPage ? route.params : undefined;
  return pages.filter((page) => page.area === 'admin' && page.nav === 'main').map((page) => ({
    id: `${page.system}-${page.segment}`, label: page.title, icon: pageIcon(page.icon), to: links.systemPage(page.system, page.segment, [], {}, 'admin'),
    active: here?.['system'] === page.system && here['page'] === page.segment, count: 0,
  }));
}

/** A group of the admin nav: its sections, the first one where its link goes. */
export interface AdminNavGroup {
  readonly id: string;
  readonly label: string;
  readonly icon: IconName;
  readonly to: RouteLocationRaw;
  /** Whether one of its sections is current. */
  readonly active: boolean;
  /** Its sections' counts together; hidden when 0. */
  readonly count: number;
  readonly entries: readonly AdminNavEntry[];
}

/** The groups, each naming its sections; together they hold every section once, in `AdminSection` order. */
const GROUPS = [
  { id: 'systems', label: 'Systems', icon: 'server', sections: ['systems', 'graph'] },
  { id: 'fns', label: 'Fns', icon: 'fn', sections: ['fns'] },
  { id: 'models', label: 'Models', icon: 'sparkles', sections: ['models', 'limits'] },
  { id: 'people', label: 'People', icon: 'users', sections: ['people'] },
  { id: 'rules', label: 'Rules', icon: 'shield', sections: ['policies', 'actor-settings', 'chat-settings', 'vault'] },
  { id: 'activity', label: 'Activity', icon: 'play', sections: ['runs', 'model-calls', 'workers'] },
  { id: 'events', label: 'Events', icon: 'timeline', sections: ['events', 'event-log', 'listeners', 'webhooks', 'event-settings'] },
  { id: 'mcps', label: 'Hub MCP', icon: 'link', sections: ['mcps'] },
] as const satisfies readonly { id: string; label: string; icon: IconName; sections: readonly [AdminSection, ...AdminSection[]] }[];

/** A group of the admin nav, by its id. */
export type AdminGroupId = (typeof GROUPS)[number]['id'];

/** The admin nav's groups, in order. */
export const ADMIN_GROUPS: readonly AdminGroupId[] = GROUPS.map((group) => group.id);

/** An admin nav entry an extension adds (`extensions/`): in one of the groups, or (no group) a group of its own at the end. */
export interface ExtraAdminEntry {
  readonly entry: AdminNavEntry;
  readonly group: AdminGroupId | undefined;
}

/**
 * What extensions add to the admin nav: their entries, the routes that keep a section current, and the sections left
 * out (People, until an extension adds a People tab: a hub for one person has no People page).
 */
export interface AdminNavExtras {
  readonly entries: readonly ExtraAdminEntry[];
  readonly also: Partial<Record<AdminSection, readonly string[]>>;
  readonly hidden?: readonly AdminSection[];
}

const NO_EXTRAS: AdminNavExtras = { entries: [], also: {}, hidden: ['people'] };

/**
 * The entries on this route in their groups; the live systems' admin pages (`pages`) join the Systems group, and
 * extensions' entries (`extras`) join the group they name or, naming none, follow the hub's groups each as its own.
 */
export function adminNavGroups(route: AdminHere, counts: Partial<Record<AdminSection, number>> = {}, pages: readonly SystemPageView[] = [], extras: AdminNavExtras = NO_EXTRAS): AdminNavGroup[] {
  const hidden = new Set<string>(extras.hidden ?? []);
  const entries = new Map(adminNav(route, counts, extras.also).filter((entry) => !hidden.has(entry.id)).map((entry) => [entry.id, entry]));
  const added = adminPageEntries(route, pages);
  const joined = (id: AdminGroupId): AdminNavEntry[] => extras.entries.flatMap((extra) => (extra.group === id ? [extra.entry] : []));
  const hub = GROUPS.flatMap((group) => {
    const members = [...group.sections.flatMap((id) => entries.get(id) ?? []), ...(group.id === 'systems' ? added : []), ...joined(group.id)];
    // a group with nothing left in it (People on a hub for one person) isn't shown
    if (members.length === 0) return [];
    return [{
      id: group.id, label: group.label, icon: group.icon, to: members[0]?.to ?? SECTIONS[group.sections[0]].to,
      active: members.some((entry) => entry.active), count: members.reduce((sum, entry) => sum + entry.count, 0), entries: members,
    }];
  });
  const own = extras.entries.flatMap(({ entry, group }): AdminNavGroup[] => (group === undefined
    ? [{ id: entry.id, label: entry.label, icon: entry.icon, to: entry.to, active: entry.active, count: entry.count, entries: [entry] }]
    : []));
  return [...hub, ...own];
}
