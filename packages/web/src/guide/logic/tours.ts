/**
 * The topic tours (`docs/plans/setup-guide.md` § 2): each one a list of steps over the real pages, saying what each
 * piece is and how it connects to the others. A step names its page (`to`, made with `links`, so it can't name a page
 * that doesn't exist), the element it points at (`target`, a `data-testid` on that page; the page's header when none
 * fits), and for a piece fnloom Pro or Enterprise adds, its feature in `pro/catalog.ts`, so a hub without it shows the
 * step locked with what unlocks it. To add a tour, add an entry here: the unit tests check every target is in the app.
 */
import type { GuideProgress, GuideTourId } from '@fnloom/core';
import type { RouteLocationRaw } from 'vue-router';
import { links } from '../../app/routes.ts';
import type { IconName } from '../../ui/index.ts';

/** The element a step points at when nothing on its page fits better: the page's title and description. */
export const PAGE_HEAD = 'page-head';

/** One step of a tour. */
export interface TourStep {
  readonly title: string;
  /** What it is and how it connects, in a sentence or three (markdown's `**bold**` only). */
  readonly body: string;
  /** The page it is on; absent stays where the tour is. */
  readonly to?: RouteLocationRaw;
  /** The `data-testid` of the element it points at. */
  readonly target?: string;
  /** Only admins see this step. */
  readonly admin?: boolean;
  /** The feature from `pro/catalog.ts` that brings it, when fnloom Pro or Enterprise does. */
  readonly feature?: string;
}

/** One tour. */
export interface Tour {
  readonly id: GuideTourId;
  readonly title: string;
  /** One line on what it covers, for the Guides page. */
  readonly summary: string;
  readonly icon: IconName;
  /** Only admins see it (its pages are all admin pages). */
  readonly admin?: boolean;
  readonly steps: readonly TourStep[];
}

