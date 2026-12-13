/**
 * The authoring guide as a context graph, the way fs serves it from its `context/` folder: a shallow index
 * (`fs/authoring`), a few topic groups under it, then one item per part of the guide (and its API reference beside it).
 * Every item has a short summary, and every step down is a choice worded as a decision, so a small model walks the
 * graph a step at a time and loads only what the request needs. The hub shows each choice with its token size.
 *
 * Every item is also the answer to one question: its `question`, worded the way
 * someone writing a system would ask it, and its `when`, the situations it is for, written for a model. Searches compare
 * a request with each item's question. A `###` section of a part's prose whose heading is a question ("How do I declare
 * a store?") is written as an item of its own under the part; its words are in `QUESTION_WORDS`.
 *
 * The words live here; `context-files.ts` writes the files from them and the guide (`npm run docs:authoring`).
 */

/** The words every item carries as a question: the one question it answers, and when it is the right thing to read. */
export interface QuestionWords {
  /** One question, ending with its only `?`. */
  readonly question: string;
  /** When reading it is the right thing to do, for a model: "When …". */
  readonly when: string;
}

/** A group of parts under the index. */
export interface AuthoringGroup extends QuestionWords {
  /** Its stable key's last part (`fs/authoring.topics.<id>`). */
  readonly id: string;
  readonly title: string;
  readonly summary: string;
  /** The index's choice line for it: when to pick it. */
  readonly choice: string;
  /** Its parts, by topic id, in reading order. */
  readonly topics: readonly string[];
}

/** A piece's question and `when`, from its section names as a phrase ("fn, FnInput and 12 more") and how many there are. */
export type PieceWords = (names: string, count: number) => QuestionWords;

/** One part's words: its summary, the group's choice line for it, and its question. */
export interface PartWords extends QuestionWords {
  readonly summary: string;
  readonly choice: string;
  /**
   * The question and `when` of each piece the part is cut into when it is over the budget, from the piece's section
   * names (export names, a module, a file); a generic wording when absent.
   */
  readonly piece?: PieceWords;
}

/** The words of a question section (a `###` heading that is a question): its key under the part, summary and `when`. */
export interface QuestionSectionWords {
  /** The last part of its key (`fs/authoring.<topic>.<key>`). */
  readonly key: string;
  readonly summary: string;
  readonly when: string;
}

/** The index item's words. */
export const AUTHORING_INDEX = {
  key: 'authoring',
  title: 'Writing a harness system',
  summary: 'How to write, test and install a harness system: start at a topic group, then load only the parts the work needs.',
  question: 'How do I write, test and install a harness system?',
  when: 'When the person asks to make, change, test or install a harness system (a system adds fns, types, context and screens to the hub), or runs /new-system.',
  body: [
    'A **system** is a Node process that connects to the hub and adds fns, types, context, mentions, hooks, settings,',
    'resources and renderers. You write one with the fs fns this context brings: fn:fs/read, fn:fs/write, fn:fs/edit and',
    'fn:fs/bash. fs/write makes parent folders itself, so never `mkdir` first; in bash, paths use forward slashes.',
    '',
    'The steps, in order:',
    '',
    '1. Copy the template system into a folder of its own (`harness system new <name> --dir <parent folder>`, or copy',
    '   `systems/template` and rename `template`). Any folder works; prefer one outside the hub\'s own install or checkout,',
    '   and never write into the hub\'s folder unless the person asks. The folder depends on `@fnloom/sdk` from npm and',
    '   builds on its own: run `npm install` in it (fs/bash) before anything else.',
    '2. Write the contract in `shared/index.ts`, the implementation in `server/impl.ts` and tests beside it.',
    '3. Run its tests with fs/bash (`npm test` in the folder); fs/install_system typechecks the folder and runs them too.',
    '4. Install it with fn:fs/install_system: once an admin approves the card, it builds, checks and starts the system on',
    '   this machine and connects it to the hub. Call it again after every change.',
    '5. Installed is not live: nothing it offers can be called until an admin reviews it in the hub and presses Go live.',
    '   Tell the person so, with the review page (`/admin/systems/<name>/review`). A later change to its contract waits',
    '   for the same review; the live version keeps serving meanwhile.',
    '',
    'Pick one group below and load it with `hub/ctx_load`; each group lists its parts as choices with their sizes.',
  ].join('\n'),
} as const;

