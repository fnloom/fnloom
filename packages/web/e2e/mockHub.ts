/**
 * A stand-in hub for building and checking the web app before the real hub runs. Sign-in is real: the single admin
 * account, passwords checked, signed access tokens through `@ayepi/auth`'s bearer middleware, refresh and the
 * WebSocket all work. The inbox is real too: a list in memory, marked read for real, and (with
 * `FNLOOM_MOCK_NOTIFY_EVERY`) a new notification pushed on the `user` channel every so often. The chat is a scripted
 * stand-in (`mockChat.ts`): sessions, history, streamed answers with live runs, approvals and the inspectors. The admin
 * pages are backed by `mockAdmin.ts` (systems, pairing, output, models, limits, policies, settings and the browsers,
 * with `FNLOOM_MOCK_LOG_EVERY` writing an output line every so often), and build 2's by `mockBuild2.ts` (model roles
 * and limits, model calls, fn metrics, hub MCPs, fleets, packages, data exports and the pairing page). Every other
 * endpoint answers with `@ayepi/mock`'s generated data. The generator can't read a pattern, so a generated id,
 * qualified name or capability name fails the response check (a 500): every endpoint the app reads is answered for
 * real, from the state here or the web app's own test doubles (`fakeVaultApi`, `fakeChatApi`, ...).
 *
 * Run: npm run mock-hub -w @fnloom/web   (then `npm run dev -w @fnloom/web` with FNLOOM_PORT set to its port)
 */
import { fixture } from './fixture.ts';
import { mockChatExport, mockChatImport } from './mockTransfer.ts';
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { implement, reject, server, type HandlerFor, type Server } from '@ayepi/core';
import { bearerAuth, signJwt, verifyJwt } from '@ayepi/auth/server';
import { env } from '@ayepi/env';
import { mockHandlers } from '@ayepi/mock';
import { createRequestListener, handleUpgrade } from '@ayepi/node';
import { telemetry } from '@ayepi/otel/server';
import {
  AccessClaims, DEFAULT_PORTS, IDS, OUTSIDE_IMAGES_DEFAULT, PERSONAL_CAPABILITIES, PERSONAL_SEATS, Port, ZDR_DEFAULT, Notification, ResourceQuery, ResourceReadArgs, UserView, adminOnly, hubAuth, mintId, ownEvents, sessionWatch, tailEvents, tel,
  type ActorId, type AnswerNotice, type NotificationReason, type OutsideImages, type Tokens, type UserEvent, type ZdrView,
} from '@fnloom/core';
import { z } from 'zod';
import { hub, wireType } from '@fnloom/sdk';
import { type ChatGPTPlanView, type GuideFacts, type GuideProgress, HUB_VISUALS, hubNameOf, type ModelInfo, hubWebSpec, type HubWebSpec, InstanceName, Json, PageRequest, PlanApproveArgs, PlanKnobArgs, QualifiedName, SystemName, type HttpsView, type HubBackupEntry, type HubBackupsView, type HubIdentity, type HubTimeZoneView, type InstanceView, type ModelVisibility, type MarketplaceDetails, type MarketplaceDetailsView, type MarketplaceListingView, type MarketplaceReview, type PageInstance, type ReadFnArgs, type SystemPageView, type SystemStage } from '@fnloom/core';
import { logger, type Logger } from '@ayepi/log';
import { MockAdmin } from './mockAdmin.ts';
import { isFilters, legacyOf, LlmPage, ModelCallPage, ResourcePage, RunPage, SessionPage } from './mockQuery.ts';
import { declaredStatusLogger } from './mockLog.ts';
import { EMPTY_ZIP, MOCK_EXPORTS, MockBuild2 } from './mockBuild2.ts';
import { MockBuild3 } from './mockBuild3.ts';
import { MockBuild4, readAccess, readActors } from './mockBuild4.ts';
import { fakeChatApi, selectionReport } from '../src/chat/test/fakes.ts';
import { SHARED_BY, MockChat, type MockStory } from './mockChat.ts';
import { MockNotices } from './mockNotices.ts';
import { MockFns } from './mockBuild5.ts';
import { MockReviews } from './mockBuild7.ts';
import { MockConfigs, type MockConfigState, type MockConfigSystem } from './mockConfigs.ts';
import { MockData } from './mockBuild8.ts';
import { CLAUDE_WAITING, MockBuild9, PERMIT_PREVIEW, QUESTION_ASK } from './mockBuild9.ts';
import { graphOf, SAMPLE_EDGES, SAMPLE_NODES } from '../src/graph/test/graph.ts';
import { fsAuthoringGraph } from './fsGraph.ts';
import { contextFolderSamples, FS_CLIENT, HOSTED_RANDOM, MOCK_CLIENTS, MockExplorer, systemPartsOf, WIDGETS_CLIENT } from './mockBuild6.ts';
import { DATABASE_CONFIG_TYPE, SHOP_CONFIG, shopFns, shopTypes } from './mockDatabase.ts';
import { drillRead } from './mockDrill.ts';
import { recordsQueryRead, recordsQueryRunOutput } from './mockRecordsQuery.ts';
import { withOpenable } from './mockOpenable.ts';
import { fakeAdminApi, systemCounts, systemView } from '../src/admin/test/fakes.ts';
import { instanceView } from '../src/admin/test/build2.ts';
import { MOCK_FILES, MOCK_UPLOADS, MockResources } from './mockResources.ts';
import { MockStores } from './mockStores.ts';
import { ContextGraphDouble } from '../src/context/test/graph.ts';
import { reviewSamples } from '../src/context/test/review.ts';
import { CROWDED_PLAN_RUN, crowdedPlan, PlanDouble, RESEARCH_ARGS, RESEARCH_PREVIEW, samplePlan } from '../src/context/test/plans.ts';
import { OwnersDouble } from '../src/context/test/owners.ts';
import { InsightDouble } from '../src/context/test/insight.ts';
import { DRIVE_KIND, fakeSignInApi, fakeSourcesApi, googleAccount, SAMPLE_KINDS, SourcesDouble } from '../src/context/sources/test/fakes.ts';
import { fakeVaultApi } from '../src/vault/test/fakes.ts';
import { FS_KIND, fsChoices } from './mockFsSource.ts';
import { mockRequestEstimate, mockSessionCost, mockSpendReport, mockToolUsage, spendingState } from './mockSpending.ts';
import { MockLimits } from './mockLimits.ts';
import { freshFacts, guideSystem } from '../src/guide/test/facts.ts';
import { modelListPage, moreModels } from './mockModels.ts';
import { eventsRead, mockEvents } from './mockEvents.ts';

/** The mock hub's settings. */
export const mockHubEnv = env({
  FNLOOM_MOCK_PORT: Port.default(DEFAULT_PORTS.mockHub),
  /** Start as a new hub that still needs its admin account. */
  FNLOOM_MOCK_NEEDS_ADMIN: z.boolean().default(false),
  /** Push a new notification this often (ms); 0 never does. */
  FNLOOM_MOCK_NOTIFY_EVERY: z.number().int().min(0).default(0),
  /** The installed system writes an output line this often (ms); 0 never does. */
  FNLOOM_MOCK_LOG_EVERY: z.number().int().min(0).default(2_000),
});

/** The admin account the mock hub starts with (unless it starts needing one). */
/** Browse systems' one listing: a signed package from the public marketplace. */
const MARKET_LISTING: MarketplaceListingView = {
  name: SystemName.parse('notes'), title: 'Notes', description: 'Quick notes your agents can read and write.', version: '1.2.0', publisher: 'acme', verifiedPublisher: true,
  reviewed: false, categories: ['knowledge'], downloads: 42, source: 'public', update: false, runsOn: 'anywhere', instances: 0,
  install: { type: 'package', version: '1.2.0', url: 'https://fnloom.com/p/notes-1.2.0.zip', sha256: 'a'.repeat(64), size: 20480, signature: 'sig' },
};

/** A signed package listing's install, at a version. */
function packageAt(name: string, version: string): MarketplaceListingView['install'] {
  return { type: 'package', version, url: `https://fnloom.com/p/${name}-${version}.zip`, sha256: 'a'.repeat(64), size: 20480, signature: 'sig' };
}

/**
 * Every listing the mock's marketplace answers, as a hub that runs on a server sees them: the package above, a paid
 * system without a license, fs (it works with the computer it runs on: run it on your own), one nobody packaged and
 * installed ones: the version listed (Web), an older prerelease under a newer listing (Calendar, two instances: an
 * upgrade) and a newer version than the one listed (Weather: a downgrade, refused).
 */
const MARKET_LISTINGS: MarketplaceListingView[] = [
  MARKET_LISTING,
  {
    ...MARKET_LISTING, name: SystemName.parse('github'), title: 'GitHub', description: 'Repositories, issues and pull requests as context.', publisher: 'fnloom', reviewed: true,
    downloads: 0, edition: 'pro', capability: 'context.sources', blocked: 'locked', install: { type: 'license', edition: 'pro' },
  },
  {
    ...MARKET_LISTING, name: SystemName.parse('fs'), title: 'Files', description: 'Files and a shell over chosen folders.', version: '0.2.0', publisher: 'fnloom', reviewed: true,
    downloads: 0, runsOn: 'machine', blocked: 'machine', install: packageAt('fs', '0.2.0'),
  },
  { ...MARKET_LISTING, name: SystemName.parse('crm'), title: 'CRM', description: 'Contacts and deals.', publisher: 'acme', verifiedPublisher: false, downloads: 3, blocked: 'source-only', install: { type: 'npm', spec: '@acme/fnloom-crm' } },
  {
    ...MARKET_LISTING, name: SystemName.parse('web'), title: 'Web', description: 'Search the web and read pages.', version: '0.3.0', publisher: 'fnloom', reviewed: true, downloads: 0,
    installed: '0.3.0', instance: InstanceName.parse('main'), instances: 1, instanceMode: 'one', install: packageAt('web', '0.3.0'),
  },
  {
    ...MARKET_LISTING, name: SystemName.parse('calendar'), title: 'Calendar', description: 'Events and free time across calendars.', version: '1.4.0', publisher: 'fnloom', reviewed: true,
    downloads: 12, installed: '1.4.0-beta.2', instance: InstanceName.parse('main'), instances: 2, instanceMode: 'many', update: true, install: packageAt('calendar', '1.4.0'),
  },
  {
    ...MARKET_LISTING, name: SystemName.parse('google-calendar'), title: 'Google Calendar', description: 'Each person’s Google Calendar: events, free time, and changes that ask first.', version: '0.1.0',
    publisher: 'fnloom', reviewed: true, downloads: 31, install: packageAt('google-calendar', '0.1.0'),
  },
  // the Setup guide's recommended systems, not installed yet
  { ...MARKET_LISTING, name: SystemName.parse('artifacts'), title: 'Artifacts', description: 'Documents, diagrams, sheets and decks, kept with versions.', version: '0.4.0', publisher: 'fnloom', reviewed: true, downloads: 18, install: packageAt('artifacts', '0.4.0') },
  { ...MARKET_LISTING, name: SystemName.parse('database'), title: 'Database', description: 'Ask questions of a SQL database in plain words.', version: '0.5.0', publisher: 'fnloom', reviewed: true, downloads: 25, install: packageAt('database', '0.5.0') },
  { ...MARKET_LISTING, name: SystemName.parse('images'), title: 'Images', description: 'Make and edit pictures.', version: '0.2.0', publisher: 'fnloom', reviewed: true, downloads: 9, install: packageAt('images', '0.2.0') },
  {
    ...MARKET_LISTING, name: SystemName.parse('weather'), title: 'Weather', description: 'Forecasts and alerts for places you name.', version: '2.0.0', publisher: 'acme', downloads: 7,
    installed: '2.1.0', instance: InstanceName.parse('main'), instances: 1, instanceMode: 'one', install: packageAt('weather', '2.0.0'),
  },
];

/**
 * A listing's details as the mock answers them: the ones the run gave (`MockHubOptions.marketDetails`, worked out from
 * the systems' real contracts, READMEs and screenshots), else a note for a listing whose package isn't read here.
 */