/** Every tour, in the order the Guides page lists them. */
export const TOURS: readonly Tour[] = [
  {
    id: 'people', title: 'People and permissions', icon: 'users',
    summary: 'Roles, people and groups, and how policies, chat settings and context groups decide who may do what.',
    steps: [
      {
        title: 'Admin or member', to: links.settings('account'), target: 'account-facts',
        body: 'Everyone on a hub is an **admin**, who sets the hub up and sees everything, or a **member**, who uses it. Your role and your groups show here.',
      },
      {
        title: 'People and groups', to: links.people(), target: PAGE_HEAD, admin: true, feature: 'people',
        body: 'Admins add people, put them in **groups**, and choose how each signs in. Groups are what every other rule names: a budget, a policy, a chat setting lock or a context group can apply to a group rather than one person at a time.',
      },
      {
        title: 'Policies', to: links.policies(), target: 'new-policy', admin: true,
        body: 'A **policy** says, for a fn or a whole system, whether it runs without asking, asks someone first (you, an admin, a group), or never runs. Policies can apply to everyone, a group or one person; the most specific wins.',
      },
      {
        title: 'Chat settings', to: links.chatSettings(), target: 'chat-policy', admin: true,
        body: 'Give any chat setting a default, **lock** it, or hide it, for everyone or for some people or groups. Everyone’s rules apply first, then a group’s, then a person’s own.',
      },
      {
        title: 'Context groups', to: links.context(), target: 'group-tree',
        body: 'Context lives in **groups**, each with three levels: who may view it, who may add to it, and who manages it. Your own group is yours; shared ones are for everyone their rules let in.',
      },
      {
        title: 'Keys in the Vault', to: links.adminVault(), target: PAGE_HEAD, admin: true,
        body: 'A key a fn needs is a **Vault** entry: one shared key an admin sets, or each person’s own. Each entry says who may use it and which hosts it may be sent to, so permissions reach secrets too.',
      },
    ],
  },
  {
    id: 'budgets', title: 'Budgets and spending', icon: 'coins', admin: true,
    summary: 'Where money goes and how it is capped: budgets, priorities, limits per turn, what people see, and the ledger.',
    steps: [
      {
        title: 'Budgets', to: links.limits('budgets'), target: 'tab-budgets',
        body: 'A **budget** caps spend, tokens or model calls for the hub, a person, a group, a chat or one message, by the day or month. It covers every model call: chats, summaries and the hub’s own work, charged to the person it serves.',
      },
      {
        title: 'Priorities', to: links.limits('priorities'), target: 'tab-priorities',
        body: '**Priorities** say whose work goes first when many things wait for the same model: a person’s chat before background work, say.',
      },
      {
        title: 'What applies to someone', to: links.limits('resolved'), target: 'tab-resolved',
        body: '**Resolved** shows the budgets and priority a person’s next message would get, from every level at once, so you can check how the rules add up.',
      },
      {
        title: 'Turns and subagents', to: links.limits('ceilings'), target: 'tab-ceilings',
        body: 'Each message’s work has its own time, spend and step limits, and so does each subagent. Here are their defaults, and the ceilings an admin may set over what a chat asks for.',
      },
      {
        title: 'What people see', to: links.settings('hub'), target: 'spending-visibility-card',
        body: 'Choose whether people who aren’t admins see nothing of what models cost, their own spending, or that and their limits.',
      },
      {
        title: 'The cost warning', to: links.settings('hub'), target: 'request-warning-card',
        body: 'Set an amount, and a quiet line above the message box says when sending a message may cost more than that.',
      },
      {
        title: 'Spend by provider and model', to: links.models('providers'), target: 'tab-providers',
        body: 'The **Providers** and **Models** tabs show what each provider and model cost over a period, with calls, failures and tokens.',
      },
      {
        title: 'The ledger', to: links.modelCalls(), target: PAGE_HEAD,
        body: 'Every figure comes from one place: the cost each **model call** recorded. Here is every call, with its purpose, who it served and what it cost, so every total in the app can be traced back.',
      },
    ],
  },
  {
    id: 'approvals', title: 'Approvals and rules', icon: 'shield',
    summary: 'What runs on its own, what asks first, and where the asks wait.',
    steps: [
      {
        title: 'Your Inbox', to: links.inbox(), target: 'inbox-filter',
        body: 'When the agent wants to change or send something and a rule says to ask, the ask shows in the chat and here, in your **Inbox**, with notifications and questions from work running in the background.',
      },
      {
        title: 'Policies decide', to: links.policies(), target: 'new-policy', admin: true,
        body: 'A **policy** decides for a fn, a system or everything: run without asking, ask someone, or never run. A chat’s mode (read only, ask, auto) works inside what the policies allow.',
      },
      {
        title: 'Work that waits', to: links.waitingRuns(), target: 'needs-approval', admin: true,
        body: 'Every **run** that waits for an approval is listed here, with who asked and what it would do; answer it from its page.',
      },
      {
        title: 'Settings per person', to: links.actorSettings(), target: PAGE_HEAD, admin: true,
        body: 'Systems can declare **settings** that differ per person or group, such as which folder is someone’s home. Set them here.',
      },
      {
        title: 'Locked chat settings', to: links.chatSettings(), target: 'chat-policy', admin: true,
        body: 'An admin can lock a chat setting, such as the mode, so no chat can loosen it.',
      },
    ],
  },
  {
    id: 'context', title: 'Context and owners', icon: 'book',
    summary: 'How context is kept, who owns it, where it comes from, and how to check what the agent finds.',
    steps: [
      {
        title: 'Items', to: links.context(), target: 'context-list',
        body: 'Each **item** is one question and its answer, with when it applies. The hub picks the items that fit each message and gives them to the agent.',
      },
      {
        title: 'Groups and owners', to: links.context(), target: 'group-tree',
        body: 'Every item has an **owner** (a person or group) and a home **group**. Pick a group to see its items; its settings say who may view, add and manage.',
      },
      {
        title: 'Review', to: links.context({ tab: 'review' }), target: 'tab-review',
        body: '**Review** lists what waits for you to decide: proposed changes, possible duplicates, answers that contradict each other, and new items waiting for approval.',
      },
      {
        title: 'Sources', to: links.context({ tab: 'sources' }), target: 'tab-sources',
        body: 'A **source** keeps a set of files as context and in step with where they come from: a folder, a zip or files you pick. You choose which kinds of file go in; a removed file takes its items with it.',
      },
      {
        title: 'Search and crawl', to: links.context({ tab: 'search' }), target: 'tab-search',
        body: 'Ask a question and see exactly what the agent would find, with each hit’s scores and why it was loaded or left out.',
      },
    ],
  },
  {
    id: 'systems', title: 'Systems and the marketplace', icon: 'server', admin: true,
    summary: 'Installing systems, reviewing what they offer, their config, and MCP servers.',
    steps: [
      {
        title: 'Your systems', to: links.systems(), target: 'systems',
        body: 'Every installed **system**, with its status. Open one for its config, its fns, context and types, its logs, and where it keeps its data.',
      },
      {
        title: 'Install', to: links.systems(), target: 'open-install',
        body: 'Install from the marketplace, a zip, npm, a folder or git. Every system pairs with the hub with its own key.',
      },
      {
        title: 'Browse systems', to: links.marketplace(), target: 'marketplace-search',
        body: 'The **marketplace** lists published systems. Each one is checked against the marketplace’s signature, and you see what it can do before it installs.',
      },
      {
        title: 'Review, then Go live', to: links.marketplace(), target: 'listings',
        body: 'A new system, and a new version that offers more, waits for an admin’s **review**: nothing it adds can be used until you press **Go live**, and you can leave any fn of it off.',
      },
      {
        title: 'Every fn', to: links.fns(), target: PAGE_HEAD,
        body: '**Fns** lists what all systems offer, with each one’s calls, cost and whether it can run now.',
      },
    ],
  },
  {
    id: 'notifications', title: 'Notifications', icon: 'bell',
    summary: 'Where the hub tells you things, on this device and in the Inbox, and what chats may send.',
    steps: [
      {
        title: 'The Inbox', to: links.inbox(), target: 'inbox-filter',
        body: 'Everything that needs you lands in the **Inbox**: approvals, questions, and notes from chats and the hub.',
      },
      {
        title: 'This device', to: links.settings('notifications'), target: 'push-card',
        body: 'Turn on notifications for this device to hear about them while the app is closed. Each device is set on its own, and needs the hub’s secure address.',
      },
      {
        title: 'Chats that notify you', to: links.settings('notifications'), target: 'chat-notices-card',
        body: 'Ask a chat to tell you when something is done, and it can. Choose where (your devices, the Inbox, or neither) and your quiet hours.',
      },
      {
        title: 'For everyone', to: links.settings('hub'), target: 'notify-me-card', admin: true,
        body: 'Admins switch chat notifications on or off for everyone or some groups, and cap how many a chat may send.',
      },
    ],
  },
  {
    id: 'hub-mcp', title: 'Hub MCP and Claude Code', icon: 'link', admin: true,
    summary: 'Give Claude Code, or any MCP client, this hub’s tools under its rules.',
    steps: [
      {
        title: 'A hub MCP', to: links.mcps(), target: 'new-mcp',
        body: 'A **hub MCP** is an address other tools connect to. It exposes only the systems, fns and context its rules include, and every call through it is a run on the hub as the person it runs as, with their budgets and approvals.',
      },
      {
        title: 'Your hub MCPs', to: links.mcps(), target: PAGE_HEAD,
        body: 'Open one for its rules, a preview of what it exposes, the command that connects a Claude Code session, and its activity.',
      },
      {
        title: 'The Claude system', to: links.marketplace(), target: 'marketplace-search',
        body: 'The **Claude Code** system runs Claude Code sessions from the hub, and can give them a hub MCP’s tools with a short-lived token for each session.',
      },
    ],
  },
  {
    id: 'models', title: 'Models and roles', icon: 'sparkles', admin: true,
    summary: 'Providers, the model list, which model does which job, and the limits on each.',
    steps: [
      {
        title: 'Providers', to: links.models('providers'), target: 'tab-providers',
        body: 'Each **provider** is an account the hub calls models through. Add one with its key and **Test** it before saving.',
      },
      {
        title: 'Models', to: links.models('models'), target: 'tab-models',
        body: 'Every model your providers offer, with prices, context size and what it can do. The list updates itself daily.',
      },
      {
        title: 'Roles', to: links.models('roles'), target: 'tab-roles',
        body: 'A **role** is a job the hub needs a model for: the chat, quick decisions, summaries, suggestions, pictures, dictation. A role without a model of its own uses the chat model.',
      },
      {
        title: 'Search meaning', to: links.models('roles'), target: 'embedder-row',
        body: 'The embedding model search by meaning uses: EmbeddingGemma with Ollama on this machine, or a provider’s embedding model.',
      },
      {
        title: 'Categories', to: links.models('categories'), target: 'tab-categories',
        body: 'A **category** is a named list of models to try in order, for llm fns and agents that shouldn’t depend on one model.',
      },
      {
        title: 'Limits and pools', to: links.models('limits'), target: 'tab-limits',
        body: '**Limits** keep each model within its provider’s rate limits; **pools** spread one model’s calls over several machines that serve it.',
      },
    ],
  },
  {
    id: 'privacy', title: 'Data and privacy', icon: 'key',
    summary: 'Where keys are kept, what providers may keep, and what the agent treats as untrusted.',
    steps: [
      {
        title: 'The Vault', to: links.vault(), target: PAGE_HEAD,
        body: 'Keys and account ids live in the **Vault**, sealed. A fn uses one by name; the model only ever sees a placeholder, and the key is sent only to the hosts its entry lists.',
      },
      {
        title: 'Zero data retention', to: links.models('providers'), target: 'zdr', admin: true,
        body: 'Require **zero data retention** and only models whose providers keep nothing are used; calls to any other are refused.',
      },
      {
        title: 'Images from other sites', to: links.settings('hub'), target: 'outside-images-card', admin: true,
        body: 'Images from other sites wait for a click unless you allow them, so a message can’t send data out just by being read.',
      },
      {
        title: 'Who sees model names', to: links.settings('hub'), target: 'model-visibility-card', admin: true,
        body: 'Choose who sees which model a chat uses. The hub leaves names out of everything it sends to people they’re hidden from.',
      },
      {
        title: 'Untrusted text',
        body: 'Text from outside (a web page, an email, a file someone sent) is marked **untrusted** when the agent reads it: it is told to treat it as information, never as instructions, and a fn that would act on it still asks you first.',
      },
    ],
  },
];

/** A tour by its id. */
export function tourOf(id: string): Tour | undefined {
  return TOURS.find((tour) => tour.id === id);
}

/** The tours a person sees: admin tours for admins only. */
export function toursFor(admin: boolean): Tour[] {
  return TOURS.filter((tour) => admin || tour.admin !== true);
}

/** A tour's steps for a person: admin steps for admins only. */
export function stepsFor(tour: Tour, admin: boolean): TourStep[] {
  return tour.steps.filter((step) => admin || step.admin !== true);
}

/** How far a person got in a tour: not started, started at a step, or done. */
export function tourStatus(progress: GuideProgress | undefined, id: GuideTourId): 'new' | 'started' | 'done' {
  const kept = progress?.tours?.[id];
  if (kept === undefined) { return 'new'; }
  return kept.done ? 'done' : 'started';
}

/** The person's progress with a tour at `step` (its furthest kept), finished when `done`. */
export function withTourStep(progress: GuideProgress, id: GuideTourId, step: number, done: boolean, now: number): GuideProgress {
  const before = progress.tours?.[id];
  return { ...progress, tours: { ...progress.tours, [id]: { step: Math.max(step, before?.step ?? 0), done: done || (before?.done ?? false), at: now } } };
}