/** The groups, in the order the index offers them. */
export const AUTHORING_GROUPS: readonly AuthoringGroup[] = [
  {
    id: 'begin',
    title: 'Making a system: folder, contract, install and tests',
    summary: 'The folder and the template, the contract, packaging and installing, testing, and the usual mistakes.',
    choice: 'Pick this first when you make a new system or install, test or fix one.',
    question: 'How do I make a new harness system, from the template to installing it?',
    when: 'When starting a new system, copying the template, writing its contract, or building, testing, installing or fixing one.',
    topics: ['start', 'folder', 'contract', 'packaging', 'testing', 'mistakes'],
  },
  {
    id: 'types',
    title: 'Types and data: gin, named types and stored types',
    summary: 'How every shape is written with gin, named types with methods, and stored types whose records the hub keeps.',
    choice: 'Pick this when you write args, results, config or a named type, or the system keeps data.',
    question: 'How does a harness system describe its values and keep its data?',
    when: 'When writing the shape of args, results or config, a named type, records the hub keeps, or a store of the system\'s own.',
    topics: ['gin', 'named-types', 'data', 'store', 'query'],
  },
  {
    id: 'fns',
    title: 'Fns: declaring, running and calling them',
    summary: 'Fns, handlers and progress, session state and forms, outcomes, kinds and agents, and calling other fns.',
    choice: 'Pick this when you declare or implement a fn, a kind or an agent.',
    question: 'How do I declare, implement and call a harness system\'s fns?',
    when: 'When declaring or implementing a fn, a kind or an agent, deciding how a run ends, or calling another fn from a run.',
    topics: ['fns', 'handlers-progress', 'state-forms', 'outcomes', 'kinds-agents', 'calling'],
  },
  {
    id: 'declare',
    title: 'Other things a contract declares',
    summary: 'Settings and attachments, context and commands, hooks, mentions, actions, model providers and resources.',
    choice: 'Pick this when the system adds context, a hook, a mention, an action, a provider or resources.',
    question: 'What else can a harness system\'s contract declare besides fns and types?',
    when: 'When a system adds settings, attachments, context or commands, hooks, mentions, actions, model providers or resources.',
    topics: ['settings-attachments', 'context', 'hooks', 'mentions', 'actions', 'providers', 'resources'],
  },
  {
    id: 'server',
    title: 'The server and the hub',
    summary: 'The hub contract, serve and the implementation, the run context, config and lifecycle, runs a system starts and its notices, remote services, internals.',
    choice: 'Pick this when you write server code, call the hub, handle config and lifecycle, or run fns later and tell people how they went.',
    question: 'How does a harness system\'s server code work with the hub?',
    when: 'When writing a system\'s server code: calling hub fns, serve() and the implementation, the run context, config and lifecycle, runs it starts later, remote services.',
    topics: ['hub', 'server', 'ctx', 'lifecycle', 'events', 'owner-runs', 'remote', 'internals'],
  },
  {
    id: 'client',
    title: 'The client: renderers, views, visuals and widgets',
    summary: 'Vue renderers, inputs and resource views typed by the contract, and the visuals and widgets results draw with.',
    choice: 'Pick this when the system draws its results, inputs or resources in the app, or adds a visual.',
    question: 'How does a harness system draw its results and inputs in the app?',
    when: 'When a system needs Vue renderers, inputs, resource views or pages, or adds visuals and widgets.',
    topics: ['client', 'widgets'],
  },
  {
    id: 'examples',
    title: 'Worked examples and the core types',
    summary: 'Complete compiled example systems, and every core type the SDK refers to.',
    choice: 'Pick this to copy from a complete example, or to look up a core type.',
    question: 'Where is a complete example system to copy from, with the core types it uses?',
    when: 'When copying from a whole working system, or looking up one core type the SDK refers to by name.',
    topics: ['examples', 'core-types'],
  },
];


