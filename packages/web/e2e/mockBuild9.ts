/**
 * The mock hub's build 9 state: MCP servers and API services as fleets of the bundled `mcp` and `api` systems (one of
 * each to start: a Linear server over HTTP with a per-person OAuth sign-in, and a GitHub API with a shared token kept
 * sealed), adding one (`addInstance`), each server's status (`readFn` of `mcp/server_status`), and the `mcp`
 * system's instance-scoped connect page; the api system's services as `api/Service` records (a GitHub API signing in
 * with a shared token, and a status page open to all), for its admin page. The Claude fleet: the person's `claude/Session` records on two machines (one
 * waiting on them, with a running workflow), and a session's transcript (`readFn` of `claude/transcript`).
 */
import {
  ACTION_MESSAGES_DEFAULTS, checkActionTemplates, type ActionMessagesSettings, type ActionMessagesView, type ActionTemplates, type ActionTemplatesEdit, type ActionTemplatesRecord,
  type ActionTemplatesView, ActorId, QualifiedName,
  ConnectDecl, DataRecord, InstanceName, Json, mintId, SECRET_KEPT, qualify, SystemName, type AddInstance, type ApprovalPreview,
  type ConnectPage, type InstanceRef, type InstanceView, type ProposalAsk, type ReadTableArgs, type RecordPage, type RecordQuery, type RunId, type SessionId,
} from '@fnloom/core';
import { z } from 'zod';
// the claude system's own shapes (they ship with the system since item 9)
import { CLAUDE_SESSION_TYPE as SESSION_TYPE, CLAUDE_SYSTEM, ClaudeSession, ClaudeTranscriptQuery, type ClaudeTranscriptItem, type ClaudeTranscriptPage } from '@fnloom/system-claude';
import { instanceView } from '../src/admin/test/build2.ts';
// the mcp and api systems' own shapes (they ship with the systems since their admin pages moved there)
import { API_SERVICE_TYPE, API_SYSTEM, ApiService } from '@fnloom/system-api/services';
import { MCP_SYSTEM, McpServerStatus } from '@fnloom/system-mcp/servers';
import { fixture } from './fixture.ts';

const MCP = SystemName.parse(MCP_SYSTEM);
const API = SystemName.parse(API_SYSTEM);
const SERVER_STATUS_FN = qualify(MCP, 'server_status');

const MCP_CONNECT = fixture(ConnectDecl, {
  title: 'MCP sign-ins', description: 'Sign in to the MCP servers that need your own account.', icon: 'key', how: { flow: 'oauth' },
  settings: { name: 'obj', props: {} }, fns: {}, scope: 'instance', defaults: { on: true, ask: false },
});

const API_CONNECT = fixture(ConnectDecl, {
  title: 'API sign-ins', description: 'Sign in to the web API services that need your own credentials.', icon: 'globe', how: { flow: 'oauth' },
  settings: { name: 'obj', props: {} }, fns: {}, scope: 'instance', defaults: { on: true, ask: false },
});

/** What the connect cards read of a server's or service's config: its label, and whether its sign-in is shared. */
const CardConfig = z.object({ label: z.string().min(1), auth: z.object({ per: z.enum(['person', 'shared']).optional() }).optional() });

/** The Claude session that waits on the person. */
export const CLAUDE_WAITING = { instance: 'laptop', session: '0b6f3c1e-4a3e-4c55-9d5c-2f1e8a7b9c10' } as const;

/** The tool Claude waits to use, as its card shows it. */
export const PERMIT_PREVIEW: ApprovalPreview = {
  title: 'Claude wants to use Bash', irreversible: false,
  parts: [{ type: 'text', text: 'Run the checkout tests.' }, { type: 'code', language: 'bash', code: 'npm test -- checkout' }],
};

/** The question Claude asks, as the card's form. */
export const QUESTION_ASK: ProposalAsk = {
  type: { name: 'obj', props: { database: { type: { name: 'text' }, docs: 'Which database the checkout uses (shop or legacy).' } } }, into: 'answer',
};

