/**
 * The claude system's contract (`shared/`): a fleet of Claude Code sessions on one machine per instance, driven with
 * the Claude Agent SDK (the shapes a page or another system reads are in `session.ts`).
 *
 * - **Sessions:** `start_session` starts one in a configured folder, `send` messages it (resuming a closed one),
 *   `control` interrupts or stops it and switches its permission mode, `transcript` reads it a page at a time from
 *   Claude's own store. Each live session is a `claude/Session` record of its person, so the fleet is listed and
 *   searched with `hub/records_*`; `disk_sessions` lists every session in Claude's store.
 * - **Needs attention:** a tool Claude wants to use is a proposed run of `permit`, a question Claude (or an MCP server
 *   through it) asks is a proposed run of `answer` with a form; both wait for the session's person in the inbox and in
 *   the chat the session started from. Neither is ever called by the model. A mode that lets Claude do more on its own
 *   (`acceptEdits`, `auto`, `dontAsk`), asked for by `start_session` or `control`, is a proposed run of `allow_mode`
 *   for the session's person, every time (never remembered).
 * - **Tasks and workflows** are kept on the record (`ClaudeSession.tasks`) and reported as a waiting run's progress.
 * - **Imports:** `importables` lists Claude's agents, skills and MCP servers in a folder; `import` (an admin's
 *   approval) makes skills context with their `/command`, agents `claude/agent` fns, and MCP servers `mcp` instances.
 */
import { context, fn, ginAs, hub, kind, linear, system, type } from '@fnloom/sdk';
import {
  CLAUDE_SYSTEM, ClaudeAllowMode, ClaudeAnswer, ClaudeControl, ClaudeImport, ClaudeInstanceConfig, ClaudePermit, ClaudeSession, ClaudeSend, ClaudeStart,
  ClaudeTranscriptPage, ClaudeTranscriptQuery, ClaudeTurn,
} from './session.ts';
import {
  AgentPayload, AnswerOutcome, ControlOutcome, DiskSessionsPage, DiskSessionsQuery, FoldersList, FoldersQuery, ImportOutcome, ImportablesList, ImportablesQuery, ImportedSkill, PermitOutcome,
} from './shapes.ts';
import { CONFIG_ACTIONS } from './config.ts';
import { claudeEvents } from './events.ts';

export * from './config.ts';
export * from './session.ts';
export * from './shapes.ts';

/** The kind of an imported Claude agent's fn, qualified. */
export const AGENT_KIND = `${CLAUDE_SYSTEM}/agent`;

/** The claude system's pages (`/s/claude/<segment>`): the fleet, and one session (`/s/claude/session/<instance>/<session>`). */
export const CLAUDE_PAGES = { fleet: 'sessions', session: 'session' } as const;

/** An example session id, as the examples write it. */
const SESSION = '0b7c3c56-2f7e-4d2a-9d55-5c1f0f4e8a21';

const status = (active: string, done: string, failed: string) => ({
  active: { one: active, many: active },
  retry: { one: `${active} (again)`, many: `${active} (again)` },
  done: { one: done, many: done },
  failed: { one: failed, many: failed },
});

/** A live (or once live) session, mirrored as its person's record: the fleet is listed and searched in the hub. */
export const Session = type({
  description: 'A Claude Code session the harness runs: its folder, status, owner, open approvals and questions, tasks and workflows, and the last thing Claude said.',
  shape: ginAs(ClaudeSession),
  display: { label: 'Claude session', plural: 'Claude sessions', icon: 'terminal', title: 'title', subtitle: 'folder' },
  // its own events (session.*) say what a change means, so no record events
  records: { shape: 'table', owner: 'person', search: { text: ['title', 'folder', 'lastText'], embed: false }, events: false },
});
/** An imported skill, kept so it is declared as context again after a restart. */
export const Skill = type({
  description: 'A Claude skill imported as harness context, kept so it is offered again after a restart.',
  shape: ginAs(ImportedSkill),
  display: { label: 'Claude skill', plural: 'Claude skills', icon: 'book', title: 'name', subtitle: 'description' },
  records: { shape: 'table', owner: 'shared', search: { text: ['name', 'description'], embed: false } },
});