/** Each part's words, by topic id. */
export const PART_WORDS: Readonly<Record<string, PartWords>> = {
  start: {
    summary: 'What a system is, and the steps to write one.', choice: 'Pick this to see the whole path once, before anything else.',
    question: 'What are the steps to write a harness system?', when: 'When about to write a harness system and needing the whole path once before the details.',
  },
  folder: {
    summary: 'The system folder and every file of the template system.', choice: 'Pick this when you copy the template or wonder what a file is for.',
    question: 'What does each file of a harness system\'s folder do?', when: 'When copying the template system, or wondering what one of a system\'s files is for.',
  },
  contract: {
    summary: 'The contract in shared/index.ts: system(), with() and its sections.', choice: 'Pick this when you write or change shared/index.ts.',
    question: 'How do I write a system\'s contract in shared/index.ts?', when: 'When writing or changing a system\'s shared/index.ts: system(), with() and the sections a contract has.',
  },
  gin: {
    summary: 'Every shape is a gin type made with g; Infer gives its TypeScript type.', choice: 'Pick this when you write args, results or config with g.',
    question: 'How do I write the shape of a fn\'s args, result or config with gin?', when: 'When declaring args, results, config or fields with g, or turning a gin type into its TypeScript type.',
  },
  'named-types': {
    summary: 'Named types (type()) and the methods on them.', choice: 'Pick this when a value needs a name others can refer to, or methods.',
    question: 'How do I declare a named type with methods?', when: 'When a value of a system needs a name other systems can refer to, or methods that models can call on it.',
  },
  data: {
    summary: 'Stored types: records the hub keeps, checks, versions and searches; ctx.data to find, save and remove them.', choice: 'Pick this when the system keeps data people see, search or share: it lives in hub records, never in a file of its own.',
    question: 'How does a system keep data that people see, search and share?', when: 'When a system keeps records for people (notes, tasks, anything looked up later): stored types and ctx.data.',
  },
  store: {
    summary: 'A store of the system’s own: store() in the contract, migrations, ctx.store (Kysely plus vectors) on SQLite, the hub, Postgres or SQL Server.', choice: 'Pick this when the system keeps working tables of its own (a queue, an index, vectors it manages) that only its code reads.',
    question: 'How does a system keep working tables of its own in a store?', when: 'When a system needs a private SQL database for what only its code reads: a queue, an index, vectors it manages itself.',
  },
  query: {
    summary: 'Query sources: declaring queryable types (TypeDecl.query) and checking and running the hub data query\'s queries over them (impl.query: validate, run).', choice: 'Pick this when the system\'s data lives outside the hub (a database, a service) and people should query it as they query the hub\'s records.',
    question: 'How does a system make its own data queryable by the hub data query?', when: 'When a system declares query types for data it keeps outside the hub, and checks and runs the queries the hub writes over them (impl.query).',
  },
  widgets: {
    summary: 'Visuals in the hub registry with their shapes, and widgets: saved views of a table fn with controls, paging and row actions.', choice: 'Pick this when the system adds a visual, or works with widgets.',
    question: 'How does a system add a visual, or work with widgets?', when: 'When a system adds a visual to the hub registry, or its table fns are shown as widgets with controls, paging and row actions.',
  },
  fns: {
    summary: 'Declaring a native fn: description, instructions, args, returns, examples and every option.', choice: 'Pick this when you declare a fn.',
    question: 'How do I declare a native fn and its options?', when: 'When declaring a fn: its description, instructions, args, result, examples, effects and the other options.',
  },
  'handlers-progress': {
    summary: 'Handlers a caller supplies, and progress a fn reports.', choice: 'Pick this when a fn reports progress or calls back into its caller.',
    question: 'How does a fn report progress or call back into its caller?', when: 'When a fn reports how far it has got, or needs handlers its caller supplies.',
  },
  'state-forms': {
    summary: 'Session state, forms that ask the person, and how runs display.', choice: 'Pick this when a fn keeps session state or asks the person with a form.',
    question: 'How does a fn keep session state or ask the person with a form?', when: 'When fns share values within a chat, a fn asks the person something with a form, or a run\'s display matters.',
  },
  outcomes: {
    summary: 'How a run ends: done, invalid input, failed, paused, cancelled, and undo.', choice: 'Pick this when you decide what a fn returns on success or failure.',
    question: 'How does a fn end its run, and how is it undone?', when: 'When deciding what a fn returns on success or failure (done, invalid input, failed, paused, cancelled) and how it is undone.',
  },
  'kinds-agents': {
    summary: 'Kinds that make fns from a payload, and agents that are a prompt with tools.', choice: 'Pick this when you write a kind or an agent.',
    question: 'How do I write a kind or an agent?', when: 'When a system makes fns from a payload (a kind) or declares an agent: a prompt with the fns it may call.',
  },
  'settings-attachments': {
    summary: 'Settings people set, and attachments a run adds.', choice: 'Pick this when the system has a setting or attaches data to a run.',
    question: 'How do a system\'s settings and a run\'s attachments work?', when: 'When a system has a setting people set, or a run attaches data for renderers and later fns.',
  },
  context: {
    summary: 'Context items and /commands, static or dynamic, and the context/ folder.', choice: 'Pick this when the system offers context or a command.',
    question: 'How does a system offer context items and /commands?', when: 'When a system offers guides, references or state as context, a /command, or a context/ folder of markdown items.',
  },
  hooks: {
    summary: 'Hooks that add information to a user message.', choice: 'Pick this when the system adds to messages before the model sees them.',
    question: 'How does a hook add information to a person\'s message?', when: 'When a system adds a block to each message before the model sees it (the current state of something).',
  },
  mentions: {
    summary: '@ mentions: search, hover cards and the text the model gets.', choice: 'Pick this when people should @ mention the system\'s things.',
    question: 'How do people @ mention a system\'s things?', when: 'When people should @ mention a system\'s things in a message: the search, the hover card and the text the model gets.',
  },
  actions: {
    summary: 'Actions: stored buttons that call the system later.', choice: 'Pick this when a message offers a button that calls the system.',
    question: 'How does a message offer a button that calls the system later?', when: 'When a message or a run\'s card offers a button that calls the system when it is pressed.',
  },
  providers: {
    summary: 'Model providers a system can add to the hub.', choice: 'Pick this when the system serves a model.',
    question: 'How does a system serve a model to the hub?', when: 'When a system adds a model provider (chat, embeddings, speech) the hub can use.',
  },
  resources: {
    summary: 'Resources, embedders and sectioners a system serves.', choice: 'Pick this when the system serves files or documents as resources.',
    question: 'How does a system serve files or documents as resources?', when: 'When a system serves files or documents as resources, or adds an embedder or a sectioner.',
  },
  hub: {
    summary: 'The hub contract: the hub fns a system can call and what each does.', choice: 'Pick this when the system calls hub fns.',
    question: 'Which hub fns can a system call?', when: 'When a system\'s code or agents call hub fns (context, memory, runs, asking people, resources, configuration).',
    piece: (names) => (names.startsWith('hub/')
      ? { question: `What do the hub fns ${names} do, and what do they take?`, when: `When a system or its agents call the hub fns ${names}.` }
      : { question: `What does the hub contract declare as ${names}?`, when: `When a system uses what the hub contract declares as ${names}.` }),
  },
  server: {
    summary: 'serve() and the implementation object the contract types.', choice: 'Pick this when you write server/impl.ts or server/main.ts.',
    question: 'How do I write a system\'s server/impl.ts and server/main.ts?', when: 'When writing serve() and the implementation object the contract types.',
  },
  ctx: {
    summary: 'The run context: logging, models, files, resources, state and calls.', choice: 'Pick this when a fn needs ctx (models, files, state, the hub).',
    question: 'What can a fn do with its run context (ctx)?', when: 'When a fn needs its run context: logging, models, files, resources, state, calls, or changing a finished run\'s result.',
  },
  calling: {
    summary: 'Calling other fns from a run, with deps and handlers.', choice: 'Pick this when a fn calls another system\'s fn.',
    question: 'How does a fn call another fn from its run?', when: 'When a fn calls another system\'s fn (or a hub fn) with deps and handlers.',
  },
  lifecycle: {
    summary: 'Config, events, the lifecycle hooks and the data folders.', choice: 'Pick this when the system has config, reacts to events or keeps data.',
    question: 'How does a system handle its config, events and lifecycle?', when: 'When a system has config, reacts to hub events, starts and stops work, or keeps files in its data folders.',
  },
  events: {
    summary: 'Declaring the hub events a system emits (event(), kits, syncEvents), ctx.emit, and listening with listens and on handlers.', choice: 'Pick this when the system tells the hub what happened, or reacts to hub events.',
    question: 'How does a system emit hub events and listen to them?', when: 'When a system declares events it emits (ctx.emit), shares a kit\'s event set, or listens to hub events with on handlers.',
  },
  'owner-runs': {
    summary: 'Starting the saved fns of your kinds later as their owners (ctx.runs), notices to people, and removing a saved fn.', choice: 'Pick this when the system runs the fns of people by itself or tells them how runs went.',
    question: 'How does a system run people\'s saved fns by itself?', when: 'When a system starts the saved fns of its kinds later as their owners, tells people how runs went, or removes a saved fn.',
  },
  remote: {
    summary: 'Fleets of remote services (MCP servers, APIs): sign-in, per-instance connections and credentials.', choice: 'Pick this when each instance calls a remote service people sign in to.',
    question: 'How does a system reach a remote service people sign in to?', when: 'When each instance of a system calls a remote service (an MCP server, an API) with its own connection and credentials.',
  },
  client: {
    summary: 'Vue renderers, inputs and resource views, typed by the contract.', choice: 'Pick this when you write client/ components.',
    question: 'How do I write a system\'s Vue renderers, inputs and views?', when: 'When writing a system\'s client/ components: renderers, inputs, resource views and pages.',
  },
  packaging: {
    summary: 'system.json, building, packing and installing, from the chat with fs/install_system or the CLI.', choice: 'Pick this when you build or install a system.',
    question: 'How do I build, pack and install a system?', when: 'When writing system.json, or building, packing or installing a system from the chat or the CLI.',
  },
  testing: {
    summary: 'Testing a system against a fake hub, and the live tests.', choice: 'Pick this when you write or run the system\'s tests.',
    question: 'How do I test a system?', when: 'When writing or running a system\'s tests against a fake hub, or its live tests.',
  },
  mistakes: {
    summary: 'The mistakes the compiler refuses, each with its fix.', choice: 'Pick this when the typecheck fails and the error is unclear.',
    question: 'Which mistakes does the compiler refuse in a system, and how is each fixed?', when: 'When a system\'s typecheck fails and the error is unclear.',
  },
  examples: {
    summary: 'Complete compiled example systems to copy from.', choice: 'Pick this to copy a whole working system.',
    question: 'What does a complete working system look like?', when: 'When copying from a whole working system, file by file.',
    piece: (names) => ({ question: `What is in the worked example file ${names}?`, when: `When copying from ${names} of a working system.` }),
  },
  internals: {
    summary: 'How the runtime works inside: the link, runs and replays.', choice: 'Pick this only to debug the SDK itself.',
    question: 'How does the SDK\'s runtime work inside?', when: 'Only when debugging the SDK itself: the link, runs and replays.',
    piece: (names) => ({ question: `How do the SDK internals ${names} work?`, when: `Only when debugging the SDK itself around ${names}.` }),
  },
  'core-types': {
    summary: 'Every core type the SDK refers to, with its fields.', choice: 'Pick this to look up one core type by name.',
    question: 'What fields does a core type the SDK refers to have?', when: 'When looking up one core type the SDK refers to by name.',
    piece: (names, count) => {
      const module = /^From (.+)$/.exec(names)?.[1];
      if (module !== undefined) { return { question: `Which core types does ${module} define, with their fields?`, when: `When code uses a core type from ${module}.` }; }
      return count === 1
        ? { question: `What fields does the core type ${names} have?`, when: `When code uses the core type ${names}.` }
        : { question: `What fields do the core types ${names} have?`, when: `When code uses the core types ${names}.` };
    },
  },
};