const TRANSCRIPT: readonly ClaudeTranscriptItem[] = [
  { type: 'user', uuid: 'u1', text: 'The checkout test fails on CI. Find out why and fix it.' },
  { type: 'thinking', uuid: 'k1', text: 'Start with the failing test and the config it loads.' },
  { type: 'tool-use', uuid: 't1', id: 'tu1', tool: 'Bash', input: { command: 'npm test -- checkout', description: 'Run the checkout tests' } },
  { type: 'tool-result', uuid: 'r1', id: 'tu1', ok: false, text: 'FAIL src/checkout.test.ts\n  ✕ totals the cart (12 ms)\n    Expected 42.00, received 40.00' },
  { type: 'tool-use', uuid: 't2', id: 'tu2', tool: 'Read', input: { file_path: 'src/checkout/totals.ts' } },
  { type: 'tool-result', uuid: 'r2', id: 'tu2', ok: true, text: 'export function total(cart: Cart): number { … }' },
  { type: 'assistant', uuid: 'a1', text: 'The total skips the **delivery fee** when the cart has a coupon. Two configs set the fee; I need to know which database the checkout reads before I change it.' },
];

/** The Linear server's actions as the mock lists them: their input schemas, and the messages the model wrote for two. */
const LINEAR_ACTIONS: ReadonlyArray<{ readonly action: string; readonly input: Record<string, unknown>; readonly written?: ActionTemplates; readonly dropped?: ActionTemplatesRecord['dropped'] }> = [
  {
    action: 'create_issue', input: { type: 'object', properties: { title: { type: 'string' }, team: { type: 'string' }, description: { type: 'string' } }, required: ['title', 'team'] },
    written: {
      active: { one: 'Filing {args.title} for the {args.team} team…', many: 'Filing {n} issues…' },
      retry: { one: 'Filing {args.title} again…', many: 'Filing {n} issues again…' },
      done: { one: 'Filed {args.title}', many: 'Filed {n} issues' },
      failed: { many: '{n} issues could not be filed' },
    },
    dropped: [{ phase: 'failed', form: 'one', template: 'Could not file {args.name}', problem: '{args.name}: the action has no input field name.' }],
  },
  {
    action: 'search_issues', input: { type: 'object', properties: { query: { type: 'string' }, team: { type: 'string' } }, required: ['query'] },
    written: {
      active: { one: 'Searching Linear issues for {args.query}…', many: 'Running {n} issue searches…' },
      retry: { one: 'Searching for {args.query} again…', many: 'Retrying {n} issue searches…' },
      done: { one: 'Searched Linear issues for {args.query}', many: 'Ran {n} issue searches' },
      failed: { one: 'Searching for {args.query} failed', many: '{n} issue searches failed' },
    },
  },
  { action: 'update_issue', input: { type: 'object', properties: { id: { type: 'string' }, assignee: { type: 'string' }, state: { type: 'string' } }, required: ['id'] } },
];

/** The MCP servers, API services and Claude sessions, in memory. */
export class MockBuild9 {
  readonly #now: () => number;
  readonly fleets = new Map<SystemName, InstanceView[]>();
  #claude: DataRecord[] = [];
  /** The api system's services, as its records. */
  readonly #services: DataRecord[];

