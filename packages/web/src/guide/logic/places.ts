/**
 * The map of the app for the Setup guide's "Where everything lives" step: every place, grouped as the app groups them
 * (the sidebar, the menu under your name, Admin's groups, Settings' sections), each with one line on what it is for and a link. Admin places
 * are for admins; a place fnloom Pro or Enterprise adds names its feature in `pro/catalog.ts`, so a hub without it shows it
 * locked.
 */
import type { RouteLocationRaw } from 'vue-router';
import { links } from '../../app/routes.ts';
import type { IconName } from '../../ui/index.ts';

/** One place in the app. */
export interface Place {
  readonly id: string;
  readonly label: string;
  readonly icon: IconName;
  readonly about: string;
  readonly to: RouteLocationRaw;
  /** Only admins see it. */
  readonly admin?: boolean;
  /** The feature from `pro/catalog.ts` that brings it, when fnloom Pro or Enterprise does. */
  readonly feature?: string;
}

/** A group of places. */
export interface PlaceGroup {
  readonly id: string;
  readonly title: string;
  readonly about: string;
  readonly places: readonly Place[];
}

/** Every place, in groups. */
export const PLACES: readonly PlaceGroup[] = [
  {
    id: 'sidebar', title: 'In the sidebar', about: 'What everyone uses day to day.',
    places: [
      { id: 'chat', label: 'Chat', icon: 'chat', about: 'Ask for things in plain words; every chat keeps its own settings, model and cost.', to: links.chat() },
      { id: 'inbox', label: 'Inbox', icon: 'inbox', about: 'What needs you: approvals, questions from running work, and notifications.', to: links.inbox() },
      { id: 'resources', label: 'Resources', icon: 'layers', about: 'Files, pages and uploads the hub keeps, from every system, to read or add to a chat.', to: links.resources() },
      { id: 'context', label: 'Context', icon: 'book', about: 'Guides, rules and memories the agent reads, in groups, with their sources and review.', to: links.context() },
      { id: 'data', label: 'Data', icon: 'database', about: 'Records systems keep (notes, tables, saved charts), to browse and change.', to: links.data() },
      { id: 'my-fns', label: 'My fns', icon: 'fn', about: 'The fns you saved, and new llm fns.', to: links.myFns() },
      { id: 'vault', label: 'Vault', icon: 'key', about: 'Keys and account ids fns need, sealed: fns use them without ever seeing them.', to: links.vault() },
    ],
  },
  {
    id: 'menu', title: 'Under your name', about: 'The menu at the foot of the sidebar (on a phone, open the menu first): Settings and Sign out are here too.',
    places: [
      { id: 'guides', label: 'Guides', icon: 'book-open', about: 'This guide and the tours of each part.', to: links.guides() },
    ],
  },
  {
    id: 'admin', title: 'Admin', about: 'The hub’s own settings, for admins.',
    places: [
      { id: 'systems', label: 'Systems', icon: 'server', about: 'Installed systems, their config, review and logs; Browse systems for the marketplace.', to: links.systems(), admin: true },
      { id: 'fns', label: 'Fns', icon: 'fn', about: 'Every fn on the hub with its calls, cost and settings.', to: links.fns(), admin: true },
      { id: 'models', label: 'Models', icon: 'sparkles', about: 'Providers, the model list, roles, categories, limits and pools.', to: links.models('providers'), admin: true },
      { id: 'budgets', label: 'Budgets', icon: 'coins', about: 'Spending limits for the hub, people, chats and messages; priorities and ceilings.', to: links.limits(), admin: true },
      { id: 'people', label: 'People', icon: 'users', about: 'Who can sign in, their groups and how they sign in.', to: links.people(), admin: true, feature: 'people' },
      { id: 'policies', label: 'Policies', icon: 'shield', about: 'What runs without asking, what asks whom, and what never runs.', to: links.policies(), admin: true },
      { id: 'chat-settings', label: 'Chat settings', icon: 'chat', about: 'Defaults, locks and hidden settings for everyone’s chats.', to: links.chatSettings(), admin: true },
      { id: 'activity', label: 'Runs and model calls', icon: 'play', about: 'Every run and every model call, with what it cost and why.', to: links.runs(), admin: true },
      { id: 'mcps', label: 'Hub MCP', icon: 'link', about: 'This hub’s tools for Claude Code and other MCP clients.', to: links.mcps(), admin: true },
    ],
  },
  {
    id: 'settings', title: 'Settings', about: 'Yours, on this device or every device; the hub’s for admins.',
    places: [
      { id: 'appearance', label: 'Appearance', icon: 'palette', about: 'Theme, sidebar and how much of each answer’s work you see.', to: links.settings('appearance') },
      { id: 'app', label: 'App', icon: 'download', about: 'Install the app, and use it on your phone.', to: links.settings('app') },
      { id: 'notifications', label: 'Notifications', icon: 'bell', about: 'Notifications on this device, and which chats may notify you.', to: links.settings('notifications') },
      { id: 'account', label: 'Account', icon: 'user', about: 'How you sign in, your time zone, your spending and chat compaction.', to: links.settings('account') },
      { id: 'connections', label: 'Connections', icon: 'link', about: 'The accounts you connected.', to: links.settings('connections') },
      { id: 'hub', label: 'Hub', icon: 'settings', about: 'The hub’s name, time zone, secure address and what people see.', to: links.settings('hub'), admin: true },
      { id: 'updates', label: 'Updates', icon: 'refresh', about: 'New versions of fnloom.', to: links.settings('updates'), admin: true },
      { id: 'license', label: 'License', icon: 'key', about: 'fnloom Pro or Enterprise, and what it comes with.', to: links.settings('license'), admin: true },
    ],
  },
];

/** The places a person sees: admin places for admins only, empty groups left out. */
export function placesFor(admin: boolean): PlaceGroup[] {
  return PLACES.map((group) => ({ ...group, places: group.places.filter((place) => admin || place.admin !== true) })).filter((group) => group.places.length > 0);
}
