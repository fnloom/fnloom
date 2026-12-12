/**
 * The Setup guide's steps (`docs/plans/setup-guide.md`): what each says, where it takes you, and its state, worked out
 * from what the hub is set up with now (`GuideFacts`) and what the person said (`GuideProgress`). A step is done because
 * the hub shows it set up; only the steps that just explain are done by the person saying so.
 */
import { GUIDE_STEPS, type GuideFacts, type GuideMark, type GuideProgress, type GuideStepId, type GuideSystem } from '@fnloom/core';
import type { RouteLocationRaw } from 'vue-router';
import { links } from '../../app/routes.ts';
import { countLabel } from '../../ui/format.ts';
import type { IconName, Tone } from '../../ui/index.ts';

/** Where a step stands. */
export type StepStatus = 'done' | 'attention' | 'working' | 'skipped' | 'todo' | 'admin';

/** A step's state: where it stands, and one line on why. */
export interface StepState {
  readonly status: StepStatus;
  readonly summary: string;
}

/** A link a step offers: Take me there, or a further page. */
export interface StepLink {
  readonly label: string;
  readonly to: RouteLocationRaw;
}

/** One step of the Setup guide. */
export interface GuideStep {
  readonly id: GuideStepId;
  /** Its name in the list of steps. */
  readonly title: string;
  readonly icon: IconName;
  /** One line on what it is about. */
  readonly headline: string;
  /** What it is and how it fits, a paragraph each. */
  readonly about: readonly string[];
  /** Only an admin can take it; others see where it stands and that their admin does it. */
  readonly admin: boolean;
  /** It only explains: the person marks it done. */
  readonly explains: boolean;
  /** The page that does it (Take me there). */
  readonly there?: StepLink;
}