/** The claude system's contract. */
export const claude = system(CLAUDE_SYSTEM, {
  description: 'A fleet of Claude Code sessions: start them in folders, message them, answer what they ask, follow their tasks and workflows, and import Claude\'s agents, skills and MCP servers.',
  about: [
    'Claude Code: a separate coding agent that works on its own in a folder of a machine, for coding tasks that take many steps (fix a failing test, add a feature, review code). Each machine it runs on is an instance.',
    'Its fns start a session in an allowed folder (claude/folders lists them, claude/start_session starts one), message it (claude/send), interrupt or stop it (claude/control) and read what it did (claude/transcript). A session keeps working after your turn ends; the tools it wants and the questions it asks go to the person as cards, never to you.',
    'Its fn kind is claude/agent: a Claude agent imported with claude/import becomes a fn; running it starts a session as that agent with the task as its first message. claude/import also makes Claude skills into context with a /command, and is approved by an admin.',
    'Reach for it to hand a whole coding task to Claude Code, not for reading or editing a file yourself (that is fs). Load its guide (claude/guide) first.',
  ].join(' '),
  groups: [
    { name: 'sessions', title: 'Sessions', description: 'Start, message, interrupt and stop Claude Code sessions, and read their transcripts.' },
    { name: 'attention', title: 'Needs attention', description: 'The approvals and questions Claude waits on, answered by the session\'s person; never called by the model.' },
    { name: 'imports', title: 'Imports', description: 'Claude\'s agents, skills and MCP servers, made harness fns, context and MCP servers.' },
  ],
  // sessions are person-owned records; approvals and questions are proposed runs; agents are saved as fns
  // and it tells the hub what its sessions do (events)
  grants: { hub: ['data', 'approvals', 'fns', 'events'], calls: ['hub/fns_save', 'hub/add_instance', 'hub/system_get'] },
  // the fleet in the sidebar while the system is live, and one session's page reached from it (client/ draws both)
  pages: [
    { segment: CLAUDE_PAGES.fleet, title: 'Claude', description: 'Your Claude Code sessions on every machine: what each is doing, and what waits on you.', icon: 'code', nav: 'main', component: 'FleetPage' },
    { segment: CLAUDE_PAGES.session, title: 'Claude session', description: 'One Claude Code session: its transcript, tasks and what waits on you, with a message box.', icon: 'code', nav: 'hidden', component: 'SessionPage' },
  ],
  // its config page (client/ClaudeConfig.vue): folders picked on this machine, Claude Code checked, a hub MCP picked
  // from the ones the hub lets it use and tested
  configComponent: { component: 'ClaudeConfig', mode: 'replace', actions: ['browse_folders', 'check_folder', 'check_claude', 'hub_mcps', 'check_hub_mcp'] },
})
  .with({
    config: ginAs(ClaudeInstanceConfig),
    // the config page's checks (`configComponent.actions`): sent by an admin before claude has a valid config
    actions: CONFIG_ACTIONS,
    types: {
      Session,
      Skill,
    },
    events: claudeEvents,
    kinds: {
      agent: kind({
        description: 'An imported Claude agent (a Claude Code subagent such as a code reviewer), kept as a fn: running it starts a Claude Code session as that agent, with the task as its first message.',
        applicability: 'A Claude subagent definition (a code reviewer, a test writer) the harness should be able to hand work to, imported by claude/import.',
        payload: ginAs(AgentPayload),
        // starting a session is a write on the machine: every run asks unless a policy allows it
        approveChanges: false,
        status: status('Starting {fn}…', 'Ran {fn}', '{fn} failed'),
      }),
    },
    fns: {
      folders: fn({
        group: 'sessions',
        description: 'The folders on this machine that Claude sessions may start in and imports are read from, with their labels.',
        instructions: 'Call it before claude/start_session or claude/importables when the person has not named a folder you know is allowed: every folder given to those must be one of these or under one.',
        args: ginAs(FoldersQuery),
        returns: ginAs(FoldersList),
        examples: [{ args: {}, result: { instance: 'main', folders: [{ path: 'C:/code', label: 'Code' }] }, note: 'Sessions start in C:/code or a folder under it, such as C:/code/shop.' }],
        effects: { mode: 'read', free: true },
        tags: ['claude', 'read'],
      }),
      start_session: fn({
        group: 'sessions',
        description: 'Start a Claude Code session in a folder with a first message; it keeps working on its own and asks the person when it needs approval or an answer. Gives the session\'s instance, id and status (and Claude\'s reply with `wait`).',
        instructions: 'Use it to hand a coding task to Claude Code; write `prompt` as the whole task, with what done looks like, since Claude does not see this chat. `folder` must be under one of the instance\'s folders (claude/folders lists them). Leave `wait` off for long work: the session shows in the fleet and reports its tasks; set it to have this run wait for the first turn\'s answer. A `permissionMode` of acceptEdits, auto or dontAsk is asked of the person first (`modeAsked`): the session starts in default until they approve.',
        args: ginAs(ClaudeStart),
        returns: ginAs(ClaudeTurn),
        progress: linear,
        examples: [
          { args: { folder: 'C:/code/shop', prompt: 'Fix the failing checkout test and explain the cause.', wait: false }, result: { instance: 'main', session: SESSION, status: 'working' } },
          { args: { folder: 'C:/code/shop', prompt: 'List the scripts in package.json.', permissionMode: 'plan', wait: true }, note: 'A short question answered in this run.' },
        ],
        status: status('Starting a Claude session…', 'Started a Claude session', 'Starting a Claude session failed'),
        effects: { mode: 'write' },
        tags: ['claude', 'write'],
      }),
      send: fn({
        group: 'sessions',
        description: 'Send a message to a Claude Code session (a closed one is resumed first).',
        instructions: 'Use it to answer, redirect or continue a session the person names (its instance and id from claude/start_session or hub/records_find over claude/Session). With `wait` this run follows the turn (its tool uses and tasks as progress) and answers with Claude\'s reply.',
        args: ginAs(ClaudeSend),
        returns: ginAs(ClaudeTurn),
        progress: linear,
        examples: [{ args: { instance: 'main', session: SESSION, text: 'Also add a test for the empty cart.', wait: false }, result: { instance: 'main', session: SESSION, status: 'working' } }],
        status: status('Messaging Claude…', 'Messaged Claude', 'Messaging Claude failed'),
        effects: { mode: 'write' },
        tags: ['claude', 'write'],
      }),
      control: fn({
        group: 'sessions',
        description: 'Interrupt a Claude Code session\'s current turn, stop the session (it stays resumable), or only switch its permission mode (`action: "mode"` with `mode`).',
        instructions: 'Use `interrupt` when the person wants Claude to stop what it is doing now and wait; `stop` when they are done with the session; `mode` to change what Claude may do without asking (for example `plan` or `acceptEdits`) while it keeps working. acceptEdits, auto and dontAsk are asked of the person first (`modeAsked`): tell them and end your turn.',
        args: ginAs(ClaudeControl),
        returns: ginAs(ControlOutcome),
        examples: [
          { args: { instance: 'main', session: SESSION, action: 'interrupt' }, result: { instance: 'main', session: SESSION, status: 'idle' } },
          { args: { instance: 'main', session: SESSION, action: 'mode', mode: 'acceptEdits' }, result: { instance: 'main', session: SESSION, status: 'working' }, note: 'Switch the mode only; the turn keeps running.' },
        ],
        status: status('Controlling a Claude session…', 'Done', 'Controlling the session failed'),
        effects: { mode: 'write', free: true },
        tags: ['claude', 'write'],
      }),
      transcript: fn({
        group: 'sessions',
        description: 'Read a page of a Claude Code session\'s transcript (or one subagent\'s): what was said, thought, the tool uses and their results.',
        instructions: 'Page with `offset` set to `next`. Name a task id as `agent` for a subagent\'s own transcript.',
        args: ginAs(ClaudeTranscriptQuery),
        returns: ginAs(ClaudeTranscriptPage),
        examples: [{ args: { instance: 'main', session: SESSION, offset: 0, limit: 20 } }],
        effects: { mode: 'read', free: true },
        tags: ['claude', 'read'],
      }),
      disk_sessions: fn({
        group: 'sessions',
        description: 'Every Claude Code session in Claude\'s own store on this machine (also ones the harness did not start), newest first, a page at a time.',
        instructions: 'Admins only: the store holds every session on the machine. Resume one with claude/send.',
        args: ginAs(DiskSessionsQuery),
        returns: ginAs(DiskSessionsPage),
        examples: [{ args: { folder: 'C:/code/shop', offset: 0, limit: 10 } }],
        effects: { mode: 'read', free: true },
        tags: ['claude', 'read'],
      }),
      permit: fn({
        group: 'attention',
        description: 'Let Claude use a tool it waits on (the person\'s approval of the proposed run); a decline denies it with the reason.',
        instructions: 'Proposed by the system for the session\'s person; the model never calls it.',
        args: ginAs(ClaudePermit),
        returns: ginAs(PermitOutcome),
        examples: [{ args: { instance: 'main', session: SESSION, request: 'req_1', tool: 'Bash', input: { command: 'npm test' }, always: false } }],
        visibility: 'none',
        display: 'hidden',
        status: status('Allowing {args.tool}…', 'Allowed {args.tool}', 'Allowing {args.tool} failed'),
        effects: { mode: 'write', free: true },
        tags: ['claude'],
      }),
      allow_mode: fn({
        group: 'attention',
        description: 'Let a Claude Code session work in a mode where it does more without asking (the person\'s approval of the proposed run).',
        instructions: 'Proposed by the system for the session\'s person; the model never calls it.',
        args: ginAs(ClaudeAllowMode),
        returns: ginAs(ControlOutcome),
        examples: [{ args: { instance: 'main', session: SESSION, mode: 'acceptEdits' } }],
        visibility: 'none',
        display: 'hidden',
        // asked every time, with the mode on its card, and never remembered as a policy
        approval: { preview: true, remember: false },
        status: status('Switching the mode…', 'Switched the mode', 'Switching the mode failed'),
        effects: { mode: 'write', free: true },
        tags: ['claude'],
      }),
      answer: fn({
        group: 'attention',
        description: 'Give Claude the person\'s answer to a question it waits on (the form on the proposed run); a decline tells Claude the person did not answer.',
        instructions: 'Proposed by the system for the session\'s person; the model never calls it.',
        args: ginAs(ClaudeAnswer),
        returns: ginAs(AnswerOutcome),
        examples: [{ args: { instance: 'main', session: SESSION, request: 'req_2', from: 'question', answer: { q1: 'Postgres' } } }],
        visibility: 'none',
        display: 'hidden',
        status: status('Answering Claude…', 'Answered Claude', 'Answering Claude failed'),
        effects: { mode: 'write', free: true },
        tags: ['claude'],
      }),
      importables: fn({
        group: 'imports',
        description: 'The agents, skills and MCP servers Claude sees in a folder (user, project and plugin scope), and whether each is imported.',
        instructions: 'Use it before claude/import to see what there is. `folder` must be under one of the instance\'s folders (claude/folders lists them).',
        args: ginAs(ImportablesQuery),
        returns: ginAs(ImportablesList),
        // the mcp system's instances say which MCP servers are imported already
        deps: { system: hub.fns.system_get },
        examples: [{ args: { folder: 'C:/code/shop' } }],
        effects: { mode: 'read', free: true },
        tags: ['claude', 'read'],
      }),
      import: fn({
        group: 'imports',
        description: 'Import some of Claude\'s agents, skills and MCP servers: skills become context with a /command, agents claude/agent fns, MCP servers mcp instances. An admin approves it.',
        instructions: 'Name each item as claude/importables lists it (its kind, name and folder).',
        args: ginAs(ClaudeImport),
        returns: ginAs(ImportOutcome),
        deps: { saveFn: hub.fns.fns_save, addInstance: hub.fns.add_instance },
        examples: [{ args: { items: [{ kind: 'skill', name: 'release-notes', folder: 'C:/code/shop' }, { kind: 'agent', name: 'code-reviewer' }] } }],
        // the card shows what each item is: an MCP server's command, args, folder and env names (never their values)
        approval: { preview: true, remember: false, approver: 'admins' },
        status: status('Importing from Claude…', 'Imported from Claude', 'Importing from Claude failed'),
        effects: { mode: 'write', free: true, registry: [{ thing: 'fns', action: 'create', kind: AGENT_KIND }, { thing: 'context', action: 'create' }, { thing: 'fns', action: 'create' }] },
        tags: ['claude', 'write'],
      }),
    },
  })
  .with(({ fns }) => ({
    context: {
      guide: context({
        description: 'How to hand coding work to the Claude Code sessions the harness runs, follow them and read what they did.',
        content: [
          'Claude Code is a separate coding agent. Its sessions run on a machine (an instance of the claude system, such as `main`) in folders an admin allowed; each session is a claude/Session record of its person, listed with hub/records_find.',
          '',
          'To hand over a task:',
          '1. claude/folders gives the allowed folders. The session\'s folder must be one of them or under one.',
          '2. claude/start_session with the folder and the whole task as `prompt` (Claude does not see this chat), for example {"folder":"C:/code/shop","prompt":"Fix the failing checkout test and explain the cause.","wait":false}.',
          '3. Tell the person it started and that it keeps working on its own. The tools Claude wants and the questions it asks come to the person as cards in the chat and their inbox: never answer them yourself.',
          '',
          'To follow up on a session: claude/transcript reads what a session did (page with `offset`), claude/send gives it another message (a closed session is resumed), claude/control interrupts or stops it, or changes its permission mode (a mode that lets it do more on its own asks the person first).',
        ].join('\n'),
        fns: [fns.start_session, fns.send, fns.control, fns.transcript],
        tags: ['claude'],
      }),
    },
  }));

/** The claude contract's type. */
export type ClaudeContract = typeof claude;