export function mockMarketDetails(source: string, name: string, given: Readonly<Record<string, MarketplaceDetails>> = {}): MarketplaceDetailsView {
  const listing = MARKET_LISTINGS.find((one) => one.source === source && one.name === name);
  if (listing === undefined) throw new Error(`public doesn't list ${name}`);
  const details = given[name];
  // the details are read from the package the listing installs, so they say its version
  if (details !== undefined) return { listing, details: { ...details, version: listing.version ?? details.version } };
  if (listing.install.type === 'npm' || listing.install.type === 'git') return { listing, note: 'Nobody packaged it for the marketplace yet, so its fns and pictures aren\u2019t known until it is installed.' };
  if (listing.install.type === 'license') return { listing, note: `Its details come with the ${listing.edition === 'enterprise' ? 'fnloom Enterprise' : 'fnloom Pro'} package: install that package to read them.` };
  return { listing, details: { version: listing.version ?? '', description: listing.description, contract: false, groups: [], records: [], sources: [], signIns: [], config: { fields: [], page: false }, requires: [], hosts: [], permissions: [], screenshots: [] } };
}

/** What installing it would do, as the hub's review says. */
const MARKET_REVIEW: MarketplaceReview = {
  source: 'public', name: SystemName.parse('notes'), instance: InstanceName.parse('main'), version: '1.2.0', sha256: 'a'.repeat(64),
  preview: {
    title: 'Install Notes 1.2.0', irreversible: false,
    summary: { line: '+2 fns, grants widened', counts: [], flags: [] },
    checks: { scan: { size: 20480, builtins: ['fs', 'path'], concerns: [{ kind: 'builtin', line: 1, detail: 'server/main.js: fs', code: "import { readFile } from 'node:fs';" }], urls: ['https://api.notes.example/v1'], hosts: ['api.notes.example'] } },
    parts: [
      { type: 'text', text: ['Quick notes your agents can read and write.', '', "From the public marketplace, published by acme (verified); its SHA-256 and the marketplace's signature checked out.", '', 'Reaches: api.notes.example.', '', 'Fns:', '- `add_note`: Add a note.', '- `find_notes`: Find notes by words.'].join('\n') },
      { type: 'text', text: ['Scan of its code (a report, not a guarantee):', '- Node built-ins: fs, path.', '- 1 line of concern (below).', '- Web hosts it names: api.notes.example.', '- Code: 20 KB.'].join('\n') },
      { type: 'code', language: 'js', code: "import { readFile } from 'node:fs';  // server/main.js: fs", title: 'Line 1' },
    ],
  },
};

/**
 * Where a UI test sets up the mock hub for the Setup guide (`POST`): `fresh` makes it look brand new (and back),
 * `machine: false` a hub on a server with no machine that can run Ollama, `reset` takes the recommended systems the
 * guide installed away again.
 */
export const MOCK_GUIDE = '/mock-guide';

/** The recommended systems the mock's marketplace lists for the Setup guide to install. */
const GUIDE_PICKS: readonly string[] = ['artifacts', 'database', 'images'];

/** What a UI test can set on the mock for the Setup guide (`MOCK_GUIDE`). */
const MockGuideSetting = z.object({ fresh: z.boolean().optional(), machine: z.boolean().optional(), reset: z.boolean().optional() });
type MockGuideSetting = z.infer<typeof MockGuideSetting>;

/**
 * The Setup guide's facts on the mock: a model answers, search matches words only, one system waits for its review,
 * and the recommended systems the guide installed at their stage (fnloom's own go live from the step).
 */
function mockGuideFacts(installed: ReadonlySet<string>, stage: (system: SystemName) => SystemStage, machine: boolean): GuideFacts {
  const systems = [
    guideSystem('fs'), guideSystem('input'), guideSystem('code'), guideSystem('schedule'), guideSystem('web'),
    guideSystem('calendar', { stage: 'installed' }),
    ...[...installed].map((name) => guideSystem(name, { stage: stage(SystemName.parse(name)) })),
  ];
  return freshFacts({
    meaning: { ready: false, building: false, options: 0, machine },
    models: { ready: true, providers: 1, models: 42, chatRole: false },
    systems: { live: 5, installed: systems, pairing: 0 },
    context: { sources: 0, mine: 2 },
    chats: 3,
  });
}

export const MOCK_ADMIN = { email: 'admin@harness.test', password: 'harness-admin-1', name: 'Ada Admin' } as const;

const SECRET = 'mock-hub-secret-not-for-real-use';
/** The model OpenRouter's router picked for the mock's answers (`chatModel`, `answerModels`): the mock's one listed model. */
const MOCK_ROUTED = 'meta-llama/llama-3.3-8b-instruct:free';
/** Who sees which model a chat uses, as the mock keeps it. */
const modelVisibility: { value: ModelVisibility } = { value: { who: 'everyone', except: [] } };
const ACCESS_FOR = 15 * 60_000;
const NOW = Date.UTC(2026, 10, 7, 12, 0, 0);

interface Account { readonly user: UserView; password: string }

/** What the mock hub keeps. */
class MockState {
  account: Account | undefined;
  readonly refreshTokens = new Map<string, ActorId>();
  notifications: Notification[];
  /** The outside-images setting (the secure default until an admin changes it). */
  outsideImages: OutsideImages = OUTSIDE_IMAGES_DEFAULT;
  /** The admin's Setup guide progress: the first-sign-in card starts put away, so other features' start pages stay as they were. */
  guide: GuideProgress = { promptDismissedAt: NOW };
  /** The recommended systems the Setup guide installed. */
  readonly guideInstalled = new Set<string>();
  /** The guide's facts read as a brand-new hub's (`POST /mock-guide`), so the Setup guide opens itself for the admin. */
  guideFresh = false;
  /** Whether a machine can run Ollama for the hub (`POST /mock-guide` with `machine: false`: a cloud hub used from phones). */
  guideMachine = true;
  /** The admin's ChatGPT plan. */
  chatgptPlan: ChatGPTPlanView = { offered: true, status: 'disconnected', models: [] };
  /** The zero-data-retention setting, with who set it and when. */
  zdr: Omit<ZdrView, 'problems'> = { value: ZDR_DEFAULT };