/** The steps, in order. */
export const STEPS: readonly GuideStep[] = [
  {
    id: 'welcome', title: 'Welcome', icon: 'sparkles', admin: false, explains: true,
    headline: 'What fnloom is, in four parts.',
    about: [
      'fnloom is an agent you run yourself. **The hub** is the centre: it holds the people who sign in, every model call, the money they cost and the rules on what may run.',
      '**Systems** connect to the hub and give the agent things to do: read and write files, search the web, query a database, make documents. Each thing a system can do is a **fn**.',
      '**Chats** are where you ask for something in plain words. The agent picks the fns it needs, asks you before anything that changes or sends, and shows what each call did and cost.',
      '**Context** is what the agent knows about your work: guides, rules, memories and the files you give it. The right pieces are picked for each message.',
      'This guide goes through each part once, in the order that gets you started quickest. Leave at any point and come back from **Guides** in the menu under your name, at the foot of the sidebar; every step shows where your hub stands now.',
    ],
  },
  {
    id: 'systems', title: 'Systems', icon: 'server', admin: true, explains: false,
    headline: 'Add what the agent can work with.',
    about: [
      'A system is a small program that connects to the hub and adds fns, context and sometimes pages of its own. Some run with every hub (files, forms, schedules, web APIs, calendars); others you add when you want them.',
      'Systems from the marketplace are downloaded and checked against the marketplace’s signature, and you see what each can do before it installs. fnloom’s own systems (published by fnloom, a verified publisher) go live right here once they connect, so their config pages open straight away. A system from anyone else waits for your review: nothing it offers can be used until you press **Go live** on its page.',
      'Adding them first means they download while you set up the rest. Each one’s config page holds its own settings, like which folders the files system may reach.',
    ],
    there: { label: 'Open Systems', to: links.systems() },
  },
  {
    id: 'models', title: 'Models', icon: 'sparkles', admin: true, explains: false,
    headline: 'Connect a model provider.',
    about: [
      'Every answer comes from a model, and every model comes from a **provider**: a company you have an account with, a router that offers many companies’ models with one key, or a model running on your own machine. Paste a provider’s key, press **Test**, then save; the key is kept sealed on the hub and never sent to the browser.',
      'The hub lists every model your providers offer, with its prices and context size, and keeps the list up to date each day.',
      '**Roles** say which model does which job: the chat, quick yes-or-no decisions, summaries of long chats, suggestions, pictures. Until you pick one, a role uses the chat model, so one good chat model is enough to start.',
    ],
    there: { label: 'Open Models', to: links.models('providers') },
  },
  {
    id: 'meaning', title: 'Search by meaning', icon: 'search', admin: true, explains: false,
    headline: 'Let search find things by what they mean.',
    about: [
      'An **embedding model** turns text into numbers that sit close together when their meaning is close. With one chosen, the hub finds a note about "moving the database" when you ask about a migration.',
      'It powers search by meaning on the Context, Resources and Data pages, the fns and context picked for each message, memory recall, suggestions while you type, and plans.',
      'Without one, everything still works by matching words: search is less forgiving, and the agent gets fewer of the right pieces on its own.',
      'Two ways to get one: run **EmbeddingGemma** with **Ollama** on this machine (free and private: **Set up local search** installs Ollama, pulls the model and chooses it, asking you at each step), or choose a provider’s embedding model (it costs a little per item).',
    ],
    there: { label: 'Open Search meaning', to: links.models('roles') },
  },
  {
    id: 'context', title: 'Context', icon: 'book', admin: false, explains: false,
    headline: 'Give the agent what it should know.',
    about: [
      'Every context item is one question and its answer: "How do we release a new version?" with the steps. Each says when it applies and who it is for. For each message, the hub picks the items that fit and gives them to the agent, so it follows your way of doing things without being told every time.',
      'Items come from systems (their guides), from memories ("remember that reports go out on Fridays"), and from **sources**: a folder, a zip or files you pick, kept in step as they change.',
      'Every item has an **owner** and a **group**. Groups say who may see, add and manage what is in them, so shared knowledge stays tidy and your own stays yours.',
    ],
    there: { label: 'Open Sources', to: links.context({ tab: 'sources' }) },
  },
  {
    id: 'fns', title: 'Fns', icon: 'fn', admin: false, explains: true,
    headline: 'The things the agent can do, and how new ones are made.',
    about: [
      'A **fn** is one thing the agent can do: read a file, run a query, call a web API, send a message. Systems bring most of them. Each says what it reads, changes, deletes or sends.',
      'Ask the chat to "keep this as a fn" and it writes one that runs again without a model: a small program, a saved query, an API request or a schedule. An **llm fn** is a saved prompt with its own model and tools.',
      'What may run without asking is decided by the chat’s mode and by **policies**: a fn that changes or sends something asks you first, in the chat and in your Inbox, unless a rule says otherwise.',
      '**My fns** lists the fns you saved; **Admin › Fns** lists every fn on the hub with its calls and cost.',
    ],
    there: { label: 'Open My fns', to: links.myFns() },
  },
  {
    id: 'connections', title: 'Connections', icon: 'link', admin: false, explains: false,
    headline: 'Connect your own accounts.',
    about: [
      'Some systems work with each person’s own account: a calendar, mail, a cloud drive. Each person connects theirs from the system’s page in the sidebar, and chooses what the agent may do with it, such as read only, or also change events.',
      'A connection is yours alone: other people on the hub never see it, and their agents can’t use it. **Settings › Connections** lists what you connected, and disconnects it.',
    ],
    there: { label: 'Open Connections', to: links.settings('connections') },
  },
  {
    id: 'map', title: 'Where everything lives', icon: 'grid', admin: false, explains: true,
    headline: 'A map of the app.',
    about: [
      'The sidebar holds what you use every day. The menu under your name, at its foot, has **Guides** (this guide and the tours) and **Settings**. **Admin** holds the hub’s own settings, in groups; **Settings** holds yours and, for admins, the hub’s.',
      'Each place below says what it is for. The **?** in a page’s header starts a short tour of that page.',
    ],
  },
  {
    id: 'try', title: 'Try it', icon: 'chat', admin: false, explains: false,
    headline: 'Start your first chats.',
    about: [
      'Pick one to open a new chat with the message written for you, ready to send or change. Watch the cards: each fn the agent calls shows its status, and anything that changes something asks you first.',
    ],
    there: { label: 'Open Chat', to: links.chat() },
  },
];

/**
 * What the Search by meaning step says about the two ways, when this hub has no machine that can run Ollama
 * (`GuideFacts.meaning.machine` false: a hub on a server used from phones): only a provider's embedding model.
 */
const NO_MACHINE_WAY = 'This hub runs on a server with no computer of yours paired to it, so Ollama has nowhere to run: choose a provider’s embedding model under Models › Roles (it costs a little per item embedded, and the text goes to that provider). Once a computer of yours is paired with the hub (a system running on it with `fnloom system run`), EmbeddingGemma with Ollama on that computer becomes a choice here too.';

/** Whether the Search by meaning step offers Ollama on a machine: unless the hub says it has none. */
export function offersLocalMeaning(facts: GuideFacts | undefined): boolean {
  return facts?.meaning.machine !== false;
}

/** What a step says, for the hub it is on: the Search by meaning step's last paragraph names only the ways it has. */
export function stepAbout(step: GuideStep, facts: GuideFacts | undefined): readonly string[] {
  if (step.id !== 'meaning' || offersLocalMeaning(facts)) { return step.about; }
  return [...step.about.slice(0, -1), NO_MACHINE_WAY];
}

/** A step by its id. */
export function stepOf(id: GuideStepId): GuideStep {
  const step = STEPS.find((one) => one.id === id);
  if (step === undefined) { throw new Error(`no guide step ${id}`); }
  return step;
}