/**
 * The question sections of the guide's prose, by their heading (the question itself, as written after `### `): the key
 * each is written under, a short summary and `when`. The generator fails on a question heading with no entry here.
 */
export const QUESTION_WORDS: Readonly<Record<string, QuestionSectionWords>> = {
  // context (the context part)
  'How do I write a context item as one question?': {
    key: 'questions',
    summary: 'Each context item answers one question: question, when, lastModified and askedBy, and splitting an item that answers several.',
    when: 'When writing or reviewing a system\'s context items, in the contract or a context/ folder: what question, when, lastModified and askedBy say, and when to split an item.',
  },
  // the run context (the ctx part)
  'How does a fn change the result of a run that already finished?': {
    key: 'update-result',
    summary: 'ctx.updateResult replaces a finished run\'s saved result, so its card and every chat show the result as it is now.',
    when: 'When a run\'s card lets a person make a choice later (pick an option, mark a step done) and the run\'s saved result must change to match.',
  },
  // the hub contract (the hub part)
  'Which hub fns work with context questions, statuses and plans?': {
    key: 'context-questions',
    summary: 'The hub fns for context statuses, Review, duplicates, metadata, and planning with hub/ctx_plan.',
    when: 'When a system or an agent works with context statuses, Review, duplicates or metadata, or plans a request with hub/ctx_plan.',
  },
  // stores (the store part)
  'When should a system keep a store instead of hub records?': {
    key: 'when-to-use',
    summary: 'A store is for working tables only the system\'s code reads; data people see, search and share stays in hub records.',
    when: 'When deciding where a system keeps what it saves: a store of its own, hub records of a stored type, or its data folder.',
  },
  'How do I declare a store in a system\'s contract?': {
    key: 'declare',
    summary: 'store({ description, vectors, engines }) in the contract\'s with().',
    when: 'When adding a store to a system\'s contract, or choosing whether it keeps vectors and which engines it may run on.',
  },
  'Where does a system\'s store live?': {
    key: 'placement',
    summary: 'The admin places it with the system, on the hub, or in Postgres or SQL Server; the code is the same everywhere.',
    when: 'When wondering where a system\'s store is kept, who chooses, or whether code must differ between placements.',
  },
  'What happens to a system\'s store when an admin moves it?': {
    key: 'moves',
    summary: 'A move holds calls, copies the store, opens it on the new side and keeps a backup; what an author must keep in the store.',
    when: 'When a system\'s store may be moved by an admin, its vectors may not fit an engine, or files kept beside the store matter.',
  },
  'How do I write a store\'s tables and migrations?': {
    key: 'migrations',
    summary: 'The tables as a TypeScript interface, forward-only migration(id, up), the t column types, checksums and snapshots.',
    when: 'When writing or changing a store\'s tables: its Db interface and migrations, column types that differ between engines, or a migration that was refused.',
  },
  'How does a migration handle what differs between engines?': {
    key: 'engines',
    summary: 'db.engine for identity columns and long indexed text; varchar keys and bigint times.',
    when: 'When a migration needs an identity column, indexed long text, or numbers Postgres reads back as text.',
  },
  'What does a system with a store need before it takes calls?': {
    key: 'serve',
    summary: 'serve({ store: { migrations } }), calls held until the store is ready, and the native packages system.json lists.',
    when: 'When wiring a store into serve(), when calls say the system is getting its storage ready, or when listing a store\'s packages in system.json.',
  },
  'How does a fn read and write its system\'s store?': {
    key: 'ctx-store',
    summary: 'ctx.store is Kysely over the tables plus vectors(name); transactions, and keeping ctx.store for the system\'s life.',
    when: 'When a fn or a timer reads or writes a system\'s store with ctx.store, or uses a transaction.',
  },
  'How does a system keep vectors in its store and find the nearest ones?': {
    key: 'vectors',
    summary: 'vectors: true, db.vectors.create in a migration, then ctx.store.vectors(name) with upsert, remove and nearest.',
    when: 'When a system keeps embeddings of its own and searches them by nearness in its store.',
  },
  'How do I type the tables of one part of a system on their own?': {
    key: 'store-tables',
    summary: 'storeTables<Tables>(ctx.store) types one part\'s tables (an index, a queue) without a cast.',
    when: 'When one module of a system (an index, a queue) owns some of the store\'s tables and wants them typed on their own.',
  },
  'How do I run a work queue in a system\'s store?': {
    key: 'work',
    summary: 'storeWorkBackend(ctx.store) with workMigrations: @ayepi/work\'s queue, store and pubsub over the store.',
    when: 'When a system runs background work, timers or retries with @ayepi/work and keeps its queue in its own store.',
  },
};