  constructor(now: () => number) {
    this.#now = now;
    const at = now() - 3_600_000;
    this.fleets.set(MCP, [instanceView({
      system: MCP, instance: 'linear', description: 'Linear issues', version: '0.1.0', dirs: undefined,
      config: { value: { label: 'Linear', transport: { type: 'http', url: 'https://mcp.linear.app/mcp' }, auth: { kind: 'oauth', per: 'person' }, trusted: false, approval: 'writes', prompts: true, resources: true, maxTools: 200, timeout: 120_000 }, version: 1, setBy: 'act_ada', setAt: at },
    })]);
    this.#services = [
      ApiService.parse({ name: 'github', label: 'GitHub', description: 'GitHub REST', baseUrl: 'https://api.github.com', auth: { kind: 'bearer', per: 'shared' }, headers: { Accept: 'application/vnd.github+json' }, openapi: 'https://api.github.com/openapi.json' }),
      ApiService.parse({ name: 'status', label: 'Status page', baseUrl: 'https://status.example.com/api/v2' }),
    ].map((service) => DataRecord.parse({
      id: mintId('record'), type: API_SERVICE_TYPE, value: Json.parse(service), title: service.label, version: 1, createdAt: at, updatedAt: at,
    }));
    this.fleets.set(API, [instanceView({
      system: API, instance: 'github', description: 'GitHub REST', version: '0.1.0', dirs: undefined,
      config: { value: { label: 'GitHub', baseUrl: 'https://api.github.com', auth: { kind: 'bearer', per: 'shared', token: SECRET_KEPT }, headers: { Accept: 'application/vnd.github+json' }, timeout: 60_000, maxBody: 2 * 1024 * 1024 }, version: 1, setBy: 'act_ada', setAt: at },
    })]);
  }

  /** The action message switches (both on in the mock, so its pages show them working). */
  #messages: ActionMessagesView = { value: { ...ACTION_MESSAGES_DEFAULTS, templates: true, live: true }, updatedAt: 0 };
  /** The Linear server's actions' messages, by fn. */
  readonly #actions = new Map<QualifiedName, ActionTemplatesRecord>();

  actionMessages(): ActionMessagesView {
    return this.#messages;
  }

  setActionMessages(value: ActionMessagesSettings): ActionMessagesView {
    this.#messages = { value, setBy: ActorId.parse('act_ada'), updatedAt: this.#now() };
    return this.#messages;
  }

  /** An MCP server's actions with their messages (only Linear has any). */
  actionTemplates(instance: InstanceName | undefined): ActionTemplatesView[] {
    if (instance !== undefined && instance !== 'linear') return [];
    return LINEAR_ACTIONS.map((one) => this.#actionView(one.action));
  }

  #actionView(action: string): ActionTemplatesView {
    const fn = QualifiedName.parse(`mcp/linear_${action}`);
    const spec = LINEAR_ACTIONS.find((one) => one.action === action);
    if (spec?.written !== undefined && !this.#actions.has(fn)) {
      this.#actions.set(fn, {
        fn, hash: 'mock', system: MCP, instance: InstanceName.parse('linear'), action, written: spec.written, dropped: [...(spec.dropped ?? [])], model: 'openai/gpt-5-nano',
        createdAt: this.#now() - 86_400_000, updatedAt: this.#now() - 86_400_000,
      });
    }
    const record = this.#actions.get(fn);
    const properties = spec?.input['properties'];
    const fields = typeof properties === 'object' && properties !== null ? Object.keys(properties) : [];
    return { fn, action, ...(record === undefined ? {} : { record }), fields };
  }

  #actionOf(fn: QualifiedName): string {
    return fn.replace(/^mcp\/linear_/, '');
  }

  editActionTemplates(fn: QualifiedName, templates: ActionTemplates): ActionTemplatesEdit {
    const action = this.#actionOf(fn);
    const spec = LINEAR_ACTIONS.find((one) => one.action === action);
    const checked = checkActionTemplates(templates, { input: Json.parse(spec?.input ?? {}) });
    if (checked.dropped.length > 0) return { view: this.#actionView(action), problems: checked.dropped };
    const view = this.#actionView(action);
    const now = this.#now();
    const base: ActionTemplatesRecord = view.record ?? { fn, hash: 'mock', system: MCP, instance: InstanceName.parse('linear'), action, written: { active: {}, retry: {}, done: {}, failed: {} }, dropped: [], createdAt: now, updatedAt: now };
    this.#actions.set(fn, { ...base, edited: checked.templates, editedBy: ActorId.parse('act_ada'), updatedAt: now });
    return { view: this.#actionView(action), problems: [] };
  }

  resetActionTemplates(fn: QualifiedName): ActionTemplatesView {
    const kept = this.#actions.get(fn);
    if (kept !== undefined) {
      const { edited: _edited, editedBy: _by, ...rest } = kept;
      this.#actions.set(fn, rest);
    }
    return this.#actionView(this.#actionOf(fn));
  }

  rewriteActionTemplates(fn: QualifiedName): ActionTemplatesView {
    this.#actions.delete(fn);
    return this.#actionView(this.#actionOf(fn));
  }

  /** Whether the mock keeps this system's fleet. */
  has(system: SystemName): boolean {
    return this.fleets.has(system);
  }

  instancesOf(system: SystemName): InstanceView[] {
    return this.fleets.get(system) ?? [];
  }

  add(input: AddInstance): InstanceRef {
    const at = this.#now();
    const view = instanceView({
      system: input.system, instance: input.instance, description: input.description ?? '', version: '0.1.0', dirs: undefined, status: 'connected',
      config: { value: input.config, version: 1, setBy: 'act_ada', setAt: at },
    });
    this.fleets.set(input.system, [...this.instancesOf(input.system), view]);
    return { system: input.system, instance: input.instance };
  }

  configure(system: SystemName, instance: InstanceName, config: Json): { version: number } {
    const list = this.instancesOf(system);
    const found = list.find((view) => view.instance === instance);
    const version = (found?.config?.version ?? 0) + 1;
    this.fleets.set(system, list.map((view) => (view.instance === instance ? { ...view, config: { value: config, version, setBy: 'act_ada', setAt: this.#now() } } : view)));
    return { version };
  }

  remove(ref: InstanceRef): { ok: boolean } {
    const list = this.instancesOf(ref.system);
    this.fleets.set(ref.system, list.filter((view) => view.instance !== ref.instance));
    return { ok: list.some((view) => view.instance === ref.instance) };
  }

  /** Seed the Claude fleet: the waiting session's cards are runs in its chat (`waiting`). */
  seedClaude(chat: SessionId, waiting: readonly RunId[]): void {
    const now = this.#now();
    const values: z.input<typeof ClaudeSession>[] = [
      {
        ...CLAUDE_WAITING, folder: 'C:/code/shop', title: 'Fix the checkout test', status: 'waiting', owner: 'act_ada', chat, permissionMode: 'default', waiting: [...waiting], asking: [],
        tasks: [
          { id: 'wf1', kind: 'workflow', name: 'release-check', description: 'Lint, test and build before the fix', status: 'running', progress: 'Step 2 of 3: tests (14/31 passed)', startedAt: now - 240_000, updatedAt: now - 20_000 },
          { id: 'ag1', kind: 'agent', name: 'Explore', description: 'Find where the delivery fee is set', status: 'done', parent: 'wf1', startedAt: now - 230_000, updatedAt: now - 200_000 },
          { id: 'sh1', kind: 'shell', description: 'npm run build -- --watch', status: 'running', progress: 'Rebuilt in 1.4 s', startedAt: now - 180_000, updatedAt: now - 30_000 },
        ],
        lastText: 'The total skips the delivery fee when the cart has a coupon.', model: 'claude-sonnet-4-5', turns: 3, costUsd: 0.42, startedAt: now - 300_000, updatedAt: now - 20_000,
      },
      {
        instance: 'laptop', session: '6a1d2e3f-0b4c-4d5e-8f6a-7b8c9d0e1f2a', folder: 'C:/code/harness', title: 'Tidy the router', status: 'working', owner: 'act_ada', permissionMode: 'acceptEdits',
        waiting: [], asking: [], tasks: [{ id: 'ag2', kind: 'agent', name: 'code-reviewer', description: 'Review the route table', status: 'running', startedAt: now - 60_000, updatedAt: now - 5_000 }],
        lastText: 'Moving the admin routes under one parent.', turns: 5, costUsd: 1.18, startedAt: now - 3_600_000, updatedAt: now - 90_000,
      },
      {
        instance: 'desktop', session: '9c8b7a6f-5e4d-4c3b-9a2f-1e0d9c8b7a6f', folder: 'D:/notes', title: 'Weekly notes summary', status: 'closed', owner: 'act_ada', permissionMode: 'plan',
        waiting: [], asking: [], tasks: [], lastText: 'Summed up 12 notes into three themes.', turns: 1, costUsd: 0.05, startedAt: now - 86_400_000, updatedAt: now - 82_000_000,
      },
    ];
    this.#claude = values.map((value, index) => DataRecord.parse({
      id: `rec_01JCLAUDE${String(index).padStart(17, '0')}`, type: SESSION_TYPE, value: Json.parse(ClaudeSession.parse(value)), owner: 'act_ada', title: value.title,
      version: 1, createdAt: value.startedAt, updatedAt: value.updatedAt,
    }));
  }

  /** A page of records of a type the mock keeps (the Claude sessions), or undefined for any other type. */
  records(query: RecordQuery): RecordPage | undefined {
    if (query.type === API_SERVICE_TYPE) {
      const named = query.query?.filters?.find((filter) => filter.field === 'name' && filter.op === 'is');
      const words = query.search?.toLowerCase();
      return { items: this.#services.filter((record) => (named === undefined || !('value' in named) || Reflect.get(Object(record.value), 'name') === named.value) && (words === undefined || JSON.stringify(record.value).toLowerCase().includes(words))) };
    }
    if (query.type !== SESSION_TYPE) { return undefined; }
    const filters = query.query?.filters ?? [];
    const words = query.search?.toLowerCase();
    const items = this.#claude.filter((record) => {
      const value = ClaudeSession.parse(record.value);
      const fields: Readonly<Record<string, string>> = { instance: value.instance, session: value.session, folder: value.folder, status: value.status };
      return filters.every((filter) => filter.op !== 'is' || fields[filter.field] === filter.value)
        && (words === undefined || [value.title, value.folder, value.lastText ?? ''].some((text) => text.toLowerCase().includes(words)));
    });
    return { items };
  }

  /** A read fn's answer: a server's status, a Claude transcript, or undefined for a fn the mock leaves to others. */
  read(input: ReadTableArgs): Json | undefined {
    if (input.fn === qualify(CLAUDE_SYSTEM, 'transcript')) {
      const query = ClaudeTranscriptQuery.parse(input.args);
      const items = query.agent === undefined ? TRANSCRIPT : TRANSCRIPT.slice(1, 3);
      // one item a stored message: a page from the start, or back from the newest
      const end = query.fromEnd ? Math.max(0, items.length - query.offset) : Math.min(items.length, query.offset + query.limit);
      const offset = query.fromEnd ? Math.max(0, end - query.limit) : Math.min(query.offset, end);
      const page: ClaudeTranscriptPage = { items: items.slice(offset, end), offset, end, ...(end < items.length ? { next: end } : {}) };
      return Json.parse(page);
    }
    if (input.fn !== SERVER_STATUS_FN) { return undefined; }
    const instance = InstanceName.parse(input.args['instance']);
    const linear = instance === 'linear';
    return Json.parse(fixture(McpServerStatus, {
      instance, state: linear ? 'needs-auth' : 'connected', tools: linear ? 0 : 3, prompts: linear ? 0 : 1, resources: 0, degraded: linear ? [] : ['search'],
      leftOut: 0, checkedAt: this.#now(), ...(linear ? { problem: 'Each person signs in to Linear first.' } : { server: { name: 'mock-server', version: '1.0.0', protocol: '2025-06-18' } }),
    }));
  }

  /** The `mcp` and `api` systems' connect pages: one card per server (a shared sign-in needs nothing of the person). */
  connectPages(): ConnectPage[] {
    const cards = (system: SystemName): ConnectPage['instances'] => this.instancesOf(system).map((view) => {
      const config = CardConfig.safeParse(view.config?.value);
      const label = config.success ? config.data.label : view.instance;
      const shared = config.success && config.data.auth?.per === 'shared';
      return { instance: view.instance, label: view.description || label, connect: { ...(shared ? {} : { flow: { flow: 'oauth' as const } }), share: false, title: `Sign in to ${label}` } };
    });
    return [
      { system: MCP, decl: MCP_CONNECT, ready: true, connections: [], instances: cards(MCP) },
      { system: API, decl: API_CONNECT, ready: true, connections: [], instances: cards(API) },
    ];
  }
}