/** The systems every hub runs from its first start, which don't count as added ones. */
export const STARTED_SYSTEMS: readonly string[] = ['fs', 'input', 'code', 'schedule', 'api', 'google-calendar', 'outlook-calendar'];

/** What an installed system waits for, if anything: its config, a reviewer, or to connect. */
export function systemWaits(system: GuideSystem): 'config' | 'review' | 'connect' | undefined {
  if (system.needsConfig) { return 'config'; }
  if (system.stage === 'installed') { return 'review'; }
  if (system.status === 'pairing') { return 'connect'; }
  return undefined;
}

/** The mark a person gave a step, if any. */
export function markOf(progress: GuideProgress | undefined, id: GuideStepId): GuideMark | undefined {
  return progress?.steps?.[id]?.mark;
}

/** A step that isn't set up: skipped when the person said so, else to do (an admin's, for someone who isn't one). */
function notYet(step: GuideStep, mark: GuideMark | undefined, admin: boolean, summary: string): StepState {
  if (mark === 'skipped') { return { status: 'skipped', summary }; }
  return { status: step.admin && !admin ? 'admin' : 'todo', summary };
}

/** The systems step: what waits, what runs. */
function systemsState(step: GuideStep, facts: GuideFacts, mark: GuideMark | undefined): StepState {
  const live = facts.systems.live;
  const running = `${countLabel(live)} ${live === 1 ? 'system' : 'systems'} in use`;
  const installed = facts.systems.installed;
  if (installed === undefined) {
    return live > 0 ? { status: 'done', summary: running } : notYet(step, mark, false, 'No systems are in use yet.');
  }
  const waiting = installed.filter((system) => systemWaits(system) !== undefined).length + (facts.systems.pairing ?? 0);
  if (waiting > 0) { return { status: 'attention', summary: `${running} · ${countLabel(waiting)} ${waiting === 1 ? 'waits' : 'wait'} for you` }; }
  const added = installed.some((system) => !STARTED_SYSTEMS.includes(system.name));
  if (added || mark === 'done') { return { status: 'done', summary: running }; }
  return notYet(step, mark, true, `${running}. Add the ones you want from the marketplace.`);
}

/** The models step: a model answers, or why not. */
function modelsState(step: GuideStep, facts: GuideFacts, mark: GuideMark | undefined): StepState {
  const { models } = facts;
  if (models.ready) {
    const count = models.models === undefined ? '' : ` · ${countLabel(models.models)} models`;
    return { status: 'done', summary: `A model answers chats${count}` };
  }
  if (facts.admin && (models.providers ?? 0) > 0) {
    return { status: 'attention', summary: 'A provider is set up but offers no models: check its key with Test.' };
  }
  return notYet(step, mark, facts.admin, facts.admin ? 'No provider yet.' : 'Your admin hasn’t connected a model yet.');
}

/** The search-by-meaning step: working, being built, or why not. */
function meaningState(step: GuideStep, facts: GuideFacts, mark: GuideMark | undefined): StepState {
  const { meaning } = facts;
  if (meaning.building) { return { status: 'working', summary: 'Embedding everything with the new model…' }; }
  if (meaning.ready) { return { status: 'done', summary: 'Search finds things by meaning' }; }
  if (meaning.problem !== undefined) { return { status: 'attention', summary: meaning.problem }; }
  return notYet(step, mark, facts.admin, facts.admin ? 'Search matches words only for now.' : 'Search matches words only until your admin picks an embedding model.');
}

/** A step's state from the hub's facts and the person's marks. */
export function stepState(id: GuideStepId, facts: GuideFacts, progress: GuideProgress | undefined): StepState {
  const step = stepOf(id);
  const mark = markOf(progress, id);
  switch (id) {
    case 'systems': return systemsState(step, facts, mark);
    case 'models': return modelsState(step, facts, mark);
    case 'meaning': return meaningState(step, facts, mark);
    case 'context': {
      const { sources, mine } = facts.context;
      if (sources > 0 || mine > 0) {
        return { status: 'done', summary: [sources > 0 ? `${countLabel(sources)} ${sources === 1 ? 'source' : 'sources'}` : '', mine > 0 ? `${countLabel(mine)} of your own ${mine === 1 ? 'item' : 'items'}` : ''].filter((part) => part !== '').join(' · ') };
      }
      return notYet(step, mark, facts.admin, 'No sources or memories of yours yet.');
    }
    case 'fns': {
      const summary = `${countLabel(facts.fns.total)} fns on this hub${facts.fns.mine > 0 ? ` · ${countLabel(facts.fns.mine)} of yours` : ''}`;
      return facts.fns.mine > 0 || mark === 'done' ? { status: 'done', summary } : notYet(step, mark, facts.admin, summary);
    }
    case 'connections': {
      const { offered, connected } = facts.connections;
      if (connected > 0) { return { status: 'done', summary: `${countLabel(connected)} ${connected === 1 ? 'account' : 'accounts'} connected` }; }
      if (offered === 0) { return { status: 'done', summary: 'Nothing on this hub needs an account of yours yet.' }; }
      return notYet(step, mark, facts.admin, `${countLabel(offered)} ${offered === 1 ? 'system' : 'systems'} you can connect`);
    }
    case 'try':
      return facts.chats > 0 ? { status: 'done', summary: `${countLabel(facts.chats)} ${facts.chats === 1 ? 'chat' : 'chats'}` } : notYet(step, mark, facts.admin, 'No chats yet.');
    case 'welcome':
    case 'map':
      return mark === 'done' ? { status: 'done', summary: 'Read' } : notYet(step, mark, facts.admin, '');
  }
}