  constructor(needsAdmin: boolean, admin: { readonly name: string; readonly email: string } = MOCK_ADMIN) {
    this.account = needsAdmin ? undefined : { user: this.#user(admin.name, admin.email), password: MOCK_ADMIN.password };
    const owner = this.account?.user.id ?? IDS.actor.parse('act_admin');
    this.notifications = SAMPLE.map((sample, i) => fixture(Notification, {
      id: `ntf_sample_${i}`, user: owner, read: i >= 3, pushed: false, createdAt: NOW - (i * 47 + 3) * 60_000, ...sample,
    }));
  }

  makeAdmin(name: string, email: string, password: string): Account {
    this.account = { user: this.#user(name, email), password };
    return this.account;
  }

  tokensFor(user: UserView): Tokens {
    const refresh = mintId('authSession');
    this.refreshTokens.set(refresh, user.id);
    const claims = fixture(AccessClaims, { actor: user.id, session: refresh, version: 1 });
    const { token } = signJwt(claims, { secret: SECRET, expiresIn: ACCESS_FOR / 1_000 });
    return { access: token, refresh, expiresIn: ACCESS_FOR, user };
  }

  #user(name: string, email: string): UserView {
    return fixture(UserView, { id: 'act_admin', kind: 'user', name, email, role: 'admin' });
  }
}

const SAMPLE: readonly Pick<z.input<typeof Notification>, 'reason' | 'title' | 'body' | 'link'>[] = [
  { reason: 'approval-needed', title: 'Approve a shell command', body: 'fs/bash wants to stage 20 files in hitl.', link: { run: 'run_release_add' } },
  { reason: 'approval-needed', title: 'Approve writing 3 files', body: 'fs/write wants to change src/app.ts, src/main.ts and README.md.', link: { run: 'run_orders_write' } },
  { reason: 'turn-finished', title: 'Your refactor is done', body: 'Renamed 14 symbols across 6 files. All tests pass.', link: { session: 'ses_refactor' } },
  { reason: 'pairing-requested', title: 'A system wants to pair', body: 'notes (v0.3.1) on ws://192.168.1.20 asked to connect.', link: { pairing: 'par_notes' } },
  { reason: 'replied', title: 'Chat agent replied', body: 'Here is the summary of the meeting notes you asked for.', link: { session: 'ses_meeting' } },
  { reason: 'system-disconnected', title: 'ollama went offline', body: 'Search falls back to words until it reconnects.', link: { system: 'ollama' } },
  { reason: 'spend-limit', title: 'Daily budget reached', body: 'This session used $2.00 of its $2.00 daily budget.', link: { session: 'ses_budget' } },
];

const SYSTEM_NAMES = ['fs', 'ollama', 'notes', 'calendar'] as const;

const LIVE: readonly { reason: NotificationReason; title: string; body: string }[] = [
  { reason: 'turn-finished', title: 'Build finished', body: 'vite build completed in 4.2s.' },
  { reason: 'input-needed', title: 'A run needs your answer', body: 'fs/move asks which folder to move the files to.' },
  { reason: 'replied', title: 'New reply', body: 'The agent answered your question about the router.' },
];

/** The mock hub: its app, a push of a sample notification, a tick of its admin data, and its resource library. */
/**
 * System pages for the mock to list (none by default), with the instances their pickers show, the quiet reads they make
 * and the client builds that draw them (served at `/api/mock-clients/<path>`): a page's screenshots against the mock.
 */
export interface MockPages {
  readonly pages: readonly SystemPageView[];
  readonly instances: Readonly<Record<string, readonly PageInstance[]>>;
  /** A read's answer, or undefined to leave it to the mock's own reads. */
  read(args: ReadFnArgs): Json | undefined;
  /** Client files by their path under `/api/mock-clients/` (`fs-machines/index.js`), each a file on disk. */
  readonly clients: Readonly<Record<string, string>>;
  /** A fn the person ran by hand (a page's run): the tasks pages' changes reach their mock's tasks. */
  readonly invoked?: (fn: string, args: Json) => void;
  /** A system's instances as the systems list gives them, in place of the mock's own (the ollama page's running `desk`). */
  readonly systemInstances?: Readonly<Record<string, readonly InstanceView[]>>;
}

/** A chat of run results a script adds to the mock (its title, and each run's fn, args and result). */
export interface MockResultsChat {
  readonly title: string;
  readonly results: readonly { readonly fn: string; readonly args: Json; readonly result: Json }[];
}

/** The mock hub's options. */
export interface MockHubOptions {
  readonly needsAdmin: boolean;
  readonly logger?: Logger;
  readonly pages?: MockPages;
  readonly chats?: readonly MockResultsChat[];
  /**
   * An endpoint's answer before the mock's own (by endpoint name, with its parsed body), or undefined to leave it to
   * the mock: a screenshot script's curated data (`npm run site:shots`). `mock` gives the mock's own answer (to change).
   */
  readonly answer?: (endpoint: string, data: unknown, mock: () => unknown) => unknown;
  /** Chats told as stories (`MockChat.seedStory`), and a call with what each made (their sessions, runs and turns). */
  readonly stories?: readonly MockStory[];
  readonly seeded?: (made: ReturnType<MockChat['seedStory']>[]) => void;
  /** The admin's name and email in place of the mock's own (the password stays `MOCK_ADMIN.password`). */
  readonly admin?: { readonly name: string; readonly email: string };
  /** Systems whose config pages it serves, each with its review, built client and config actions (`mockConfigs.ts`). */
  readonly configs?: readonly MockConfigSystem[];
  /** Marketplace listings' details by system name (`mockMarketDetails`), from the systems' real contracts and files. */
  readonly marketDetails?: Readonly<Record<string, MarketplaceDetails>>;
}

export interface MockHub {
  readonly app: Server<typeof hubWebSpec>;
  /** The systems' config pages and their states. */
  readonly configs: MockConfigs;
  /** Set a config page's system's saved config (`null`: none yet). */
  readonly setConfigState: (state: MockConfigState) => void;
  readonly notify: () => void;
  readonly tick: () => void;
  readonly library: MockResources;
  /** Set up the guide's facts: a brand-new hub's or the mock's own, with or without a machine, the picks taken away. */
  readonly setGuide: (setting: MockGuideSetting) => void;
}

/** Build the mock hub app. */
export function mockHub(options: MockHubOptions): MockHub {
  const state = new MockState(options.needsAdmin, options.admin);
  /** Each endpoint's handler, asking `options.answer` first (a screenshot script's own data). */
  const ask = <T extends object>(handlers: T): T => {
    const answer = options.answer;
    if (answer === undefined) { return handlers; }
    const wrap = (name: string, handler: unknown) => (io: { data: unknown }): unknown => {
      // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- every handler takes its io and answers
      const own = handler as (io: { data: unknown }) => unknown;
      const given = answer(name, io.data, () => own(io));
      return given === undefined ? own(io) : given;
    };
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the same handlers, each asking `answer` first
    return Object.fromEntries(Object.entries(handlers).map(([name, handler]) => [name, wrap(name, handler)])) as T;
  };
  /** `ask`, keeping each handler's typed io (as `.handlers` types it). */
  const answered = <K extends keyof HubWebSpec['endpoints']>(handlers: { [P in K]: HandlerFor<HubWebSpec, HubWebSpec['endpoints'][P]> }) => ask(handlers);
  const owner = (): ActorId => state.account?.user.id ?? IDS.actor.parse('act_admin');
  /** The one-tap phone sign-in link waiting to be used, if any. */
  let phoneToken: string | undefined;
  let httpsOn = true;
  const localOnly = process.env['FNLOOM_UI_MOCK_LOCAL_ONLY'] === 'true';
  const mockHttps = (): HttpsView => ({
    on: httpsOn, source: 'own', host: 'studio', fingerprint: '98:9D:29:48:44:15:A8:93:6F:CE:36:74:5F:7A:A4:53', authorityName: 'Harness on studio',
    links: !httpsOn || localOnly ? [] : ['https://192.168.1.20:4420/', 'https://100.64.0.10:4420/'], ...(localOnly ? { thisComputerOnly: true } : {}),
  });
  const build3 = new MockBuild3(() => NOW, owner);
  const chat = new MockChat(owner);
  // chat notices (`hub/notify_me`): three in the Inbox, their reply page, answers and both settings
  const notices = new MockNotices(owner, NOW);
  state.notifications = [...notices.items(), ...state.notifications];
  const answerNotice = (data: AnswerNotice) => {
    const answered = notices.answer(data);
    state.notifications = state.notifications.map((n) => (n.id === data.notification ? notices.resolved(n, data) : n));
    return answered;
  };
  const limits = new MockLimits(chat);
  for (const extra of options.chats ?? []) { chat.seedResults(extra.title, extra.results); }
  // the phone feature's files chat (FNLOOM_UI_MOCK_FILES), left out otherwise so other features' chat lists stay as they were
  if (process.env['FNLOOM_UI_MOCK_FILES'] === 'true') { chat.seedFiles(); }
  // the chat-messages feature's two chats (FNLOOM_UI_MOCK_CHAT_MESSAGES), left out otherwise for the same reason
  if (process.env['FNLOOM_UI_MOCK_CHAT_MESSAGES'] === 'true') { chat.seedChatMessages(); }
  const stories = (options.stories ?? []).map((story) => chat.seedStory(story));
  options.seeded?.(stories);
  const admin = new MockAdmin(chat, Date.now);
  const stores = new MockStores(Date.now);
  const library = new MockResources(Date.now());
  const build2 = new MockBuild2(admin, chat, Date.now);
  /** The models Models › Models lists: the admin's, then many more. */
  const extraModels = moreModels();
  const listedModels = (): ModelInfo[] => [...admin.models, ...extraModels];
  const build4 = new MockBuild4(admin, owner);
  const fns = new MockFns();
  const build8 = new MockData(Date.now);
  const build9 = new MockBuild9(Date.now);
  const claudeChat = chat.seedClaude(CLAUDE_WAITING, PERMIT_PREVIEW, QUESTION_ASK);
  build9.seedClaude(claudeChat.chat, claudeChat.waiting);
  const fsCluster = fsAuthoringGraph();
  const sampleIds = new Set<string>(SAMPLE_NODES.map((n) => n.id));
  const graphNodes = [...SAMPLE_NODES, ...fsCluster.nodes.filter((n) => !sampleIds.has(n.id))];
  const graphEdges = [...SAMPLE_EDGES, ...fsCluster.edges];
  const graph = new ContextGraphDouble(owner(), Date.now);
  graph.records.push(...contextFolderSamples(Date.now()));
  // context as questions: every part of Review, every status, the markers, and an item with metadata and history
  graph.records.push(...reviewSamples(Date.now(), owner()));
  // plans: a chat with a plan's card (some questions answered, some ruled out), answered on its card or the Context page
  const planned = chat.seedPlan(samplePlan(Date.now()).description, Json.parse(samplePlan(Date.now(), owner())));
  const plans = new PlanDouble(owner(), Date.now(), planned.run);
  // a plan being written (watched live) and a plan's research with the plan agent's own chat
  limits.seedLivePlan(samplePlan(Date.now(), owner()), plans);
  // a research waiting for approval, with the hub's own card
  chat.seedResearch(planned.run, Json.parse(RESEARCH_ARGS(planned.run)), RESEARCH_PREVIEW, { args: wireType(hub.defs.fns.plan_research.args), locked: ['run', 'focus'] });
  // the Context page's group tree: Shared and a family group under it, the person's own, and top-level groups an admin adds
  const owners = new OwnersDouble();
  // a group turned off (and one under it), and a removed system's group offered for clean-up
  const shareRules = { view: { visibility: 'public' as const, with: [] }, add: { visibility: 'public' as const, with: [] }, manage: { visibility: 'private' as const, with: [] } };
  owners.groups = [
    ...owners.groups,
    { id: 'grp_archive', name: 'Old projects', parent: 'shared', owner: owner(), level: 'manage', path: ['Shared', 'Old projects'], items: 14, proposals: 0, off: true, rules: shareRules, wellKnown: false },
    { id: 'grp_archive_notes', name: 'Meeting notes', parent: 'grp_archive', owner: owner(), level: 'manage', path: ['Shared', 'Old projects', 'Meeting notes'], items: 6, proposals: 0, offAbove: 'Old projects', rules: shareRules, wellKnown: false },
    { id: 'systems/oldcal', name: 'oldcal', parent: 'systems', owner: owner(), level: 'manage', path: ['Systems', 'oldcal'], items: 9, proposals: 0, orphaned: true, rules: shareRules, wellKnown: true },
  ];
  const insight = new InsightDouble(Date.now);
  plans.onChange = (run, plan) => { chat.updateResult(run, Json.parse(plan)); };
  // an older, wider plan with long option labels, listed under it on the Plans tab (its graph's labels must part)
  plans.plans.set(CROWDED_PLAN_RUN, { plan: crowdedPlan(Date.now()), createdAt: Date.now() - 9_000_000 });
  // build 5: the database system, one instance (`shop`) with its tables and saved queries
  const shopConfig = { value: SHOP_CONFIG, version: 3, setBy: owner(), setAt: Date.now() - 86_400_000 };
  const DATABASE = SystemName.parse('database');
  admin.systems.set(DATABASE, systemView({
    name: 'database', description: 'Query and change SQL databases: every table is a type, every query asked for is kept as a fn.', status: 'connected', version: '0.1.0',
    counts: systemCounts({ fns: 5 }), configType: DATABASE_CONFIG_TYPE, config: shopConfig, defaultInstance: 'shop',
  }));
  build2.instances.set(DATABASE, [instanceView({ system: 'database', instance: 'shop', description: 'Shop orders (Postgres)', version: '0.1.0', config: shopConfig })]);
  // build 6: a system fs hosts, and fs's files for the explorer
  const explorer = new MockExplorer();
  const RANDOM = SystemName.parse('random');
  admin.systems.set(RANDOM, systemView({ name: 'random', description: 'Rolls dice; written and installed from the chat.', status: 'connected', version: '0.2.0', counts: systemCounts({ fns: 1 }), configType: undefined, config: undefined, host: HOSTED_RANDOM }));
  /** A system as the admin pages get it, with its instances. */
  const reviews = new MockReviews(() => NOW);
  // systems' config pages: each listed with its real config type, its review naming its config component
  const configs = new MockConfigs(options.configs ?? []);
  for (const one of configs.systems) { admin.systems.set(one.view.name, one.view); reviews.put(one.review); }
  /** A script's state for a system's config page: its saved config (none: it needs one, a first run). */
  const setConfigState = (state: MockConfigState): void => {
    const view = admin.system(state.system);
    const config = state.config === null ? undefined : { value: state.config, version: (view.config?.version ?? 0) + 1, setBy: owner(), setAt: Date.now() };
    admin.systems.set(view.name, { ...view, config, needsConfig: config === undefined, status: config === undefined ? 'needs-config' : 'connected' });
    const reviewed = configs.systems.find((one) => one.view.name === state.system)?.review;
    if (reviewed !== undefined) { reviews.ownPage(reviewed, state.ownPage ?? 'approved'); }
  };
  const withInstances = (view: ReturnType<MockAdmin['system']>): ReturnType<MockAdmin['system']> => ({ ...view, instances: [...(options.pages?.systemInstances?.[view.name] ?? build2.instancesOf(view.name))], stage: reviews.stage(view.name) });
  /** Tell every signed-in browser about a change (set once the app exists). */
  let announce: (event: UserEvent) => void = () => undefined;
  /** The hub name an admin set; undefined goes back to the default. */
  let hubName: string | undefined;
  const identity = (): HubIdentity => ({ ...hubNameOf(hubName, undefined), version: '0.0.0-mock' });
  let hubZone: string | undefined;
  const zoneView = (): HubTimeZoneView => (hubZone === undefined ? { timeZone: 'UTC', source: 'machine', machine: 'UTC' } : { timeZone: hubZone, source: 'setting', machine: 'UTC' });

  // context sources: answered from the Sources tab's test double (a handbook folder and a paused zip)
  const sourceState = new SourcesDouble();
  // Google Drive signs in (one sign-in): Ada's two Google accounts from the calendar's page, the default with Drive, home without it
  sourceState.kinds = [...SAMPLE_KINDS.map((one) => (one.kind === 'google-drive' ? DRIVE_KIND : one)), FS_KIND];
  sourceState.connections = [
    googleAccount('cnx_mock_work', 'ada@work.example', { isDefault: true, scopes: ['https://www.googleapis.com/auth/drive.file'] }),
    googleAccount('cnx_mock_home', 'ada@home.example', { missingScopes: ['https://www.googleapis.com/auth/drive.file'] }),
  ];
  const sources = fakeSourcesApi(sourceState);
  const sourceSignIns = fakeSignInApi(sourceState);
  // the vault: answered from the vault pages' test double (a secret waiting for its value, a plain one set, one per person)
  const vault = fakeVaultApi();
  // compaction: the chat's test double (no compactions yet, a chat well inside its model's window, the hub's defaults)
  const compaction = fakeChatApi();
  // the models page's search settings (who filters search hits, the text and image embedders): the admin pages' test double
  const searching = fakeAdminApi();
  // hub events: the catalog, a morning's log with a cause chain, consumers and settings; a new event on the tail now and then
  // whole-hub backups: two made before, and one being made (about six seconds) once asked
  const backupState: { kept: HubBackupEntry[]; making: { startedAt: number; sealed: boolean } | undefined } = {
    kept: [
      { name: 'fnloom-backup-20261228T021500000Z-a1b2c3', path: '/home/ada/.fnloom/backups/fnloom-backup-20261228T021500000Z-a1b2c3', madeAt: NOW - 86_400_000, version: '0.0.0-mock', bytes: 182_452_224, keys: 'sealed', database: 'included' },
      { name: 'fnloom-backup-20261221T021500000Z-d4e5f6', path: '/home/ada/.fnloom/backups/fnloom-backup-20261221T021500000Z-d4e5f6', madeAt: NOW - 8 * 86_400_000, version: '0.0.0-mock', bytes: 175_112_192, keys: 'plain', database: 'included' },
    ],
    making: undefined,
  };
  const backupsView = (): HubBackupsView => {
    const making = backupState.making;
    const total = 190_840_832;
    if (making !== undefined && Date.now() - making.startedAt >= 6_000) {
      const at = Date.now();
      const made: HubBackupEntry = { name: `fnloom-backup-${new Date(at).toISOString().replace(/[-:.]/g, '')}-0a0b0c`, path: '/home/ada/.fnloom/backups/fnloom-backup-new', madeAt: at, version: '0.0.0-mock', bytes: total, keys: making.sealed ? 'sealed' : 'plain', database: 'included' };
      backupState.kept = [made, ...backupState.kept].slice(0, 5);
      backupState.making = undefined;
    }
    const now = backupState.making;
    const done = now === undefined ? 0 : Math.min(total, Math.round(total * (Date.now() - now.startedAt) / 6_000));
    return {
      folder: '/home/ada/.fnloom/backups', keep: 5, backups: backupState.kept, databaseExternal: false,
      ...(now === undefined ? {} : { current: { startedAt: now.startedAt, by: owner(), step: done < total / 3 ? 'Copying the database' : 'Copying files', done, total } }),
    };
  };
  const events = mockEvents(() => Date.now());
  /** The admin's other signed-in devices (Settings › Account), as the hub lists them: the last seen first; each sign-in starts them again. */
  const seedDevices = () => [
    { id: IDS.authSession.parse('aus_mock_phone'), device: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1', signedInAt: Date.now() - 9 * 86_400_000, lastSeenAt: Date.now() - 2 * 3_600_000 },
    { id: IDS.authSession.parse('aus_mock_cli'), device: 'node', signedInAt: Date.now() - 3 * 86_400_000, lastSeenAt: Date.now() - 3 * 86_400_000 },
  ];
  const otherDevices = seedDevices();
  const real = implement(hubWebSpec)
    .middleware(telemetry.server(tel, { level: 'debug', response: { status: true, duration: true, error: true }, logger: declaredStatusLogger(options.logger ?? logger) }))
    .middleware(bearerAuth.server(hubAuth, {
      secret: SECRET, claims: AccessClaims,
      toUser: (claims) => (state.account !== undefined && claims.actor === state.account.user.id ? state.account.user : null),
    }))
    .middleware(adminOnly, async (io) => io.next())
    // the mock has one person, who hears every event
    .middleware(ownEvents, async (io) => io.next())
    .middleware(sessionWatch, async (io) => io.next())
    .middleware(tailEvents, async (io) => io.next())
    .handlers(answered({
      setup: () => ({ needsAdmin: state.account === undefined, name: identity().name, version: identity().version, signInOptions: [] }),
      identity: () => identity(),
      setHubName: ({ data }) => {
        hubName = data.name ?? undefined;
        announce({ type: 'identity', identity: identity() });
        return identity();
      },
      hubTimeZone: () => zoneView(),
      setHubTimeZone: ({ data }) => {
        hubZone = data.timeZone ?? undefined;
        return zoneView();
      },
      createAdmin: ({ data }) => state.tokensFor(state.makeAdmin(data.name, data.email, data.password).user),
      signIn: ({ data, fail }) => {
        const account = state.account;
        if (account?.user.email !== data.email || account.password !== data.password) { return fail(401, { reason: 'Wrong email or password.' }); }
        otherDevices.splice(0, otherDevices.length, ...seedDevices());
        return state.tokensFor(account.user);
      },
      refresh: ({ data }) => {
        const actor = state.refreshTokens.get(data.refresh);
        if (actor === undefined || state.account === undefined) { throw new Error('unknown refresh token'); }
        state.refreshTokens.delete(data.refresh);
        return state.tokensFor(state.account.user);
      },
      signOut: () => undefined,
      // one-tap phone sign-in: one link at a time, used once
      redeemPhoneSignIn: ({ data, fail }) => {
        const account = state.account;
        if (account === undefined || phoneToken === undefined || data.token !== phoneToken) { return fail(401, { reason: 'This sign-in link has expired or was used already. Make a new one on the computer: Settings › App › Use it on your phone.' }); }
        phoneToken = undefined;
        return state.tokensFor(account.user);
      },
      phoneSignInWho: ({ data, fail }) => {
        const account = state.account;
        if (account === undefined || phoneToken === undefined || data.token !== phoneToken) { return fail(401, { reason: 'This sign-in link has expired or was used already. Make a new one on the computer: Settings › App › Use it on your phone.' }); }
        return { name: account.user.name, email: account.user.email };
      },
      // the hub's secure address: on, its own authority, a home network and Tailscale (FNLOOM_UI_MOCK_LOCAL_ONLY: kept to this computer)
      https: () => mockHttps(),
      setHttps: ({ data }) => { httpsOn = data.on; return mockHttps(); },
      createPhoneSignIn: () => {
        phoneToken = `mock-phone-${String(Date.now())}`;
        return { token: phoneToken, expiresAt: Date.now() + 2 * 60_000 };
      },
      me: ({ user }) => user,
      // a browser reporting its place, or one set by hand: the admin with it (kept for nothing; the mock has one admin)
      setPlace: ({ data, user }) => { const { source, ...place } = data; return { ...user, ...place, placeSource: source === 'manual' ? 'manual' : 'device' }; },
      hubClock: () => ({ now: Date.now() }),
      // the account page: the one admin, the hub's first account (so it keeps its password), in no group
      account: ({ user }) => ({ ...user, disabled: false, createdAt: NOW, breakGlass: true, password: true, identities: [], groups: [] }),
      // the account's password and signed-in devices: this browser, an iPhone and the command line, until signed out
      changePassword: ({ data }) => {
        if (state.account === undefined || data.current !== state.account.password) throw reject(403, 'WRONG_PASSWORD', 'That isn’t your current password.');
        state.account = { ...state.account, password: data.password };
        const signedOut = otherDevices.length;
        otherDevices.splice(0);
        return { signedOut };
      },
      signedInDevices: ({ jwt, req }) => [
        { id: jwt.session, device: req.headers.get('user-agent') ?? 'unknown', signedInAt: Date.now() - 4 * 86_400_000, lastSeenAt: Date.now(), current: true },
        ...otherDevices.map((device) => ({ ...device, current: false })),
      ],
      signOutDevice: ({ data }) => {
        const at = otherDevices.findIndex((device) => device.id === data.device);
        if (at < 0) throw reject(404, 'NOT_FOUND', 'That device isn’t signed in to your account.');
        otherDevices.splice(at, 1);
        return { signedOut: 1 };
      },
      signOutOtherDevices: () => ({ signedOut: otherDevices.splice(0).length }),
      notifications: ({ data }) => {
        const all = state.notifications.filter((n) => data.unread !== true || !n.read);
        const page = PageRequest.parse(legacyOf(data));
        const start = page.cursor === undefined ? 0 : Number(page.cursor);
        const end = start + (page.limit ?? 30);
        return { items: all.slice(start, end), ...(end < all.length ? { cursor: String(end) } : {}) };
      },
      noticeReply: ({ data }) => notices.view(data.notification),
      answerNotification: ({ data }) => answerNotice(data),
      respondNotification: ({ data }) => answerNotice(data),
      // a ChatGPT plan that connects when any address is pasted
      chatgptPlan: () => state.chatgptPlan,
      startChatgptSignIn: () => ({ id: 'mock-sign-in', url: 'https://auth.openai.com/log-in' }),
      chatgptSignIn: () => ({ status: 'waiting' as const }),
      finishChatgptSignIn: () => {
        state.chatgptPlan = { offered: true, status: 'connected', email: 'ada@example.com', models: ['GPT-6.2 Sol', 'GPT-6.3 Astra', 'GPT-6 Luna'] };
        return { status: 'connected' as const };
      },
      cancelChatgptSignIn: () => ({ ok: true }),
      disconnectChatgptPlan: () => { state.chatgptPlan = { offered: true, status: 'disconnected', email: 'ada@example.com', models: [] }; return { ended: true }; },
      myNotifyMe: () => notices.personView(),
      setMyNotifyMe: ({ data }) => { notices.person = data.value; return notices.personView(); },
      notifyMeSettings: () => notices.settingsView(),
      setNotifyMeSettings: ({ data }) => { notices.settings = data.value; return { value: data.value, setBy: owner(), updatedAt: Date.now() }; },
      readNotifications: ({ data }) => {
        const ids = new Set(data.ids);
        state.notifications = state.notifications.map((n) => (ids.has(n.id) ? { ...n, read: true } : n));
      },
      capabilities: () => ({ ...chat.capabilities(), ...build2.voice() }),
      // no extensions on the mock (the public build's); the outside-images setting as an admin left it
      extensions: () => [],
      hubCapabilities: () => ({ capabilities: [...PERSONAL_CAPABILITIES], seats: PERSONAL_SEATS, notices: [] }),
      // zero data retention: off until an admin requires it
      zdr: () => ({ ...state.zdr, problems: [] }),
      setZdr: ({ data }) => { state.zdr = { value: data, setBy: owner(), updatedAt: Date.now() }; return { ...state.zdr, problems: [] }; },
      // limits: the admin's ceilings, changing a limit and carrying on, a chat's subagents (`mockLimits.ts`)
      limitSettings: () => limits.settings(),
      setLimitSettings: ({ data }) => limits.setSettings(data.value, owner()),
      changeLimit: ({ data }) => limits.change(data),
      requestLimit: () => ({ asked: 1 }),
      subagentView: ({ data }) => limits.view(data),
      outsideImages: () => ({ value: state.outsideImages }),
      setOutsideImages: ({ data }) => { state.outsideImages = data.value; return { value: data.value, setBy: state.account?.user.id, updatedAt: Date.now() }; },
      chatSuggestions: () => ({ value: chat.chatSuggestions }),
      setChatSuggestions: ({ data }) => { chat.chatSuggestions = data.value; return { value: data.value, setBy: state.account?.user.id, updatedAt: Date.now() }; },
      // action messages: both on, the Linear server's actions with the messages a model wrote
      actionMessages: () => build9.actionMessages(),
      setActionMessages: ({ data }) => build9.setActionMessages(data.value),
      actionTemplates: ({ data }) => build9.actionTemplates(data.instance),
      editActionTemplates: ({ data }) => build9.editActionTemplates(data.fn, data.templates),
      resetActionTemplates: ({ data }) => build9.resetActionTemplates(data.fn),
      rewriteActionTemplates: ({ data }) => build9.rewriteActionTemplates(data.fn),
      sessions: ({ data }) => {
        const { search, archived } = SessionPage.parse(legacyOf(data));
        return { items: chat.list(search, archived ?? false) };
      },
      session: ({ data }) => chat.session(data.session),
      createSession: ({ data }) => chat.create(data.title),
      updateSession: ({ data }) => {
        const { session, title, archived, notify, systems, agent, model, mode, contextor, fnMode, folder, instances, instructions, reasoning, citations } = data;
        return chat.update(session, {
          ...(title === undefined ? {} : { title }), ...(archived === undefined ? {} : { archived }), ...(notify === undefined ? {} : { notify }), ...(systems === undefined ? {} : { systems }),
          ...(agent === undefined ? {} : { agent }), ...(model === undefined ? {} : { model }), ...(mode === undefined ? {} : { mode }), ...(contextor === undefined ? {} : { contextor }), ...(fnMode === undefined ? {} : { fnMode }),
          ...(folder === undefined ? {} : { folder }), ...(instances === undefined ? {} : { instances }),
          ...(instructions === undefined ? {} : { instructions }), ...(reasoning === undefined ? {} : { reasoning }), ...(citations === undefined ? {} : { citations }),
        }, true);
      },
      deleteSession: ({ data }) => chat.remove(data.session),
      branchSession: ({ data }) => chat.branch(data.session, data.message, data.keep),
      limits: ({ data }) => chat.limits(data.session),
      // spending: a chat's whole cost, reports by grouping and tool, and the setting for what people see
      sessionCost: () => mockSessionCost(),
      spending: ({ data }) => mockSpendReport(data.by, data.period, Date.now()),
      mySpending: ({ data }) => mockSpendReport(data.by, data.period, Date.now()),
      toolUsage: () => mockToolUsage(Date.now()),
      // the fns catalogue: every connected system's fns, as the systems pages list them (generated records don't fit their schema)
      fns: () => ({ items: [...admin.systems.keys()].flatMap((system) => admin.fns(system)) }),
      spendingVisibility: () => ({ value: spendingState.visibility }),
      // the request cost warning: off until the admin sets a threshold, then a fixed estimate for the draft
      requestWarning: () => ({ on: spendingState.warning.threshold !== undefined, value: spendingState.warning }),
      setRequestWarning: ({ data }) => { spendingState.warning = data.value; return { on: data.value.threshold !== undefined, value: data.value, updatedAt: Date.now() }; },
      requestEstimate: ({ data }) => mockRequestEstimate(data.text, data.attachments, Date.now()),
      // which model a chat uses: the hub's default (OpenRouter's router, which picked Llama last time) or the chat's own choice
      modelVisibility: () => ({ value: modelVisibility.value, shown: true }),
      setModelVisibility: ({ data }) => { modelVisibility.value = data.value; return { value: data.value, updatedAt: Date.now(), shown: true }; },
      chatModel: ({ data }) => {
        const choice = chat.session(data.session).model;
        const last = { model: 'openrouter/auto', provider: 'openrouter', routedTo: MOCK_ROUTED, at: Date.now() - 60_000 };
        return choice !== undefined && 'model' in choice ? { shown: true, next: { source: 'chat' as const, model: choice.model }, last } : { shown: true, next: { source: 'default' as const, model: 'openrouter/auto', auto: 'router' as const }, last };
      },
      answerModels: ({ data }) => ({
        shown: true,
        answers: data.messages.map((message) => ({ message, models: [{ model: 'openrouter/auto', provider: 'openrouter', routedTo: MOCK_ROUTED, calls: 1, failed: 0, subagent: false }] })),
      }),
      setSpendingVisibility: ({ data }) => { spendingState.visibility = data.value; return { value: data.value, updatedAt: Date.now() }; },
      messages: ({ data }) => chat.page(data.session, data.cursor, data.limit ?? 50),
      // as the hub keeps a sent file: a hub upload the model reads by uri, a picture's marks and marked copy beside it
      send: ({ data }) => chat.send(data.session, data.parts.map((part) => (part.type !== 'file' ? part : library.keepSent(part))), data.replyTo, data.waitFor),
      hold: ({ data }) => chat.hold(data.session, data.turn, data.action),
      invoke: ({ data }) => { options.pages?.invoked?.(data.fn, data.args); return chat.invoke(data.session, data.fn, data.args); },
      control: ({ data }) => chat.control(data.session, data.action, data.runs),
      controls: ({ data }) => chat.controls(data.session),
      // who is in a chat, by name: the one account owns it, and the chat agent answers
      sessionPeople: ({ data }) => chat.session(data.session).participants.map((p) => (chat.session(data.session).importedView?.people.some((one) => one.actor === p.actor) === true
        ? { actor: p.actor, name: chat.session(data.session).importedView?.people.find((one) => one.actor === p.actor)?.name ?? 'Someone', role: p.role }
        : p.actor === owner()
        ? { actor: p.actor, name: state.account?.user.name ?? MOCK_ADMIN.name, email: state.account?.user.email ?? MOCK_ADMIN.email, role: p.role }
        : p.actor === SHARED_BY.actor ? { actor: p.actor, name: SHARED_BY.name, email: 'nora@example.com', role: p.role } : { actor: p.actor, name: 'Agent', role: p.role })),
      background: ({ data }) => chat.background(data.run),
      undoTurn: ({ data }) => chat.undo(data.turn),
      tree: ({ data }) => chat.tree(data.turn),
      run: ({ data }) => chat.run(data.run),
      runControls: ({ data }) => chat.runControls(data.run),
      controlRun: ({ data }) => chat.controlRun(data.run, data.action),
      llmCall: ({ data }) => chat.llmCall(data.id),
      suggest: ({ data }) => (data.text.length < 12 ? [] : [
        { kind: 'fn' as const, name: 'fs/read_file' as const, description: 'Read a file', score: 0.82 },
        { kind: 'context' as const, name: 'fs/docs' as const, description: 'The design docs', score: 0.74 },
      ]),
      mentions: ({ data }) => chat.mentions(data.query),
      mentionHover: ({ data }) => chat.hover(data.target),
      waiting: ({ data }) => chat.waiting(data.session),
      approvals: ({ data }) => chat.approvalsOf(data.runs),
      // the widgets system's charts, when its client is built (the bundle's contract declares their shapes)
      contributions: ({ data }) => (data.registry === HUB_VISUALS && existsSync(WIDGETS_CLIENT) ? [{ registry: HUB_VISUALS, name: 'category', label: 'Bars', system: SystemName.parse('widgets') }] : []),
      // a search within a plan (its Context tab) is the plan double's
      searchFns: ({ data }) => (data.plan === undefined ? build8.widgets(data) ?? fns.search(data) : plans.search(data)),
      // a person's own run: approving a plan's staged context is the plan double's; anything else is generated
      startRun: (io) => {
        // the plan viewer's knobs too
        if (io.data.fn === 'hub/plan_knob') return chat.personRun(io.data.fn, io.data.args, Json.parse(plans.knob(PlanKnobArgs.parse(io.data.args), owner())));
        // a tasks page's change (a move, a claim, a field changed in place): the sample project takes it, as by `invoke`
        if (io.data.fn.startsWith('tasks/')) { options.pages?.invoked?.(io.data.fn, io.data.args); return chat.personRun(io.data.fn, io.data.args, null); }
        // the Data page's ask in words, its Save as widget and a type's generated fns: the hub data query double
        const asked = recordsQueryRunOutput(io.data.fn, io.data.args);
        if (asked !== undefined) return chat.personRun(io.data.fn, io.data.args, asked);
        if (io.data.fn !== 'hub/plan_approve') return generated.startRun(io);
        const result = plans.approve(PlanApproveArgs.parse(io.data.args), owner());
        return chat.personRun(io.data.fn, io.data.args, Json.parse(result));
      },
      // build 8: stored data, widgets' row actions and version history
      dataSets: ({ data }) => build8.sets(data),
      records: ({ data }) => build9.records(data) ?? { items: [] },
      recordTable: ({ data }) => build8.table(data),
      record: ({ data }) => build8.record(data),
      saveRecord: ({ data }) => build8.save(data, owner()),
      updateRecord: ({ data }) => build8.update(data, owner()),
      removeRecord: ({ data }) => build8.remove(data),
      recordVersions: ({ data }) => build8.versions(data),
      rowActions: () => build8.actions(),
      itemVersions: ({ data }) => build8.itemVersions(data),
      fnFacts: ({ data }) => fns.facts(data.fn),
      fnExamples: ({ data }) => fns.examples(data),
      autoClassifier: () => fns.classifier(),
      setAutoClassifier: ({ data, user }) => fns.setClassifier(data, user.id),
      clientLogs: ({ data }) => fns.log(data),
      exploreRoots: () => explorer.roots(),
      exploreList: ({ data }) => explorer.list(data.uri),
      exploreRead: ({ data }) => explorer.read(data.uri),
      approve: ({ data }) => chat.approve(data.approval, data.approve),
      answer: ({ data }) => { chat.answer(data.call, data.value); },
      presence: () => undefined,
      systems: () => admin.list().map(withInstances),
      system: ({ data }) => withInstances(admin.system(data.system)),
      pairings: ({ data }) => admin.pairingsWith(data.status),
      approvePairing: ({ data }) => {
        // the pairing page names the instance and sets the config in the same step
        const answered = admin.answerPairing(data.pairing, data.approve, data.instance);
        if (answered.system !== undefined && data.config !== undefined) { admin.configure(answered.system, data.config); }
        return answered;
      },
      createPairingToken: ({ data }) => ({ token: mintId('pairingToken'), expiresAt: Date.now() + data.expiresIn }),
      configAction: ({ data }) => ({ result: configs.answer(data.system, data.action, data.input) }),
      // how the hub signs in to each provider, as a config page's `SignInApp` part and Settings show it
      signInApps: () => configs.signInApps(),
      setSignInApp: ({ data }) => configs.setSignInApp(data),
      clearSignInApp: ({ data }) => configs.clearSignInApp(data.provider),
      configureSystem: ({ data }) => (build9.has(data.system) && data.instance !== undefined ? build9.configure(data.system, data.instance, data.config) : admin.configure(data.system, data.config)),
      enableSystem: ({ data }) => {
        if (data.context !== undefined) { graph.switchSystem(data.system, data.context); }
        return admin.enable(data.system, data);
      },
      switchItem: ({ data }) => {
        const system = reviews.systemOf(data.name);
        if (system !== undefined) { reviews.switchItem(system, data, data.on); }
        return data.section === 'fns' ? admin.switchFn(data.name, data.on) : graph.switchItem(data.name, data.on);
      },
      switchPart: ({ data }) => reviews.switchItem(data.system, data, data.on),
      systemReview: ({ data }) => reviews.review(data.system),
      goLive: ({ data }) => reviews.goLive(data),
      approveReview: ({ data }) => reviews.approve(data),
      rejectReview: ({ data }) => reviews.reject(data.system),
      decideReview: ({ data }) => reviews.decide(data),
      testCall: () => reviews.testCall(),
      refusals: ({ data }) => reviews.refusals(data),
      // build 7: the graph of every system's items, from the sample graph
      // the sample graph with the fs system's real authoring context, so the fs cluster is real-sized (build 8)
      graph: ({ data }) => graphOf(data, graphNodes, graphEdges),
      systemParts: ({ data }) => systemPartsOf(data.system),
      removeSystem: ({ data }) => admin.remove(data.system),
      // a carried system (an extension package's) installs from a folder named after it in the mock
      installSystem: ({ data }) => admin.install('carried' in data.source ? { path: data.source.carried } : data.source, data.autoStart ?? true),
      systemStore: ({ data }) => stores.view(data.system, data.instance),
      systemStoreMove: ({ data }) => stores.move(data.system, data.instance, data.to),
      systemStoreMoveState: () => stores.state(),
      systemStoreMoveAnswer: ({ data }) => stores.answer(data.answer),
      systemStoreBackups: () => stores.backups(),
      systemStoreBackupDelete: ({ data }) => stores.deleteBackup(data.backup),
      startSystem: ({ data }) => admin.process(data.system, 'running'),
      stopSystem: ({ data }) => admin.process(data.system, 'stopped'),
      upgradeSystem: ({ data }) => admin.upgrade(data.system, data.version),
      reimport: () => admin.reimport(),
      // plus the fns its chats, runs and graph open that the lists lack (mockOpenable.ts); a system it doesn't know has none, as the real hub answers
      systemFns: ({ data }) => withOpenable(data.system, build9.has(data.system) ? [] : data.system === 'database' ? shopFns(Date.now()) : data.system === 'widgets' ? build8.widgetFns(Date.now()) : admin.systems.has(data.system) ? admin.fns(data.system) : [], Date.now()),
      types: ({ data }) => {
        const known = [...shopTypes(Date.now()), ...build8.types(Date.now())].filter((type) => data.names.includes(type.name));
        return { types: known, missing: data.names.filter((name) => !known.some((type) => type.name === name)) };
      },
      // the `types` list (a system's or a fleet instance's types) and the `contexts` list (a system's context) are asked for through `query`
      query: ({ data }) => {
        if (data.list === 'contexts') {
          const found = graph.list({ query: data.query });
          return { items: found.items.map((record) => Json.parse(record)), sort: [{ field: 'name', dir: 'asc' as const }], total: found.items.length, ...(found.cursor === undefined ? {} : { cursor: found.cursor }) };
        }
        if (data.list !== 'types') { return { items: [], sort: [], total: 0 }; }
        const wanted = isFilters(data.query);
        const items = shopTypes(Date.now()).filter((type) => (wanted['system'] ?? type.system) === type.system && (wanted['instance'] ?? type.instance) === type.instance);
        return { items: items.map((type) => Json.parse(type)), sort: [{ field: 'name', dir: 'asc' as const }], total: items.length };
      },
      systemLogs: ({ data }) => admin.output(data),
      providers: () => admin.providers,
      configureProvider: ({ data }) => admin.saveProvider(data),
      testProvider: () => ({ ok: true, models: 12, message: 'It works: the provider answered and offers 12 models.' }),
      models: () => admin.models,
      modelCategories: () => admin.categories,
      setModelCategory: ({ data }) => admin.saveCategory(data),
      budgets: () => admin.budgets,
      setBudget: ({ data }) => admin.saveBudget(data, owner()),
      priorityRules: () => admin.priorities,
      setPriority: ({ data }) => admin.savePriority(data, owner()),
      resolveLimits: () => admin.resolve(),
      policies: () => admin.policies,
      setPolicy: ({ data }) => admin.savePolicy(data, owner()),
      removeRule: ({ data }) => admin.removeRule(data),
      actors: ({ data }) => admin.actorsOf(data),
      actorSettings: () => admin.settings,
      setActorSetting: ({ data }) => admin.setSetting(data.setting, data.actor, data.value, owner()),
      runs: ({ data }) => { const { cursor, limit, ...filter } = RunPage.parse(legacyOf(data)); return admin.runs(filter, cursor, limit); },
      llmCalls: ({ data }) => { const { cursor, limit, ...filter } = LlmPage.parse(legacyOf(data)); return admin.llmCalls(filter, cursor, limit); },
      resources: ({ data }) => { const { cursor, limit, ...filter } = ResourcePage.parse(legacyOf(data)); return admin.resourceList(filter, cursor, limit); },
      resource: ({ data }) => admin.read(data.uri),
      browseResources: ({ data }) => library.browse(ResourceQuery.parse(legacyOf(data))),
      resourceForms: ({ data }) => library.forms(data.uri),
      readResource: ({ data }) => library.read(ResourceReadArgs.parse(data)),
      convertResource: ({ data }) => {
        const made = library.convert(data.uri, data.kind);
        announce({ type: 'resource', uri: data.uri, forms: library.forms(data.uri).record.forms ?? [] });
        return made;
      },
      downloadResource: ({ data }) => library.download(data.uri, data.form, '/api'),
      importResource: ({ data }) => ('url' in data ? library.importUrl(data.url) : library.importUpload(data.name, data.content.hash)),
      upload: ({ data }) => library.presign(data.name, data.mime),
      uploaded: ({ data }) => library.uploaded(data.upload),
      renameResource: ({ data }) => library.rename(data.uri, data.name),
      deleteResource: ({ data }) => library.remove(data.uri),
      // build 2: chat modes, model roles and limits, model calls, fn metrics, hub MCPs, fleets, packages and pairing pages
      previewSelection: ({ data }) => {
        const session = chat.session(data.session);
        return selectionReport({ mode: session.mode?.type ?? 'tools', contextor: session.contextor?.type ?? 'graph', linear: Math.min(6, Math.ceil(data.text.length / 40)) });
      },
      modelLimits: ({ data }) => build2.limitsOf(data.model),
      setModelLimits: ({ data }) => build2.setLimits(data.model, data.limits),
      modelRoles: () => build2.roles,
      setModelRole: ({ data }) => { const view = build2.setRole(data); announce({ type: 'capabilities' }); return view; },
      clearModelRole: ({ data }) => { const view = build2.clearRole(data.role); announce({ type: 'capabilities' }); return view; },
      modelCalls: ({ data }) => build2.modelCalls(ModelCallPage.parse(legacyOf(data))),
      modelCall: ({ data }) => build2.modelCall(data.id),
      fnMetrics: ({ data }) => build2.fnMetrics(data),
      fnMetricsDays: ({ data }) => build2.fnDays(data.fn, data.days),
      mcps: () => build2.mcpList(),
      mcp: ({ data }) => build2.mcp(data.mcp),
      createMcp: ({ data }) => build2.createMcp(data, owner()),
      updateMcp: ({ data }) => { const { mcp, ...change } = data; return build2.updateMcp(mcp, change); },
      rotateMcpSecret: ({ data }) => build2.rotate(data.mcp),
      deleteMcp: ({ data }) => build2.deleteMcp(data.mcp),
      previewMcp: ({ data }) => build2.preview(data.rules),
      mcpSessions: ({ data }) => build2.sessions(data.mcp),
      mcpSecrets: ({ data }) => build2.sessionSecrets(data.mcp),
      createMcpSecret: ({ data }) => build2.issueSecret(data.mcp, data.label, owner()),
      revokeMcpSecret: ({ data }) => build2.revokeSecret(data.mcp, data.secret),
      pairing: ({ data }) => build2.pairing(data.pairing),
      instances: ({ data }) => (build9.has(data.system) ? build9.instancesOf(data.system) : build2.instancesOf(data.system)),
      describeInstance: ({ data }) => build2.describe(data),
      switchInstance: ({ data }) => build2.switchInstance(data, owner()),
      // build 9: MCP servers and API services added from the browser, and a server's status
      addInstance: ({ data }) => build9.add(data),
      readFn: ({ data }) => options.pages?.read(data) ?? eventsRead(data) ?? build9.read(data) ?? drillRead(data) ?? recordsQueryRead(data) ?? null,
      // hub events (`mockEvents.ts`)
      eventLog: ({ data }) => events.handlers.eventLog({ data }),
      eventGet: ({ data }) => events.handlers.eventGet({ data }),
      eventSearch: ({ data }) => events.handlers.eventSearch({ data }),
      eventTypes: ({ data }) => events.handlers.eventTypes({ data }),
      hookRules: () => events.handlers.hookRules(),
      eventCatalog: () => events.handlers.eventCatalog(),
      setEventSettings: ({ data }) => events.handlers.setEventSettings({ data }),
      setSystemEvents: ({ data }) => events.handlers.setSystemEvents({ data }),
      eventCounts: ({ data }) => events.handlers.eventCounts({ data }),
      eventConsumers: () => events.handlers.eventConsumers(),
      setConsumerPersonal: ({ data }) => events.handlers.setConsumerPersonal({ data }),
      eventsSettings: () => events.handlers.eventsSettings(),
      setEventsSettings: ({ data }) => events.handlers.setEventsSettings({ data }),
      webhookRules: () => events.handlers.webhookRules(),
      webhookList: () => events.handlers.webhookList(),
      webhookCreate: ({ data }) => events.handlers.webhookCreate({ data }),
      webhookUpdate: ({ data }) => events.handlers.webhookUpdate({ data }),
      webhookRotate: ({ data }) => events.handlers.webhookRotate({ data }),
      webhookDelete: ({ data }) => events.handlers.webhookDelete({ data }),
      // the pages a test or screenshot run gives the mock, with their fleets' instances
      systemPages: () => [...(options.pages?.pages ?? [])],
      systemInstances: ({ data }) => [...(options.pages?.instances[data.system] ?? [])],
      installPackage: ({ data }) => build2.install(library.nameOf(data.zip.hash) ?? 'package.zip', data.zip.hash, data.instance),
      removeInstance: ({ data }) => (build9.has(data.system) ? build9.remove(data) : build2.removeInstance(data)),
      exportSystemData: ({ data }) => build2.exportData(data),
      // build 3: auto pair secrets and the decision model for suggestions
      autoPairs: ({ data }) => build3.autoPairs(data.system),
      revokeAutoPair: ({ data }) => build3.revoke(data.id),
      suggestDecision: () => build3.decision,
      setSuggestDecision: ({ data }) => build3.setDecision(data),
      previewSuggestions: () => build3.preview(),
      // build 4: pickers and visibility (a hub with more than one person, so the controls show)
      pick: ({ data }) => build4.pick(data),
      // the calendar's other sources: one, whose entry sits on the range's second day, due
      calendarEntries: ({ data }) => {
        const source = { fn: QualifiedName.parse('tasks/calendar'), system: SystemName.parse('tasks'), label: 'Tasks', description: 'Tasks by their scheduled time, else their due date.' };
        const asked = data.sources === undefined || data.sources.includes(source.fn);
        const entry = { id: 'rec_task_1', title: 'Send the invoices', start: data.from + 36 * 60 * 60 * 1000, due: true, category: 'Work', colour: '#d97706', source: source.fn, link: { page: { system: source.system, page: 'board', path: ['main'], query: { task: 'rec_task_1' } } } };
        return { sources: [source], entries: asked ? [entry] : [], problems: [] };
      },
      accessInfo: () => ({ multiUser: true }),
      access: ({ data }) => data.targets.map((target) => build4.access(readAccess(target))),
      setAccess: ({ data }) => build4.setAccess(readAccess(data.target), { visibility: data.sharing.visibility, with: readActors(data.sharing.with) }),
      // build 4: the calendar each person connects
      connectPages: () => [...build4.connectPages(), ...build9.connectPages()],
      connect: () => build4.connect(),
      updateConnection: ({ data }) => build4.updateConnection(data),
      disconnect: ({ data }) => build4.disconnect(data.connection),
      // the sources that sign in with an account (the warning before disconnecting it), from the Sources tab's double
      connectionSources: ({ data }) => sourceState.sources.filter((one) => one.connection === data.connection).map((one) => ({ id: one.id, name: one.name, kind: one.kind })),
      signInWays: () => ({ fnloom: true, hub: false }),
      connectCode: () => build4.connectCode(),
      connectCodeStatus: ({ data }) => build4.codeStatus(data.id),
      cancelConnectCode: ({ data }) => build4.cancelCode(data.id),
      // the context graph: every item, one item with its links, memory, links drawn by people, context from a resource
      contexts: ({ data }) => graph.list(data),
      contextItem: ({ data }) => graph.item(data.name),
      remember: ({ data }) => { const made = graph.remember(data); announce({ type: 'context', name: made.name }); return made; },
      updateMemory: ({ data }) => { const done = graph.update(data); announce({ type: 'context', name: done.name }); return done; },
      forget: ({ data }) => { const done = graph.forget(data.name); announce({ type: 'context', name: data.name }); return done; },
      linkContext: ({ data }) => { const made = graph.link(data); announce({ type: 'context', name: data.from }); return made; },
      unlinkContext: ({ data }) => { const done = graph.unlink(data); announce({ type: 'context', name: data.from }); return done; },
      contextFromResource: ({ data }) => {
        const made = graph.fromResource(data);
        for (const name of [...made.created, ...made.updated]) { announce({ type: 'context', name }); }
        return made;
      },
      // context as questions: statuses, Review, merging, metadata and the setting for new context (the one person is an admin)
      contextMetadata: ({ data }) => graph.review.metadata(data.name),
      setContextStatus: ({ data }) => { const done = graph.review.setStatus(data, { actor: owner(), admin: true }); for (const one of done.changed) { announce({ type: 'context', name: one.name }); } return done; },
      contextReview: ({ data }) => graph.review.review(data),
      mergeContext: ({ data }) => { const done = graph.review.merge(data, { actor: owner(), admin: true }); announce({ type: 'context', name: done.kept }); return done; },
      notDuplicate: ({ data }) => { const done = graph.review.notDuplicate(data, { actor: owner(), admin: true }); announce({ type: 'context', name: data.name }); return done; },
      reextractContext: ({ data }) => { const done = graph.review.reextract(data.names, { actor: owner(), admin: true }); for (const one of done.done) { announce({ type: 'context', name: one.name }); } return done; },
      newContextStatus: () => graph.review.setting,
      contextPlans: () => plans.list(),
      contextPlan: ({ data }) => plans.get(data),
      answerPlan: ({ data }) => plans.answer(data, owner()),
      planResearchChoices: () => plans.choices(),
      planNotes: ({ data }) => plans.notesView(data.run),
      planAgent: () => plans.agent(),
      setPlanAgent: ({ data }) => plans.setAgent(data),
      contextGroups: () => ({ groups: owners.groups }),
      // a group turned off and on, and one removed with everything in it (the confirmation counts first)
      switchContextGroup: ({ data }) => {
        owners.groups = owners.groups.map((group) => (group.id === data.id ? { ...group, off: !data.on } : group));
        const found = owners.groups.find((group) => group.id === data.id);
        if (found === undefined) { throw new Error('no such group'); }
        return found;
      },
      deleteContextGroup: ({ data }) => {
        const inside = owners.groups.filter((group) => group.id === data.id || group.parent === data.id);
        const counts = { groups: inside.length, items: inside.reduce((sum, group) => sum + group.items, 0), sources: 1, resources: 12 };
        if (data.dryRun !== true) { owners.groups = owners.groups.filter((group) => !inside.includes(group)); }
        return { removed: data.dryRun !== true, ...counts };
      },
      // the fs kind's instances and folders; every other kind's choices from the Sources tab's double
      sourceChoices: ({ data }) => (data.kind === 'fs' ? fsChoices(data.field, data.parent) : sources.choices.call(data)),
      // the Context page's views: the tester (its steps streamed), saved traces, costs, activity, health, tests and feedback
      traceContext: ({ data }) => insight.test(data, (trace, step) => { announce({ type: 'trace', trace, step }); }),
      contextTraces: () => insight.list(),
      contextTrace: ({ data }) => insight.one(data.id),
      contextCosts: ({ data }) => insight.costs(data),
      contextActivity: () => insight.activity(),
      contextHealth: () => insight.health(),
      contextUsage: ({ data }) => ({ items: insight.usage(data.names) }),
      contextFeedback: () => ({ items: insight.feedback }),
      contextTests: () => ({ tests: insight.tests }),
      runContextTests: () => ({ tests: insight.tests }),
      contextPrefs: () => ({ ...insight.prefs }),
      setContextPrefs: ({ data }) => { insight.prefs = { ...data }; return { ...data }; },
      // a generated proposals page never finishes (its schema nests), so the context page's Review asks the double
      contextProposals: ({ data }) => owners.page(data),
      addContextGroup: ({ data }) => {
        const parent = owners.groups.find((group) => group.id === data.parent);
        const onlyOwner = { visibility: 'private' as const, with: [] };
        const made = {
          id: `grp_${String(owners.groups.length)}`, name: data.name, ...(parent === undefined ? {} : { parent: parent.id }), ...(data.about === undefined ? {} : { about: data.about }),
          owner: owner(), level: 'manage' as const, path: [...(parent?.path ?? []), data.name], items: 0, proposals: 0, wellKnown: false,
          rules: { view: data.view ?? parent?.rules?.view ?? onlyOwner, add: data.add ?? parent?.rules?.add ?? onlyOwner, manage: data.manage ?? parent?.rules?.manage ?? onlyOwner },
        };
        owners.groups = [...owners.groups, made];
        return made;
      },
      setNewContextStatus: ({ data }) => graph.review.setNewStatus(data.value, { actor: owner(), admin: true }),
      // the context list's counts come from the graph; every other list's values are generated
      listValues: (io) => {
        if (io.data.list === 'contexts') { return graph.values(io.data.field).slice(0, io.data.limit ?? 8); }
        // the models list's providers, from its rows
        if (io.data.list === 'models' && io.data.field === 'provider') {
          const prefix = io.data.prefix ?? '';
          return [...new Set(listedModels().map((m) => m.provider))].filter((p) => p.startsWith(prefix)).slice(0, io.data.limit ?? 8).map((value) => ({ value, count: listedModels().filter((m) => m.provider === value).length }));
        }
        return generated.listValues(io);
      },
      // Models › Models: the admin's models and a couple of hundred more, searched, filtered, sorted and paged
      modelList: ({ data }) => modelListPage(listedModels(), new Map(build2.roles.flatMap((role) => (role.resolved !== undefined && 'model' in role.resolved ? [[role.resolved.model, [role.role]] as const] : []))), data),
      sourceKinds: () => sources.kinds.call(),
      sourceConnections: ({ data }) => sourceSignIns.sourceConnections.call(data),
      connectSource: ({ data }) => sourceSignIns.connectSource.call(data),
      contextSources: ({ data }) => sources.list.call(data),
      contextSource: ({ data }) => sources.get.call(data),
      addContextSource: ({ data }) => sources.add.call(data),
      updateContextSource: ({ data }) => sources.update.call(data),
      removeContextSource: ({ data }) => sources.remove.call(data),
      syncContextSource: ({ data }) => sources.sync.call(data),
      previewSourceList: ({ data }) => sources.preview.call(data),
      sourceListPage: ({ data }) => sources.listPage.call(data),
      sourceWanted: ({ data }) => sources.wanted.call(data),
      sourceFileReady: ({ data }) => sources.ready.call(data),
      sourceFiles: ({ data }) => sources.files.call(data),
      decideSourceFiles: ({ data }) => sources.decide.call(data),
      reevaluateSource: ({ data }) => sources.reevaluate.call(data),
      pauseContextSources: ({ data }) => sources.pause.call(data),
      rollbackSource: ({ data }) => sources.rollback.call(data),
      releaseSourceFile: ({ data }) => sources.release.call(data),
      sourceSyncs: ({ data }) => sources.syncs.call(data),
      sourceAudit: ({ data }) => sources.audit.call(data),
      compactions: ({ data }) => compaction.compactions.call(data),
      compact: ({ data }) => compaction.compact.call(data),
      compactionCheck: ({ data }) => compaction.compactionCheck.call(data),
      undoCompaction: ({ data }) => compaction.undoCompaction.call(data),
      myCompaction: ({ data }) => compaction.myCompaction.call(data),
      myChatView: ({ data }) => compaction.myChatView.call(data),
      setMyChatView: ({ data }) => compaction.setMyChatView.call(data),
      myChatPolicy: ({ data }) => compaction.myChatPolicy.call(data),
      chatSettingsPolicy: ({ data }) => compaction.chatSettingsPolicy.call(data),
      setChatSettingsPolicy: ({ data }) => compaction.setChatSettingsPolicy.call(data),
      setMyCompaction: ({ data }) => compaction.setMyCompaction.call(data),
      hubCompaction: ({ data }) => compaction.hubCompaction.call(data),
      setHubCompaction: ({ data }) => compaction.setHubCompaction.call(data),
      // chats in and out: the chat's test double (a Markdown or JSON file, a zip's link, an import of three conversations)
      // a chat the mock holds exports as the hub exports it (JSON with its history), and such an export imports as the same chat
      chatExport: ({ data }) => (data.format === 'json' && chat.sessions.has(data.session)
        ? mockChatExport(chat, data.session, { id: owner(), name: state.account?.user.name ?? MOCK_ADMIN.name, email: state.account?.user.email ?? MOCK_ADMIN.email }, Date.now())
        : compaction.chatExport.call(data)),
      chatsExport: ({ data }) => compaction.chatsExport.call(data),
      chatImport: ({ data }) => {
        const bytes = library.bytesOf(data.file.hash);
        const restored = bytes === undefined ? undefined : mockChatImport(chat, bytes, { owner: owner(), folder: data.folder, archive: data.archive, now: Date.now() });
        return restored ?? compaction.chatImport.call(data);
      },
      searchDecisions: ({ data }) => searching.searchDecisions.call(data),
      setSearchDecision: ({ data }) => searching.setSearchDecision.call(data),
      imageEmbedding: ({ data }) => searching.imageEmbedding.call(data),
      setImageEmbedding: ({ data }) => searching.setImageEmbedding.call(data),
      embedder: ({ data }) => searching.embedder.call(data),
      setEmbedder: ({ data }) => searching.setEmbedder.call(data),
      vaultList: ({ data }) => vault.vaultList.call(data),
      vaultGet: ({ data }) => vault.vaultGet.call(data),
      vaultDeclare: ({ data }) => vault.vaultDeclare.call(data),
      vaultSet: ({ data }) => vault.vaultSet.call(data),
      vaultClear: ({ data }) => vault.vaultClear.call(data),
      vaultShare: ({ data }) => vault.vaultShare.call(data),
      vaultHostDecide: ({ data }) => vault.vaultHostDecide.call(data),
      vaultRemove: ({ data }) => vault.vaultRemove.call(data),
      vaultUses: ({ data }) => vault.vaultUses.call(data),
      vaultReveal: ({ data }) => vault.vaultReveal.call(data),
      vaultFnNeeds: ({ data }) => vault.vaultFnNeeds.call(data),
      // Browse systems: one signed package from the public marketplace, its review, and its install
      marketplaceSearch: () => ({ listings: MARKET_LISTINGS, sources: [{ name: 'public', capability: 'marketplace.public' }], problems: [], hub: { runsOn: 'server' as const, url: 'https://hub.example.com' } }),
      marketplaceDetails: ({ data }) => mockMarketDetails(data.source, data.name, options.marketDetails),
      // Calendar is installed (1.4.0-beta.2): its review is the upgrade to the 1.4.0 listed
      marketplaceReview: ({ data }) => (data.name === 'calendar' ? {
        ...MARKET_REVIEW, name: data.name, version: '1.4.0',
        preview: { ...MARKET_REVIEW.preview, title: 'Upgrade Calendar 1.4.0-beta.2 → 1.4.0', parts: [{ type: 'text' as const, text: 'Events and free time across calendars.\n\nFrom the public marketplace, published by fnloom; its SHA-256 and the marketplace\'s signature checked out.' }] },
      } : GUIDE_PICKS.includes(data.name) ? {
        ...MARKET_REVIEW, name: data.name, version: '0.4.0',
        preview: { ...MARKET_REVIEW.preview, title: `Install ${data.name} 0.4.0`, parts: [{ type: 'text' as const, text: `The ${data.name} system, from the public marketplace, published by fnloom; its SHA-256 and the marketplace's signature checked out.` }] },
      } : MARKET_REVIEW),
      // a recommended system the Setup guide installs shows on the hub, waiting for its review
      marketplaceInstall: ({ data }) => {
        if (GUIDE_PICKS.includes(data.name)) {
          state.guideInstalled.add(data.name);
          reviews.installed(data.name);
          return { system: data.name, instance: InstanceName.parse('main'), version: '0.4.0' };
        }
        return { system: SystemName.parse('notes'), instance: InstanceName.parse('main'), version: '1.2.0' };
      },
      // the Setup guide: the mock's facts (a model, no search by meaning yet, one system waiting) and the admin's progress
      guideFacts: () => (state.guideFresh ? freshFacts() : mockGuideFacts(state.guideInstalled, (system) => reviews.stage(system), state.guideMachine)),
      myGuide: () => state.guide,
      setMyGuide: ({ data }) => { state.guide = data; return data; },
      // Settings › Updates › Backups: two kept, and one made over about six seconds when asked
      hubBackups: () => backupsView(),
      makeHubBackup: ({ data }) => { backupState.making = { startedAt: Date.now(), sealed: data.passphrase !== undefined }; return backupsView(); },
    }));

  // the endpoints `real` answers; server() fails to compile unless these and the generated rest cover every endpoint once
  const realNames = [
    'setup', 'identity', 'setHubName', 'hubTimeZone', 'setHubTimeZone', 'createAdmin', 'signIn', 'refresh', 'signOut', 'redeemPhoneSignIn', 'phoneSignInWho', 'https', 'setHttps', 'createPhoneSignIn', 'me', 'setPlace', 'hubClock', 'account', 'changePassword', 'signedInDevices', 'signOutDevice', 'signOutOtherDevices', 'notifications', 'readNotifications', 'noticeReply', 'answerNotification', 'respondNotification', 'myNotifyMe', 'setMyNotifyMe', 'notifyMeSettings', 'setNotifyMeSettings',
    'capabilities', 'extensions', 'hubCapabilities', 'zdr', 'setZdr', 'controls', 'sessionPeople', 'limitSettings', 'setLimitSettings', 'changeLimit', 'requestLimit', 'subagentView', 'outsideImages', 'setOutsideImages', 'chatSuggestions', 'setChatSuggestions', 'actionMessages', 'setActionMessages', 'actionTemplates', 'editActionTemplates', 'resetActionTemplates', 'rewriteActionTemplates', 'types', 'sessions', 'session', 'createSession', 'updateSession', 'deleteSession', 'branchSession', 'limits', 'sessionCost', 'spending', 'mySpending', 'toolUsage', 'spendingVisibility', 'setSpendingVisibility', 'requestWarning', 'setRequestWarning', 'requestEstimate', 'modelVisibility', 'setModelVisibility', 'chatModel', 'answerModels', 'fns', 'messages', 'send', 'hold', 'invoke', 'control', 'background', 'undoTurn',
    'tree', 'run', 'runControls', 'controlRun', 'startRun', 'llmCall', 'suggest', 'mentions', 'mentionHover', 'waiting', 'approve', 'answer', 'approvals', 'contributions', 'presence',
    'marketplaceSearch', 'marketplaceDetails', 'marketplaceReview', 'marketplaceInstall', 'guideFacts', 'myGuide', 'setMyGuide', 'modelList', 'chatgptPlan', 'startChatgptSignIn', 'chatgptSignIn', 'finishChatgptSignIn', 'cancelChatgptSignIn', 'disconnectChatgptPlan',
    'searchFns', 'fnFacts', 'fnExamples', 'autoClassifier', 'setAutoClassifier', 'clientLogs', 'query', 'exploreRoots', 'exploreList', 'exploreRead',
    'systems', 'system', 'pairings', 'approvePairing', 'createPairingToken', 'configAction', 'signInApps', 'setSignInApp', 'clearSignInApp', 'configureSystem', 'enableSystem', 'switchItem', 'switchPart', 'systemReview', 'goLive', 'approveReview', 'rejectReview', 'decideReview', 'testCall', 'refusals', 'graph', 'systemParts', 'removeSystem', 'installSystem', 'systemStore', 'systemStoreMove', 'systemStoreMoveState', 'systemStoreMoveAnswer', 'systemStoreBackups', 'systemStoreBackupDelete', 'startSystem',
    'stopSystem', 'upgradeSystem', 'reimport', 'systemFns', 'systemLogs', 'providers', 'configureProvider', 'testProvider', 'models', 'modelCategories', 'setModelCategory',
    'budgets', 'setBudget', 'priorityRules', 'setPriority', 'resolveLimits', 'policies', 'setPolicy', 'removeRule', 'actors', 'actorSettings', 'setActorSetting',
    'runs', 'llmCalls', 'resources', 'resource',
    'upload', 'uploaded', 'browseResources', 'resourceForms', 'readResource', 'convertResource', 'downloadResource', 'importResource', 'renameResource', 'deleteResource', 'contextFromResource',
    'previewSelection', 'modelLimits', 'setModelLimits', 'modelRoles', 'setModelRole', 'clearModelRole', 'modelCalls', 'modelCall', 'fnMetrics', 'fnMetricsDays',
    'mcps', 'mcp', 'createMcp', 'updateMcp', 'rotateMcpSecret', 'deleteMcp', 'previewMcp', 'mcpSessions', 'mcpSecrets', 'createMcpSecret', 'revokeMcpSecret', 'pairing', 'instances', 'describeInstance', 'switchInstance', 'installPackage', 'removeInstance', 'exportSystemData', 'addInstance', 'readFn', 'systemPages', 'systemInstances',
    'autoPairs', 'revokeAutoPair', 'suggestDecision', 'setSuggestDecision', 'previewSuggestions',
    'pick', 'calendarEntries', 'accessInfo', 'access', 'setAccess', 'connectPages', 'connect', 'updateConnection', 'disconnect', 'signInWays', 'connectCode', 'connectCodeStatus', 'cancelConnectCode', 'sourceConnections', 'connectSource', 'connectionSources',
    'contexts', 'contextItem', 'remember', 'updateMemory', 'forget', 'linkContext', 'unlinkContext',
    'contextMetadata', 'setContextStatus', 'contextReview', 'mergeContext', 'notDuplicate', 'reextractContext', 'newContextStatus', 'setNewContextStatus', 'listValues', 'contextPlans', 'contextPlan', 'answerPlan', 'planResearchChoices', 'planNotes', 'planAgent', 'setPlanAgent', 'contextGroups', 'addContextGroup', 'switchContextGroup', 'deleteContextGroup', 'sourceChoices', 'contextProposals',
    'traceContext', 'contextTraces', 'contextTrace', 'contextCosts', 'contextActivity', 'contextHealth', 'contextUsage', 'contextFeedback', 'contextTests', 'runContextTests', 'contextPrefs', 'setContextPrefs',
    'sourceKinds', 'contextSources', 'contextSource', 'addContextSource', 'updateContextSource', 'removeContextSource', 'syncContextSource', 'previewSourceList', 'sourceListPage', 'sourceWanted',
    'sourceFileReady', 'sourceFiles', 'decideSourceFiles', 'reevaluateSource', 'pauseContextSources', 'rollbackSource', 'releaseSourceFile', 'sourceSyncs', 'sourceAudit',
    'compactions', 'compact', 'compactionCheck', 'undoCompaction', 'myCompaction', 'setMyCompaction', 'myChatView', 'setMyChatView', 'myChatPolicy', 'chatSettingsPolicy', 'setChatSettingsPolicy', 'hubCompaction', 'setHubCompaction',
    'chatExport', 'chatsExport', 'chatImport',
    'searchDecisions', 'setSearchDecision', 'imageEmbedding', 'setImageEmbedding', 'embedder', 'setEmbedder',
    'vaultList', 'vaultGet', 'vaultDeclare', 'vaultSet', 'vaultClear', 'vaultShare', 'vaultHostDecide', 'vaultRemove', 'vaultUses', 'vaultReveal', 'vaultFnNeeds',
    'dataSets', 'records', 'recordTable', 'record', 'saveRecord', 'updateRecord', 'removeRecord', 'recordVersions', 'rowActions', 'itemVersions',
    'hubBackups', 'makeHubBackup', 'eventLog', 'eventGet', 'eventSearch', 'eventTypes', 'hookRules', 'eventCatalog', 'setEventSettings', 'setSystemEvents', 'eventCounts', 'eventConsumers', 'setConsumerPersonal', 'eventsSettings', 'setEventsSettings',
    'webhookRules', 'webhookList', 'webhookCreate', 'webhookUpdate', 'webhookRotate', 'webhookDelete',
  ] as const;
  // system names must match their pattern, which the generator can't read from a regex
  const systemName = (g: { rng: () => number }): string => SYSTEM_NAMES[Math.floor(g.rng() * SYSTEM_NAMES.length)] ?? 'fs';
  const overrides = { fields: { name: systemName, system: systemName } };
  // generated answers for the endpoints `real` answers only in part (`listValues` for lists other than context)
  const generated = mockHandlers(hubWebSpec, { seed: 'harness-ui', now: () => NOW, overrides });
  const rest = implement(hubWebSpec).handlers(ask(mockHandlers(hubWebSpec, { seed: 'harness-ui', now: () => NOW, overrides, except: realNames })));
  const app = server(hubWebSpec, [real, rest]);
  chat.attach((session, event) => { app.emit('session', { session }, event); });
  // the live tail: a task moves every few seconds
  setInterval(() => { app.emit('eventTail', { user: owner() }, events.next()); }, 6_000).unref();
  admin.attach({ user: (event) => { app.emit('user', { user: owner() }, event); }, log: (system, line) => { app.emit('systemLog', { system }, line); } });

  let live = 0;
  /** Push a new notification to every signed-in browser. */
  const notify = (): void => {
    const sample = LIVE[live++ % LIVE.length];
    if (sample === undefined) { return; }
    const notification = fixture(Notification, {
      id: mintId('notification'), user: owner(), reason: sample.reason, title: sample.title, body: sample.body,
      link: { session: 'ses_live' }, read: false, pushed: false, createdAt: Date.now(),
    });
    state.notifications = [notification, ...state.notifications];
    app.emit('user', { user: notification.user }, { type: 'notification', notification });
  };

  announce = (event) => { app.emit('user', { user: owner() }, event); };
  return { app, configs, setConfigState, notify, tick: () => { admin.tick(); }, library, setGuide: (setting) => {
    if (setting.fresh !== undefined) { state.guideFresh = setting.fresh; }
    if (setting.machine !== undefined) { state.guideMachine = setting.machine; }
    if (setting.reset === true) {
      for (const name of state.guideInstalled) { reviews.forget(SystemName.parse(name)); }
      state.guideInstalled.clear();
    }
  } };
}

/** How long before its access token expires a socket is closed (the hub's `FNLOOM_WS_TOKEN_MARGIN` default). */
const TOKEN_MARGIN = 10_000;

/** When a socket closes: a little before the access token in its URL expires; never without one. */
function socketCloseAt(req: Request): number | undefined {
  const token = new URL(req.url).searchParams.get('access_token');
  if (token === null || token === '') { return undefined; }
  try {
    const { exp } = verifyJwt(token, { secret: SECRET });
    return exp === undefined ? undefined : exp * 1_000 - TOKEN_MARGIN;
  } catch {
    return Date.now();
  }
}

/**
 * Whether to take a socket: as the hub does, one opened with an access token that is no longer good (expired, or never
 * signed by this hub) is refused at the upgrade, and the browser sees only the socket closing. One without a token is
 * taken (the calls made before sign-in).
 */
function socketAdmitted(req: Request): boolean {
  const token = new URL(req.url).searchParams.get('access_token');
  if (token === null || token === '') { return true; }
  try {
    verifyJwt(token, { secret: SECRET });
    return true;
  } catch {
    return false;
  }
}

/** Serve the mock hub on `port`: the API under `/api` (as the real hub serves it) and the socket at `/ws`. */
export function serveMockHub(port: number, options: MockHubOptions & { notifyEvery: number; logEvery?: number }): { stop: () => Promise<void>; notify: () => void } {
  const { app, configs, setConfigState, notify, tick, library, setGuide } = mockHub(options);
  const listener = createRequestListener(app);
  const httpServer = http.createServer((req, res) => {
    req.url = (req.url ?? '/').replace(/^\/api(?=\/|$)/, '') || '/';
    if (req.url.startsWith(MOCK_UPLOADS) && req.method === 'PUT') {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => { chunks.push(chunk); });
      req.on('end', () => {
        const ok = library.receive(req.url?.slice(MOCK_UPLOADS.length) ?? '', new Uint8Array(Buffer.concat(chunks)));
        res.writeHead(ok ? 200 : 404);
        res.end();
      });
      return;
    }
    // a UI test setting the hub up for the Setup guide (`MockGuideSetting`): brand new and back, no machine, picks taken away
    if (req.url === MOCK_GUIDE && req.method === 'POST') {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => { chunks.push(chunk); });
      req.on('end', () => {
        const parsed = MockGuideSetting.safeParse(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
        if (parsed.success) { setGuide(parsed.data); }
        res.writeHead(parsed.success ? 204 : 400);
        res.end();
      });
      return;
    }
    if (req.url.startsWith(MOCK_EXPORTS)) {
      res.writeHead(200, { 'content-type': 'application/zip', 'content-disposition': 'attachment' });
      res.end(Buffer.from(EMPTY_ZIP));
      return;
    }
    // a system's config page: its built client (`/clients/…`, as the hub serves it) or a script setting its state
    if (configs.serve(req, res, setConfigState)) { return; }
    const pageClient = req.url.startsWith(MOCK_CLIENTS) ? options.pages?.clients[req.url.slice(MOCK_CLIENTS.length).split('?')[0] ?? ''] : undefined;
    if (pageClient !== undefined && existsSync(pageClient)) {
      res.writeHead(200, { 'content-type': pageClient.endsWith('.css') ? 'text/css' : 'text/javascript' });
      res.end(readFileSync(pageClient));
      return;
    }
    if (req.url.split('?')[0] === `${MOCK_CLIENTS}fs/index.js` && existsSync(FS_CLIENT)) {
      res.writeHead(200, { 'content-type': 'text/javascript' });
      res.end(readFileSync(FS_CLIENT));
      return;
    }
    if (req.url.split('?')[0] === `${MOCK_CLIENTS}widgets/index.js` && existsSync(WIDGETS_CLIENT)) {
      res.writeHead(200, { 'content-type': 'text/javascript' });
      res.end(readFileSync(WIDGETS_CLIENT));
      return;
    }
    if (req.url.startsWith(MOCK_FILES)) {
      const file = library.file(req.url.slice(MOCK_FILES.length));
      res.writeHead(file === undefined ? 404 : 200, { 'content-type': file?.mime ?? 'text/plain', 'accept-ranges': 'bytes' });
      res.end(file === undefined ? 'not found' : Buffer.from(file.bytes));
      return;
    }
    listener(req, res);
  });
  // as the hub does: a socket closes a little before the access token it opened with expires (at once when that one
  // has expired), so the client reconnects with the token it has refreshed by then
  const sockets = handleUpgrade(app, httpServer, { path: '/ws', closeAt: socketCloseAt, admit: socketAdmitted });
  const timer = options.notifyEvery > 0 ? setInterval(notify, options.notifyEvery) : undefined;
  const ticker = (options.logEvery ?? 0) > 0 ? setInterval(tick, options.logEvery) : undefined;
  httpServer.listen(port, '0.0.0.0', () => { console.info('mock.hub.ready', { port, admin: MOCK_ADMIN.email }); });
  return {
    notify,
    stop: () => new Promise<void>((resolve, reject) => {
      clearInterval(timer);
      clearInterval(ticker);
      for (const ws of sockets.clients) { ws.terminate(); }
      sockets.close(() => { httpServer.close((error) => { if (error) { reject(error); } else { resolve(); } }); });
    }),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const settings = mockHubEnv.parse();
  const hub = serveMockHub(settings.FNLOOM_MOCK_PORT, { needsAdmin: settings.FNLOOM_MOCK_NEEDS_ADMIN, notifyEvery: settings.FNLOOM_MOCK_NOTIFY_EVERY, logEvery: settings.FNLOOM_MOCK_LOG_EVERY });
  const stop = (): void => { void hub.stop().then(() => process.exit(0)); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