/** Every step's state, in order. */
export function stepStates(facts: GuideFacts, progress: GuideProgress | undefined): ReadonlyMap<GuideStepId, StepState> {
  return new Map(GUIDE_STEPS.map((id) => [id, stepState(id, facts, progress)]));
}

/**
 * Whether the hub is brand new, as its admin sees it: no model provider is set up (so no model can answer yet), and no
 * system is installed beyond the ones every hub starts with (`STARTED_SYSTEMS`). Someone who isn't an admin never sees
 * the providers or the systems, so for them a hub is never judged fresh.
 */
export function freshHub(facts: GuideFacts): boolean {
  if (!facts.admin || facts.models.ready || (facts.models.providers ?? 0) > 0) { return false; }
  return (facts.systems.installed ?? []).every((system) => STARTED_SYSTEMS.includes(system.name));
}

/** Whether the person never touched the guide: they never put the card away, marked a step, or started a tour. */
export function guideUntouched(progress: GuideProgress): boolean {
  return progress.promptDismissedAt === undefined && Object.keys(progress.steps ?? {}).length === 0 && Object.keys(progress.tours ?? {}).length === 0;
}

/**
 * Whether the Setup guide opens by itself: for an admin of a brand-new hub (`freshHub`) who never touched the guide
 * (`guideUntouched`) and hasn't finished it. Opening it puts the card away (`promptDismissedAt`), so it opens once.
 */
export function opensItself(facts: GuideFacts, progress: GuideProgress): boolean {
  return freshHub(facts) && guideUntouched(progress) && !guideProgress(stepStates(facts, progress)).finished;
}

/** How far the guide is: steps done of all, and whether everything is done. */
export function guideProgress(states: ReadonlyMap<GuideStepId, StepState>): { readonly done: number; readonly total: number; readonly finished: boolean } {
  const done = [...states.values()].filter((state) => state.status === 'done').length;
  return { done, total: states.size, finished: done === states.size };
}

/** The step to open first: the first neither done nor skipped (nor an admin's, for someone who isn't one), else the first. */
export function firstOpenStep(states: ReadonlyMap<GuideStepId, StepState>): GuideStepId {
  return GUIDE_STEPS.find((id) => { const status = states.get(id)?.status; return status === 'todo' || status === 'attention'; }) ?? GUIDE_STEPS[0];
}

/** The step after one, if any. */
export function nextStep(id: GuideStepId): GuideStepId | undefined {
  return GUIDE_STEPS[GUIDE_STEPS.indexOf(id) + 1];
}

/** The step before one, if any. */
export function previousStep(id: GuideStepId): GuideStepId | undefined {
  const at = GUIDE_STEPS.indexOf(id);
  return at > 0 ? GUIDE_STEPS[at - 1] : undefined;
}

/** What a status looks like: its words, icon and tone. */
export const STATUS_LOOK: Readonly<Record<StepStatus, { readonly label: string; readonly icon: IconName; readonly tone: Tone }>> = {
  done: { label: 'Done', icon: 'check', tone: 'ok' },
  attention: { label: 'Needs attention', icon: 'warning', tone: 'warn' },
  working: { label: 'Working', icon: 'refresh', tone: 'accent' },
  skipped: { label: 'Skipped', icon: 'arrow-right', tone: 'neutral' },
  todo: { label: 'To do', icon: 'circle', tone: 'neutral' },
  admin: { label: 'Your admin’s', icon: 'shield', tone: 'neutral' },
};

/** The person's progress with one step marked (or its mark taken off), at `now`. */
export function withMark(progress: GuideProgress, id: GuideStepId, mark: GuideMark | undefined, now: number): GuideProgress {
  const others = Object.fromEntries(Object.entries(progress.steps ?? {}).filter(([key]) => key !== id));
  return { ...progress, steps: mark === undefined ? others : { ...others, [id]: { mark, at: now } } };
}
