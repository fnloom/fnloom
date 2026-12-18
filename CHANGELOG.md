# Changelog

Every package (`fnloom`, `@fnloom/core`, `@fnloom/sdk`, `@fnloom/hub`, `@fnloom/web`) is released together with the
same version.

## Unreleased

- A system with a store that runs from a folder with no `node_modules` above it (Google Drive, Dropbox, Gmail and Outlook mail from an Enterprise package) starts again: before it starts, the hub links its own better-sqlite3 and sqlite-vec (built for the Node that runs the system) into `<store-drivers>/sqlite`, and the SDK loads SQLite's drivers from the hub's drivers folder when the system has none, as it does Postgres' and SQL Server's.
- PowerPoint decks follow the schema strictly (no content types for missing slide masters, no stray third axis id on 2D charts), and their theme colours are the deck's.
- **Decks get their own look**: artifacts/deck_style takes eight themes (light, dark, classic, midnight, paper, bold,
  ocean, forest) and, over a theme, an `accent`, `background` (a colour or `gradient:#a,#b`), `text` colour, `font` and
  `headingFont` (sans, serif, mono, rounded, condensed) and `scale`; the check warns when text or the accent reads
  under 3:1 on the background. Lora, Nunito and Barlow Condensed (OFL, about 730 KB) are bundled for them beside Inter.
  The new artifacts/deck_brand puts a footer, slide numbers and a logo on every slide (or all but title slides): real
  slide masters in PowerPoint. A slide can have its own background (colour, gradient or picture, with `dim`), text
  colour and alignment (comments, or the new args of deck_replace_slide and deck_insert_slide). Slides read Marp-style
  picture placement (`![bg](…)`, `![bg right:40%](…)`, contain/cover, `![w:400](…)`, `![fit](…)`), callouts
  (`> [!note]`, tip, important, warning, caution), filled panels (`<!-- box: accent -->` … `<!-- /box -->`) and table
  looks (`<!-- table: striped -->`, minimal, grid, accent-header), and five more layouts: three-column, comparison,
  big-number, agenda and title-image. All of it draws in the PDF and PNG slides, PowerPoint, the HTML file (its fonts
  embedded) and the app's slide view. A chart over a sheet range exports to PowerPoint as an editable chart in the
  look the app draws it in (`charts: "picture"` on artifacts/export keeps pictures; waterfalls, paretos and bars with a
  line stay pictures). `npm run preview:shots -w @fnloom/system-artifacts` shoots the slide view.

- **Sheets look finished, in the app, their pictures and their Excel files**: `artifacts/sheet_format` takes number
  presets (currency, percent, date, thousands, accounting), strikethrough, font size and font, up-down alignment,
  indents, borders (all, outer, inner, one side, or none; thin to thick, double, dotted, dashed) and row heights.
  `artifacts/sheet_layout` merges cells, hides rows and columns, turns gridlines off, colours a tab, freezes panes and
  protects a sheet in the XLSX with chosen ranges left editable. `artifacts/sheet_rule` adds conditional formatting:
  colour scales, data bars, icon sets, and colours for cells that compare to a value, contain text, are top or bottom,
  duplicates, blanks, errors, above or below average, or match a formula. `artifacts/sheet_table_style` gives a range
  a table look in one call (plain, banded, header, ledger, accent; a colour, a totals row, filter buttons), kept once
  and laid out again as rows are added. `artifacts/sheet_validate` gives a range a dropdown list (its items or a range
  holding them), number limits or date limits; the grid offers the choices and refuses other input, and the check
  lists cells that break it. `artifacts/sheet_annotate` puts a note or a link on a cell.
  Everything goes into the XLSX (comments, hyperlinks, merges, rules, validation, filters and protection) and comes back
  on import, which now also keeps borders, fonts, indents, row heights, hidden rows and columns, gridlines and the tab
  colour. Inserting, deleting and sorting move all of it; a value written inside a merged range is a check error.
  The grid asks the hub for each cell's look under the rules (`artifacts/sheet_looks`); the picture of a range draws
  the same looks. Dropdowns and protection have no look in a picture; star icons are Excel's three symbols in the file.
- **Sheet charts in more types, and charts in their own colours**: artifacts/sheet_chart draws 100% stacked
  (`percent`), stacked sideways, bars with their values (`labels`), smooth lines, waterfalls, paretos, bars with a line
  (`mixed`) and radars as well as bars, lines, areas, pies and doughnuts, and takes a look: `colors` (the series'
  colours in order), `legend` (top, bottom, right or none), `axis` (the value axis's title, number format such as
  `$#,##0` or `0.0%`, min and max) and `labels` (values written on the bars, points or slices). A mixed chart over one
  number column, a radar with too few or many categories, or an axis whose min isn't below its max is refused with why.
  A ```widget fence with "sheet" takes the same look, and the chart draws with it under the sheet, in the sheet's
  picture and in documents and decks. The look is the widgets system's: a widget visual's `options` (`ChartOptions`)
  apply to every chart family (colours and legend everywhere, the axis on charts with a value axis, labels on bars,
  lines, areas, pies and radars), in the app and in pictures drawn on the server, and widgets/make_widget sets them
  when the person asks ("in our brand colours, legend on top, in dollars"). Widgets saved before draw as they did.
  `chartLook(visual)` (`@fnloom/system-widgets`) says what a chart resolves to (its mark, direction, grouping, colours,
  legend, axis and labels) for code that draws the same chart elsewhere. Core's `OfferedVisual` carries `options` and
  the SDK's `VisualView` hands them to a visual. `charts:shots` shoots charts drawn with a look with
  `FNLOOM_SHOTS_LOOKS=true`.

- **Fixed: "Systems changed" under a message with nothing in it**: when the hub restarted, an fs instance reconnecting
  was asked for its folders before it had started on its config, answered none, and that was kept on its row; the
  answer with its folders that came a moment later could even be dropped (both were compared before either was
  written), so the row kept no folders for that moment, or until the next restart. A message then told the model
  the instance's folders changed, and again when they came back, each time with the whole instance list, which the chat
  drew as an empty "Systems changed".
  Now an empty answer asked as an instance connects (or comes up) is not kept (it says its folders changed once it has
  started, and that answer is), and roots answers are compared and written in order. The hub compares instance lists by
  what the model reads of them (names, descriptions, folders, on or off here), whatever their order, and keeps the
  snapshot of what the model was told in the same write as the message that tells it. `<systems_changed>` now says only
  what changed (`<instances_changed>`: an instance added with its folders, gone, turned on or off in the chat,
  described anew, its folders now), with what to do when the chat's choice of instances changed; a system that just
  became a fleet is told its whole list, and a fleet shrinking to one instance says which went. The chat shows each
  change in plain words ("fs: github turned off in this chat", "fs: new instance laptop (E:/projects)"), lists the
  instances of parts kept before this, and never shows an empty "Systems changed".

- **Fixed: "Can't reach the hub" on opening the app, until Retry**: when the app was closed past its access token's
  end, it opened its socket with the expired token; the hub refused it, and the first page's calls failed as if the hub
  were down, until the token was refreshed a moment later. The web app now refreshes a token that has expired, or
  expires within the minute, before the socket connects (the first time, and on every reconnect, such as after the tab
  slept), sharing one refresh with the refresh timer and a refused call's; a fresh token connects at once with no extra
  call. As a backstop while the app starts, a call the socket never carried is tried once more after a refresh attempt
  and the socket opening; a hub that is really out of reach still says so after that one try. The mock hub refuses a
  socket opened with a token it no longer takes, as the hub does, and the new UI feature `fresh-token` opens the app
  with an expired token.

- **A chat calls a fn by its name without loading it first** (dynamic tool calling, aeye 0.18.0): when the chat model
  calls a fn it read about in a search result, a card or a guide that isn't in its tools yet, the hub checks it exactly
  as `hub/fns_load` would (visibility to models, the systems the chat uses, the chat's fn mode, a subagent's or plan's
  scope, the person's access and the fn's availability), adds it to the chat's tools within the agent's `maxTools`
  (or, with no room, runs it this step only) and runs the call like any other: policies, approvals and its card are the
  same. A fn the model may not have still reads as not found; one that is blocked now (offline, another system, the
  chat's fn mode, an agent the hub runs itself) is answered with what blocks it, and runs nothing. A bad call of a fn
  the model never saw shows it the fn's arguments. The chat's guidance says so: `hub/fns_load` stays for browsing.
  Every `@aeye/*` dependency is now `^0.18.0`.

- **Fixed: a chat that stopped after loading fns it could then never call**: an agent shows its model at most its
  `maxTools` fns (64 for the chat agent), and a chat's loaded fns were cut past that silently, newest first, so a fn
  `hub/fns_load` had just said was loaded never reached the model and every call to it came back "Tool not found"
  until the model gave up. Loads (`hub/fns_load`, `hub/ctx_load`, `hub/ctx_crawl`, a search's load decision) now keep
  the chat's loaded fns within the room the agent leaves: the fns loaded longest ago are taken out to make room, and the
  model is told which (`<dropped_fns>`, `LoadFnsResult.dropped`); what still doesn't fit is refused with the new code
  `tools-full`, telling the model to drop fns first. The prompt keeps the latest loaded fns when it must cut, and
  reports each one it leaves out in the call's selection. A call to a fn the step didn't offer now reads plainly on its
  card ("Not available now: … wasn't in the model's tools this step, so it didn't run") instead of "Thinking harder ·
  no bearing on the result".

- **Fixed: a chat stuck on "Working…" while the model sent nothing**: a chat model call whose stream sends nothing at
  all (no word, no reasoning) for the first-answer wait, or nothing more for the gap once it started, is now stopped
  as timed out (its record says so) and the step tried again once, the chat saying "The model didn't answer in 2 min:
  trying again in 2s"; a second quiet try ends the answer saying the model didn't answer and to try again or pick
  another model. While a call waits, the line under the answer and the Dense line say what on ("Waiting for the model
  to answer (30 s)", "The model has gone quiet (40 s)", "Waiting for a free model slot (4 of 4 in use, 20 s)") instead
  of only "Working…". Admins set it in **Settings › Hub › Waiting on models** (the hub option `modelWait`, new
  `modelWait` and `setModelWait` endpoints); the defaults are the new `FNLOOM_MODEL_FIRST_TOKEN_WAIT` (2 min),
  `FNLOOM_MODEL_STREAM_GAP` (2 min), `FNLOOM_MODEL_STALL_RETRIES` (1) and `FNLOOM_MODEL_WAIT_NOTE` (15 s). A call
  waiting for a GPU worker to start is not timed meanwhile ([Chat](docs/using.md#chat)).
- **Wait for these**: the chat's **Background** strip has a switch that makes your next message wait for the calls
  running in the background. The hub holds the message (no model is called; it survives closing the tab) until they
  have all ended, failed ones too, then the assistant reads how each ended and your message. A bar above the message
  box says what it waits for, with **Send now** and **Cancel**; a message sent without the switch sends it at once.
  The `send` endpoint takes `waitFor`, a new `hold` endpoint sends a held message now or calls it off, and messages
  carry `hold` ([How the chat looks](docs/using.md#how-the-chat-looks)).
- **Fixed: a chat looping on a background run**: `hub/run_wait` answered at once for a run that had gone to the
  background, so an assistant waiting on one called it (and `hub/run_status`) over and over until its step limit. It
  now waits until the run ends or its timeout passes (progress and the run's result changing don't end it) and comes
  back with the run's progress and a note to tell you and end the answer; one answer may check one running run three
  times, then the hub refuses. The run fns' instructions, the chat's guidance and the background reply say a
  background call reports back by itself.
- **Watch a plan and its agent live**: a plan being written says **Watch the plan** on its card, in its details and in
  its background chip's menu; it opens the plan viewer on the plan so far (`hub/plan_get` gives it with `live: true`
  while the run goes on), read again as questions are written, with nothing to answer until it is done. A plan's
  research, and any subagent, says **Watch the agent**: it opens the agent's own chat live (the plan agent's chat is
  now found from its `hub/plan_research` run, for its person or an admin), and a plan's details name its research run
  and its agent's chat. An llm fn run's **Watch the agent** opens its Transcript tab. The plan, plan-deeper and research
  cards always show on their own, never folded into a group or the Dense line
  ([Plan before you build](docs/using.md#plan-before-you-build)).
- **The chat hands a plan over instead of waiting on it**: once a plan (or planning deeper, or a plan's research) goes
  to the background, the chat model is told it fills in live on its card and to tell you so and end its turn, never
  checking on it again and again; a finished plan's result says the same. The Planning item and `hub/plan`'s guide say so.
- **Run details read better on a phone**: Asked and Returned each sit above their value, full width, and the data viewer
  wraps a value under its key in a narrow place instead of one word a line.
- **Plan and research in one go**: `hub/plan` takes an optional `research` (the options `hub/plan_research` takes,
  without the plan: what it reads with and searches, where it stages, its model and limits), checked before planning.
  The plan comes back at once and its research starts under it, waiting on its approval card as usual (change what it
  reads before you approve); the plan's card says when research waits for you, runs, and how it went. `research.model`
  is the plan agent's, `model` still the planner's. **Renamed:** the plan fns dropped `ctx_`: `hub/ctx_plan` is now
  `hub/plan`, and `hub/ctx_plan_get`, `_expand`, `_research`, `_approve` and `_knob` are `hub/plan_get`,
  `hub/plan_expand`, `hub/plan_research`, `hub/plan_approve` and `hub/plan_knob`. No aliases: the store migration
  renames the old names in stored runs (plans), chat messages, sessions, policies, approvals and item switches on the
  first start ([Plan before you build](docs/using.md#plan-before-you-build)).
- **Planning is first class in a chat**: ask the assistant to plan, think through or design something and it makes a
  plan right away (`hub/plan` is in every chat's tools, and a new hub item, **Planning**, tells the chat when to
  plan, how you answer it, how research and approving work). It tells you to press **Open** on the plan's card, and the
  card now has **Research** too. The plan agent and the chat agents are never offered to a model to call any more (no
  search, API listing or load finds them; naming one says what to call instead), and the plan agent is no longer
  offered as a chat's agent ([Plan before you build](docs/using.md#plan-before-you-build)).
- **Stop a call where it shows**: a call that is going has its own **Stop** (and **Pause** / **Resume** when its fn can
  pause) in its details, an opened card, a phone's Dense sheet, a background chip's menu, its run page and the runs
  browser (a row's stop button too). Stop says first what it also stops (calls still going under it, subagents among
  them), stops all of it, reads **Stopping…** until it has, then **Stopped by you**; the run keeps who stopped or paused
  it (`Run.stopped`, also set by the composer's Stop). Only the run's person or an admin may (the hub refuses anyone
  else, 403). New web endpoints `runControls` and `controlRun`
  ([How the chat looks](docs/using.md#how-the-chat-looks)).
- **Change a plan's questions in place**: each open question of a plan has a **Change** menu: more options, condense,
  break it up, simpler words, research just this question, not now / I don't know yet (parked: open, but out of the
  decisions to make now), and a recommendation with reasons (it never picks). A spinner shows while it works, and
  **Undo** puts the question back as it was (`hub/plan_knob`, people only). Under each question: why it matters,
  what follows, each option's pros and cons, pictures, files (opened on the Files page at their lines), links and a
  before/after slider (drag it or use the arrow keys), from notes chats and search never read
  ([Plan before you build](docs/using.md#plan-before-you-build)).
- **Staged context, side by side**: an update or a conflict shows the item it matched beside it, what context says now
  against what was found, with quotes from its sources; a re-check's diff stays after a reload; approving offers
  **Undo**.
- **Pick the plan model**: New plan and Plan deeper take a model of your own (`model` on `hub/plan` and
  `hub/plan_expand`; a model you may use or a category, checked before the run starts), else the Plan role's.
- **Research a plan**: **Research** in a plan runs the plan agent, which reads with the systems you choose (the web, one
  machine's files, any system's read fns), searches the context you choose, and stages what the plan needs and your
  context lacks, each piece citing its source, into a group you pick, on the model you pick (else its own). Its card
  asks first and lets you change what it reads, where it stages, the model and its limits; it only reads, keeps to the instances and per-source caps you set, and what
  it found waits in the plan's Staged context tab (with its research runs) until you approve it. Admins set the
  plan agent's instructions, model, steps, limits and ceilings on its page (**Plan agent settings**, each change a
  new version), and Models has a **Plan agent** role (Chat's model until set). Web text it stages is fenced as
  untrusted wherever a model reads it ([Plan before you build](docs/using.md#plan-before-you-build)).
- **The same approval card everywhere**: a call waiting for you shows its system's own approval card (or the standard
  card with **Edit**) wherever it shows: the chat's tray, a phone's Dense sheet (which used to hide the tray), a run's
  details, the inbox, the run's page, the runs browser, an A/B compare column and a system page. Outside a chat the
  systems' cards load on their own.
- **Every way to see a call**: a run's details offer each view that applies to its args and result: **Card** (its
  system's own card, a result card, rows with their visuals, or a read file as code), **Form** (the args by their type,
  with systems' own inputs), **Viewer** and **Source**. An approval card's args switch between Fields, Form, Viewer and
  Source. Your last choice is remembered for each place.
- **Data you can read**: JSON anywhere in the app (a run, a model call and its tool args, a transcript, an
  attachment, a cited value, an event's nested fields, a declaration, a type's definition, a hook's test args, a
  schedule's args, JSON resources) shows in one data viewer: a tree that opens and closes, long text folded, links,
  dates and ids that read as such, arrays of like objects as a small table, a search that narrows to its matches,
  copying a value or its path, big data a page at a time, and the JSON itself under **Source**. With a known type, its
  fields read by their labels and docs. Pages get it as `components.DataView` (`DataViewProps`).

- **Approve what a plan found**: a plan's new **Staged context** tab lists the context its research staged (new,
  updates, conflicts, duplicates), each with its sources and the item it matched; keep the old item, use the new one or
  keep both, then approve the ones you ticked, every new one, or all. Items staged over a week ago are checked again
  first and wait for you when their source changed. Approving answers the questions the new context answers and writes
  the plan's summary item linked to all of it; the **Context** tab searches within the plan, and agents can too
  (`hub/plan_approve`, `hub/ctx_search { plan }`). Undoing the approval's turn puts everything back.
- **A run you start in a chat waits for you**: a plan from the Context page, Plan deeper, Run again, a widget or page
  opened in a chat, or a `!` run no longer leaves the chat stuck "waiting for" its agent, and never calls the agent on its
  own (no cost). The chat rests with the run's card until you say something; the agent then reads the run as usual.
- **Change a call before you approve it**: an approval card has **Edit**, which opens the call's args in a form; your
  changed call is checked again as a new one (its args, the sensitive files it touches, the rules, what it would do)
  before it runs, and comes back as a fresh card when it needs another look. The chat, the run's page and the agent all
  see what you changed. A system can draw its own approval card (`client({ approvals })`) that lets you change the call
  its way: fs shows a file edit or write as a diff whose new text you can change before approving. A fn opts out with
  `editable: false` (an install never changes on its card), or locks some args with `editable: { lock }`.
- **Files page**: browse the files on your machines from Files in the main menu (the fs system), and open one to read
  it. In a chat, a file an agent edited, wrote or read has **Open in files**, which opens it there with the changed lines
  marked; an edit's card names its file once, with its added and removed lines.
- **Use your ChatGPT plan**: sign in with ChatGPT in Settings › Account, and your chats, scheduled runs and background
  work can use OpenAI's models on your own Plus or Pro plan. Only you see its models, and only a model you picked uses it
  ([First steps › Connect a model](docs/using.md#connect-a-model)).
- aeye 0.17: recordings in chats go to a model in their real audio format, and Amazon Bedrock transcribes
  recordings (Voxtral) and live speech (Nova Sonic).
- The marketplace (Install a system, and Browse systems) lists the systems you don't have yet; **Updates** shows the
  ones with a newer version, with how many on its corner, beside **Installed** and **All**. An installed system's
  newer version says **Update (vX → vY)**.
- Adding a source: the instances and folders to choose from are cards with a radio button (or a checkbox, where you
  can choose several), the name on one line and what it is below; the instance list opens by itself.
- A system whose new contract adds the events grant no longer has each emit refused while the change waits for review:
  the hub says none of its events are on until it is approved, and the SDK stops sending emits a hub refuses for that
  reason (logged once).
- Groundwork for plan research: context can now be **staged by a plan** (a new status, `staged`, with a `plan` origin
  that cites its sources). Staged context is kept out of every search, chat and Review until the plan is approved; the
  Context list's status filter can show it. `hub/ctx_search` takes `plan` (one plan's context) and `groups` (some
  context groups and those under them). The hub checks staged context against what context already holds itself
  (new, updates, conflicts or already known), by the decision model or an LLM.

## 0.13.1 (2026-12-13)

- The macOS app (Apple silicon and Intel) and the Linux app build again; 0.13.0 shipped without them.

## 0.13.0 (2026-12-13)

Tasks for people and agents, events and hooks that react to them, references between records, one data query over
every source, and page runs that make no chats.

### Tasks

- **The tasks system** (`fnloom system install tasks`, optional): boards; tasks with a state, sub-status, priority,
  due date, estimates and actuals and one assignee (a person, an agent, a chat, a Claude Code session or someone
  outside the hub); parents and children, blocks, related, duplicate, repeat and "found while doing" links, with loops
  refused. It works out what is blocked and ready, levels that can run at once, the critical path and slack. Agents
  claim, renew and complete tasks; a task type can require done checks and review. Estimates learn from finished
  tasks. Executors run tasks, and `run_level` works a plan level by level; repeats; calendar dates on the Schedule
  calendar.
- **Its pages**: home, list, tree, board (columns and lanes by any field; a drop sets it), graph, gantt, a task's page
  with every field changed in place, its runs, and setup. A config page for states, sub-statuses, priorities, markers,
  link colours and the agents' limits. Every page fits a phone.
- Widgets: the gantt draws dependencies and the critical path; the network colours, sizes and rings its nodes.

### Records and data

- **References between records**: a stored type declares refs and indexes (`@fnloom/sdk`); the hub enforces them,
  applies the removal rules, indexes them and audits changes (`record.refs`). The Data page links ref cells to the
  record they name and edits them with a picker; forms and config pages pick records of a type.
- **The hub data query**: the hub writes every query, over its own records and every source a system declares (query
  sources, `@fnloom/sdk/query`), as `hub/records_*` fns in the Data group; filters and ref joins read the record
  indexes; Admin › Limits › Data query. Ask the Data page in words and save the answer as a widget. The database
  system's saved queries get hub copies (data step `data.database-queries-to-hub`), and its generated fns moved to
  the hub; the old fns still run.
- **Save as widget**: any fn's table result saves as a widget from its 3-dot menu.
- Lists and records sort text without regard to case (`StoreSql.caseless`; SQLite `collate nocase`). List-of-text
  fields filter by their values. A find's total is counted with a cap. A stored type's own system is told of record
  changes made outside it.

### Events and hooks

- **Events**: systems declare events in their contract and emit them (`ctx.emit`, typed `ctx.events.on` and `on`
  handlers, a test kit, the sync engine's events); every first-party system emits its own, and the hub its record and
  native events. Admin › Events: the catalog by system, a live log with cause chains, listeners and settings; an
  event's own page; personal events withheld until opened; "Events about this" on a record. Events are searchable and
  rank in their own text index; agent fns, an MCP preset and a context item.
- **The hooks system** (`fnloom system install hooks`, optional; built as "triggers"): run a fn of yours, as you,
  whenever an event you pick happens, with its args worked out from the event. A step-by-step builder (when, only if,
  do, limits) with dry runs, presets, My events, and each hook's firing timeline. The admin's rules and limits are
  checked when a hook is saved; a hook never reacts to its own runs, chains stop a few deep, and one that fails five
  times in a row pauses.
- Systems notify people they name (`ctx.notifyPeople`), read hub capabilities (`ctx.hubCapabilities`) and write audit
  entries (`ctx.audit`). Systems hear their events from every hub on the same data, each once.

### Runs and pages

- **Page runs make no chats**: a system page's run is a person's own run outside any chat (`startRun`), and a run
  that failed because its system wasn't connected offers Try again.
- MCP presets: systems offer ready-made hub MCP tool selections.

### Artifacts

- Artifacts render in a worker thread, so the system's link keeps answering while a document builds. The library's
  rows stack, a document has View and Source tabs and its page's own title, and artifact cards and made pictures are
  never grouped.

### Marketplace

- A system lists up to ten screenshots (was six); the details page shows them in a strip that scrolls sideways.
  Tasks and hooks list their pages.

### Speed and fixes

- Built on `@ayepi` 0.10.3: the hub's socket heartbeats (browser, system link and remote workers) and a system's link
  to its hub wait a grace before dropping a socket whose check ran late, so a hub or system whose event loop was held
  no longer drops connections whose pong was only waiting to be read. The link protocol is unchanged.
- A held hub loop no longer drops every system's link; the machine name is cached and loop profiles chain deeper.
- `rows()` sizes its pages by time, not count, and stops shrinking them when smaller pages don't read faster.
  Re-indexing goes by hashes alone, with narrower catalog changes and bounded removals.
- The sidebar's pages scroll when they don't fit, with the person's footer kept at the bottom. The composer's fn mode
  button always says the current mode; an empty results cell shows a dash.
- The hub MCP secrets once pasted into the Claude system's settings are removed from the hub's secrets
  (`link.claude-hub-mcp-secrets`), now that 0.12.0 moved those settings to a picked hub MCP. Not destructive.
- Older hubs: a hub without the refs feature isn't sent refs, indexes or queries.
- Coverage floors are back where they were before 0.12.0, with about 930 new tests.

## 0.12.0 (2026-12-12)

A setup guide for new hubs, a config page for every system, calendar and mail fns, chats that can notify you, a faster
chat, and a hub that works well on a phone.

### Setup guide

- **A brand-new hub opens the Setup guide**: models, search and systems step by step, with fnloom's own systems going
  live from its steps. Guides and topic tours live in the person's menu. Admin › Models › Roles says what each role
  unlocks; long model lists filter and page.

### Chat

- The chat's model is named in the status bar, on each answer and in run details (admins can hide model names).
- **Detail levels** (Dense among them), reasoning controls, chat instructions on the user message, and a chat-settings
  policy for admins: a default, a lock, or hidden.
- Chat list folders and search, folded fn groups, pictures on their own row, and a warning before a costly request
  (admin threshold, cache-aware estimate).
- **Chats talk to chats**: a chat lists the person's other chats and sends them messages, with a card to tick which.
- **Subagents**: limits that say which was hit and can be changed, reports back to the chat that started them, and a
  stopped subagent carries on when written to. No built-in ceilings: every limit in force says where it comes from.
- **Approvals**: approval cards, a Full access mode, Run again, and standing rules a person sets that let a fn skip
  its card. A run's time limit pauses while it waits for a person. Bash timeouts fit the turn and say what stopped it.
- Model-call failures say why; passing ones are tried again as the same step.

### Systems and config pages

- **Every first-party system has a config page** on the config kit, checked as you fill it in, with its screenshot and
  README on the marketplace.
- The install dialog offers the Marketplace first; listings show what is installed (Install upgrade over the installed
  instance; downgrades refused). `runsOn` keeps machine systems off server hubs (`FNLOOM_RUNS_ON=server`).
- `fnloom system run <name|folder|zip> --hub <url>` runs a system on this machine, connected to a hub elsewhere.
- Chats use the instances they chose (the agent asks otherwise), with per-instance switches in the chat.
- The Claude system picks a hub MCP (Admin › Hub MCP); the hub supplies the address and a token per session.
- Ollama: **Get a model** from a curated catalog, one tap pulls it.

### Mail, calendars and files

- Google and Outlook calendar fns: recurring events, RSVP, guests, cancel, free time and free/busy; calendar sync with
  a per-person size limit.
- Several accounts per person per provider, one sign-in shared by every source, and a warning before disconnecting an
  account a source uses.
- **Pro:** Gmail and Outlook mail, and Google Drive and Dropbox records, need fnloom Pro.
- The person's time zone and formats travel with them: chats, background work, schedules, widgets, calendars and
  Postgres dates.

### Speed

- A chat message's query embedding goes ahead of all other embedding work, and search waits at most 1.5 s for it.
- Chat turn preparation runs what doesn't wait on each other at once; queued work wakes workers at once.
- Index writes are paced in short batches; a `hub.loop.held` stall says what was running (`FNLOOM_LOOP_PROFILE=on`).

### Phone

- One-tap phone sign-in from the desktop's QR code, phone links on the hub's public port, fnloom.com sign-in from a
  phone on plain http, and a Windows installer option to let phones through the firewall.
- Every page checked at phone width and fixed; tab strips scroll with arrows.
- `fs/send_file` sends a file to the person without the model reading it; Save to files on chat attachments.
- A refresh lost while the phone slept no longer leaves the session stuck on Working.

### Security and compatibility

- Record fields a system marks untrusted (`records.untrusted`) are fenced when a model reads them, as mail text is.
- Systems built with an older SDK keep working: link protocol 2, and protocol-1 systems get only the keys they know.
- MCP secrets are kept per session for hub MCPs; approving a review never switches parts off.

### Updates

- **0.12.0 changes your data**: a hub MCP pasted into the Claude system's settings becomes one picked in Admin › Hub
  MCP, which 0.11.0 can't read. Automatic updates wait for an admin (unless Updates that change data is on), and going
  back to 0.11.0 means Restore backup. The pasted secret is kept in the hub's secrets for now.
- A release the update feed can't serve whole is skipped and named, not a failed check.

### Search by meaning

- **The embedder system is gone.** It only wrapped an EmbeddingGemma service fnloom never shipped. Local search is
  the ollama system's EmbeddingGemma, which Admin › Models › Roles › Search meaning › *Set up local search* installs
  step by step; `ollama/embeddinggemma:latest` is now the default embedder (`FNLOOM_EMBEDDER_DOCUMENT`,
  `FNLOOM_EMBEDDER_QUERY`). `FNLOOM_EMBEDDER_URL` and `FNLOOM_DEV_EMBEDDER_START` are gone.
- A hub whose search still names an `embedder/…` model searches by words alone and tells its admins, with a link to
  Search meaning: pick Ollama's embeddinggemma or a provider's embedding model there.
- `npm run dev` with `FNLOOM_DEV_OLLAMA` offers embeddinggemma on that Ollama, so search works by meaning once the
  model is pulled, and logs `dev.search.ready` (or `dev.search.words` with the one step to take).
- **A chat message's lookup waits behind little indexing**, on Ollama and cloud providers too: background embedding
  goes in chunks of at most 8 texts, one at a time per embedder instance (`FNLOOM_EMBED_BACKGROUND_CHUNK`,
  `FNLOOM_EMBED_BACKGROUND_IN_FLIGHT`).

### Chat notifications

- **A chat can notify you** (`hub/notify_me`): when you ask ("tell me when the export is done") or something needs
  you, its agent puts an item in your Inbox, a notification on your devices, or both, as urgent or low, with up to two
  buttons or a reply. Your press or reply goes back into the chat as your message, marked "via notification". It
  reaches only the chat's own people, needs no card in any mode except Read only (where it is off), and your own
  "always ask" rule still asks.
- A reply page (`/reply?n=…`) answers a notification in the app; on an iPhone, which shows no buttons, tapping one
  opens it. A button press from the notification carries a one-time code made for that notification and person, kept
  hashed on the hub, good once and for 24 hours.
- Settings › Notifications › Chats: let chats notify you, in the Inbox only, or not at all, and quiet hours. Settings ›
  Hub › Chat notifications (admins): on or off and for which groups, how many per chat an hour and per person a day,
  devices, answers and for how long, and the longest text.

### Sign-ins

- **No restricted Google scopes through fnloom.com.** fnloom.com's Google app never asks for Gmail or full Drive
  (`drive`, `drive.readonly`): those need a paid yearly security assessment. A system that needs one is offered only
  the hub's own Google app, and Settings › Sign-in apps says why. New guide: docs/connect.md, "Use your own Google
  app", with what each Google system does either way.
- **Fewer scopes through fnloom.com.** A sign-in may ask for other scopes through fnloom.com (`fnloomScopes` on a
  system's `connect`): Google Drive asks for `drive.file` there (the files a person picks) and `drive.readonly`
  through the hub's own app.
- A Google sign-in made through fnloom.com that still holds full Drive keeps working, and its account line says so
  until it is made again.
- A source's choices can include a page to open (`SourceChoice.link`), such as fnloom.com's Drive picker; the wizard
  shows it as a link and lists the choices again when the person comes back.

## 0.11.0 (2026-12-06)

Suggested replies in the chat, clearer status messages for MCP actions, and a model list that updates every day.

### Chat

- **Suggested replies.** With chat suggestions on, each time the agent finishes an answer a model offers a few short
  messages you might send next, in your own words and language. One shows as the message box's placeholder: Enter on
  the empty box sends it, Tab puts it in the box to change first (Send on a phone). Several show as buttons under the
  answer that send with a tap. They go away once you send anything and come back after a reload. None are offered
  after an answer that failed or was stopped, or in a chat shared with other people.
- **Settings › Hub › Chat suggestions** (admins, off by default) turns them on and sets at most how many per answer
  (0 offers none) and how many characters of the end of the conversation the model reads (4096). The model reads only
  the words of the messages and answers, never fn calls. A new model role, **Chat suggestions**, picks the model; until
  it is set it uses the Chat model. The call runs after the answer is done and counts toward the person's spend and
  budgets (purpose `chat_suggest`, its own line under Hub work).

### MCP actions

- **Action messages.** MCP actions no longer have to say only "Calling linear create issue…". Under the list of MCP
  servers, an admin can have a model write clearer status messages, with a new model role to pick it (Action
  messages; without one it uses the Context metadata model):
  - **Written once per action:** on an action's first call the model writes its messages for every state (running,
    trying again, done, failed; one call and several) from the action's name, description, input schema and server.
    They use the placeholders fns' status messages use, and each is checked: one naming a field the action does not
    have, or that does not parse, is dropped and the generic words stay. They are kept per action and version, so they
    are written again only when the action changes. Each server's new **Messages** tab shows them, with what was
    dropped and why, and lets an admin edit them, reset them to the model's, or have them written again.
  - **Written live for each call:** a short running message from the call's own input, then a short result message
    from its result (plain text keeps its last 1,500 characters by default; JSON is shortened). The call never waits:
    the usual message shows first and the live one replaces it when it comes, within a timeout (10 seconds by default).
    Each call's cost goes to the person who made it.
  - Fields whose names look secret (token, password, key, secret, authorization) and values that look like secrets
    (bearer tokens, API keys, private keys) are taken out of what the model reads.
  - Once a call is done, its card shows these done words on its line ("Filed “Login fails on Safari” as WEB-142"),
    and what it was called with moves to the line's tooltip (shown on keyboard focus too, and in the card's details
    on a phone). Other fns' cards keep what they were called with on the line.
- A system's fn kind can say its fns mirror outside actions (`kind({ outside: true })`), so the hub offers them action
  messages too; the mcp system's tools do, and their payload now names the server they come from.

### Models

- **The model list updates every day.** Each running hub fetches the newest model list from fnloom.com once a day, at
  a time between 4 and 7am Eastern picked for that hub. It also fetches when it starts, if the last update was over a
  day ago. The list brings new models, prices, context sizes and limits, read from the providers every night. The
  hub checks its signature and merges it over the list fnloom came with, and the newer of the two wins. Your model
  limits, roles and categories stay as you set them. **Admin › Models › Models** shows when the list was last updated
  and warns when fnloom.com couldn't be reached. **Sync now** fetches the list straight away, and a switch turns the
  daily update off (`FNLOOM_MODELS_SYNC=off` turns it off for good; `FNLOOM_MODELS_URL` says where the list comes
  from).
- **Deprecated models.** A model its provider no longer lists stays usable, with a **Deprecated** chip in the model
  pickers, Admin › Models and the role settings. A role that uses one says so, and so does a chat's model chip.

## 0.10.1 (2026-12-05)

Sources and sign-ins through fnloom Connect, updates with no downtime and automatic installs, workers, the marketplace,
and row-level security for fnloom Enterprise.

0.10.0 was tagged but never published: its package left out the launcher's front door, so `fnloom start` and the
desktop app never started the hub. 0.10.1 is 0.10.0 with that fixed, and the release now installs the packed
`fnloom` and starts it before anything is published.

### Systems and sources

- **Browse systems.** A new page (Systems › Browse systems) lists the systems in the marketplace and installs one with
  a click. Every package is checked against the marketplace's signature, its size and its SHA-256 before your hub
  installs it. Paid systems show what they come with until a license turns them on.
- **Publish a system.** `fnloom system publish` checks a system as the marketplace will (`--dry-run`) and publishes it
  with a publisher token. `system.json` takes a `title`, `icon`, `categories`, `keywords` and `homepage` for its
  listing.
- **Outlook calendars.** A new outlook-calendar system does for Outlook (Microsoft 365, Exchange Online and
  Outlook.com) what google-calendar does for Google: each person connects their own Microsoft account on the Outlook
  Calendar page and picks which calendars the chat reads, where new events go, which fns are on and which ask first.
  The chat can list, search, read, add, change and delete events, sees each occurrence of a repeating event (and can
  change one occurrence or the whole series), and reads times in the person's own time zone.
- **Sign-ins without your own OAuth app (fnloom Connect).** Google Calendar, Outlook Calendar and the cloud context
  sources sign people in through fnloom.com by default, so a hub on your own computer needs no public address and no
  app of its own. fnloom.com seals the tokens so only your hub can read them and keeps nothing. An admin can use the
  hub's own app per provider instead (Settings › Sign-in apps, with the Microsoft directory to use);
  `FNLOOM_CONNECT_SERVICE=off` turns fnloom.com off. The calendar systems now always start: `GOOGLE_CLIENT_ID` and
  `MICROSOFT_CLIENT_ID` become the hub's own apps (`FNLOOM_OAUTH_*`).
- **Adding a source.** The add-source wizard signs you in (through fnloom.com, your own app or a pasted token), lets you
  pick folders from a tree and previews what it will read. A source that loses its sign-in pauses until someone
  reconnects it.
- **Systems can offer context sources.** A system declares the kinds of source it brings (`sources` in its contract)
  and the hub lists, reads and watches them like built-in kinds. Systems an extension carries install by name and are
  checked against what the hub's license turns on.
- **GitHub sources.** "Add a source" lists GitHub on its own, next to GitLab and SharePoint, coming with fnloom
  Enterprise.

### Workers and models

- **Workers.** Heavy work (reading files, cutting long texts into sections, drawing pages and pictures) runs in
  workers instead of the hub itself: on this computer, sandboxed, or on other machines that join with a token
  (`fnloom worker`). Admin › Workers shows the pools, what waits, tasks that failed (retry or drop them) and the join
  tokens. A task survives a worker that stops halfway.
- **Extra copies of systems.** Admin › Workers › Extra copies of systems runs more copies of a premade or installed
  system as workers, so busy systems keep up (`FNLOOM_SYSTEM_REPLICAS`).
- **Model pools.** Several machines serving the same model share its calls, least busy first, and a machine that stops
  answering is skipped until it comes back. Admin › Models › Pools shows each pool, the roles using it, and each
  machine's calls and speed.
- **GPU models that start cold.** A call can wait for a GPU worker to start (the chat says so: usually 2–5 minutes) up
  to a limit the admin sets, then goes to a fallback model while the GPU warms up. Admin › Workers › GPU models.
- **Compute in budgets.** With a price per CPU and GPU hour, workers' tasks show in the spend ledger and count toward
  budgets (off by default).

### Updates

- **Updates without a stop.** When a release allows it, the new version starts beside the running one and takes over:
  new work goes to it, and agent runs and systems move across as they finish what they're doing. Settings › Updates
  shows what the old version still runs, with **Move now** and **Stop everything**. A new version that stops
  answering in its first minutes hands back to the old one, and an update a restart interrupted is finished or undone.
- **Automatic installs.** Settings › Updates can install updates by itself: when nobody is using fnloom, in quiet
  hours, and only with the data changes you allow. Things to do before installing are listed as rows, and a blocking one
  keeps the update from installing until it is done.
- **Restore backup.** Go back to the copy of your data an update made, with what would be lost listed first
  (`fnloom update restore`).
- **Updates on your own terms.** `fnloom updates mirror` fills a folder your hubs update from, every file checked, and
  can add your organization's own co-signature, which hubs then require. Postgres backups can run your own command or
  webhook, or wait for an admin's yes. Runtime downloads resume and are checked as they arrive.
- **Updates in a cluster.** With `FNLOOM_PLATFORM=kubernetes`, Helm's upgrade Jobs run the release's installer
  (`updater run --phase pre|post`) against a control port secured with mutual TLS, and a stopping pod finishes its work
  first.

### People and data

- **Each person's data read as them.** Chats, messages, the inbox and context items are read as the signed-in
  person, so a database's row-level security (fnloom Enterprise) can enforce who sees what. Who can see a context item
  is now stored in its own columns; older items are filled in on the first start.
- **People wording.** When it's just you, the People page says that fnloom Pro adds people and groups and fnloom
  Enterprise adds single sign-on. Shared chats are a fnloom Pro feature.
- **Docs.** Install, using, extending and architecture docs brought up to date: workers, updates, licenses, the
  artifacts and images systems, and what Pro and Enterprise add. The Claude guide says "To follow up on a session".

## 0.9.1 (2026-12-05)

Updates in the app, chats that stay quick under background work, subagents, shared chats, and context you can bring in
from your own files and see being found.

- **Chat first.** Work waiting to run now goes in order of priority on every hub, so a message you send runs before a
  backlog of background work (indexing, scheduled jobs, background runs) instead of behind it. Background work still
  runs whenever chats leave room.
- **Deleting a chat clears its waiting work.** Anything the chat had queued is taken off the queue at once, on every
  hub sharing the data, and each of its runs shows as cancelled. Cancelling or stopping a run does the same for what it
  had queued.
- **Subagents.** The chat can hand a self-contained piece of work to a subagent (`hub/subagent`): a fresh chat agent
  that sees only the brief it is given, finds and loads fns and context itself, and answers back. It acts for you with
  the chat's permissions (or only the fns the chat names), within limits taken from the message's budget and time;
  its approvals come to you in the chat, its spend counts as the chat's, its runs show under the call in the run
  tree, and stopping the chat stops it. Nesting is capped (`FNLOOM_SUBAGENT_MAX_DEPTH`).
- **Groundwork for the update panel.** The hub now knows what kind of work is waiting, and for which run and chat, so a
  coming update panel can show what is still running before you update. Nothing to see yet.
- **Updates in the app.** Settings › Updates shows when a new version is ready and what changed, checks it works with
  your data, systems and computer, and installs it with one click: it is downloaded, checked against fnloom's signature
  and checksums, your data is copied, running work finishes, and fnloom stops briefly and comes back on the new
  version. If the new version doesn't start, the old one starts again by itself. Questions an update has for you wait
  on the page and in your inbox; things to do after an update are listed there too. Checking is on and anonymous;
  installing by itself is off. Also `fnloom update` and `fnloom system check --against <version>`. Installing needs
  `fnloom start` or the desktop app, and the first version with this is installed the usual way.
- **Settings › License.** Enter a license in the app (paste it, or choose its file) instead of in the hub's settings:
  it shows who it is for, its edition, how many people and when its updates end, and is kept with the hub's data.
  Then install what it comes with in one click: fnloom downloads it, checks it against its issuer's signature, keeps it
  in the data folder and starts briefly again to load it. A version of fnloom newer than the license's updates runs
  without it until they are renewed. Once a day while online the hub fetches the issuer's signed list of licenses
  taken back (refunded); the request sends nothing, and offline everything keeps working
  (`FNLOOM_LICENSE_SERVICE`, `FNLOOM_LICENSE_KEYS`, `FNLOOM_LICENSE_REVOCATIONS`).
- **Batch-only model variants no longer appear in model pickers.** Some providers list a cheaper copy of a model that
  only works in bulk batches (OpenRouter's `:batch` models). They are left out of every model list and picker, are
  never picked automatically for a job or a chat, and a chat that names one is refused with the model to use instead.
- **Big files don't hold everyone up.** Converting a large spreadsheet, PDF or Word file, reading the pages of a
  scanned PDF, and packing or unpacking a system now happen in worker processes beside the hub, so chats and pages
  keep answering meanwhile (a 50,000-row spreadsheet used to hold the hub for about two seconds). `fnloom start` and
  `npm run dev` keep two workers (one on a machine with 4 cores or fewer, `FNLOOM_WORKERS_LOCAL`); they keep running
  when the hub restarts. If no worker answers, the hub does the work itself, as before. Turn them off under
  Admin › Workers, or start with `FNLOOM_WORKERS=off`.
- **Searches by meaning run beside the hub.** On the built-in database, a search over many vectors runs on a thread of
  its own (`FNLOOM_VECTOR_THREAD`).
- **Admin › Workers** shows the workers, the work waiting, and how responsive the hub has been, with what held it up
  when something did. The hub also logs each time something held it for more than 100 ms (`FNLOOM_LOOP_HELD`).
- **Shared chats.** With sharing with named people on (fnloom Pro), a chat's owner shares it from its People
  panel with another person, who may send in it or only read it. Both see it live, each message says who wrote it, and
  the agent answers each person (told who is asking). Removing someone takes the chat from their list and their open
  window at once. The agent now answers every person's message in a chat with several people (it used to stay quiet
  unless replied to); a reply to another person's message still wakes no agent. A chat's owner can switch on **Only
  answer when someone addresses it** (the agent then answers only a reply to it, Reply all, or `@agent` / `@chat`).
  When two people send at once the newer message still takes over, and its answer covers every message left
  unanswered: the agent is asked to answer each person by name, and the chat shows which messages the answer covers.
  People a chat is shared with don't see its owner's settings. New: `shareSession`, `sessionPeople`,
  the participant role `viewer`, `Session.addressedOnly`, `ChatMessage.covers`, the `sessionShares` table, the
  `permission.changed` kind `chat`.
- **The Context page, group by group.** Choose a group in the tree to see its Items, Settings, Search, Sources,
  Contributors, Review, Costs and Activity; "Just this group" leaves out the groups under it and is remembered.
- **Bring your files in as context.** On a group's Sources tab, add a zip, pick some files or choose a folder on your
  computer, and fnloom keeps them as context in that group and up to date as the files change. Say which files to take
  (kinds of file, folders, names, a size limit), and optionally let a model pick by file name. Every file it has seen is
  listed with what was decided, by whom and why; your own include or exclude is final. Try a sync first without keeping
  anything, see what it would cost, pause it, or go back to an earlier sync. Files that look like they hold personal
  details wait until someone lets them in, and taking a file out removes everything made from it.
- **See how context is found.** The Search tab runs a context search and crawl as a test, loading nothing, and shows
  every step as a tree as it happens: scores, the questions asked, yes or no against the threshold, tokens, cost, and
  why a link was skipped, with optional written reasons (Explain). Agents' searches and crawls are kept for two weeks
  (`FNLOOM_CONTEXT_TRACE_DAYS`) and every chat answer links to them (**Show the crawl**). Also `hub/ctx_trace`.
- **What context costs.** Every model call spent on context now says what it was for (its group, owner, source, item,
  kind of work and who started it), so the Costs tab can chart spend over time and break it down every way, with cost
  per used item, receipts and CSV. Budgets can be set on a context group or a source.
- **Usage, feedback and test questions.** Items count how often they are found, loaded, crawled and injected; a thumbs
  down on an answer puts the context it used in Review; test questions check a group still finds what it should.
- **What fnloom Pro and Enterprise add, where you'd look for it.** Where a team feature would be, a calm locked page
  or a note says what it does and links to fnloom.com/pro (or /enterprise): Admin › People (People, Service accounts),
  Model policy, the Audit log, budgets per person and group, usage reports, per-person sign-in for MCP, sharing in a
  chat's People panel, and on the Context page the Contributors tab, chargeback reports and sharing that follows the
  source. In "Add a source", Google Drive and Dropbox show as fnloom Pro, and git (GitLab, GitHub) and SharePoint as
  fnloom Enterprise; a zip, files and a folder on your computer come with every hub. Settings › Hub lists all of them.
  Notes can be closed for good; all of it disappears once the feature is there.
- A data folder from 0.9.0 is brought up to date on the first start; nothing to do. Built on `@ayepi` 0.8 and
  `@aeye` 0.14.

## 0.9.0

The groundwork for safe updates, more for extensions, and key sign-ins.

### Safer updates (the groundwork)

- **A backup before every update.** Before a new version changes your hub's database, the hub copies it into
  `<data>/backups` first, and keeps the last few (`FNLOOM_BACKUPS`, `FNLOOM_BACKUP_KEEP`, `FNLOOM_BACKUP_DAYS`). A
  Postgres database is backed up by your deployment instead.
- **Nothing runs twice.** Two hubs can share one data folder (a new version starting beside the old one during an
  update): every run belongs to one hub, and a hub's runs are taken over only after it has stopped answering for a
  while (`FNLOOM_HUB_LEASE`). A hub started with `FNLOOM_HANDOVER=standby` serves but takes no work until it is
  switched on.
- **Scheduled jobs run once.** The hub's jobs run on schedules every hub on the data shares, so each firing runs on one
  hub; a job cut short by a stop is handed back instead of being counted as done.
- **Live updates from any hub.** Chat text and run updates reach your open windows whichever hub on the data made them.
  A hub alone on its data writes and polls nothing extra (`FNLOOM_PUBSUB_POLL`).
- **Versions check each other.** Systems say which SDK and protocol versions they speak, and the hub picks the newest
  both know (a system with none in common is refused with a clear reason); a built system's `system.json` names the
  hub versions it is for; and a window open on an older version of the web app is offered a reload.
- Each release now comes with a signed manifest that says how to move to it, worked out from what changed, ready for
  the updater to come.

### Extensions

- **Default models per person** (`HubExtension.modelDefaults`): when a person's chat or run has no model chosen, an
  extension can name one for them (a group's default model) before the `chat` role decides; a default can be pinned to
  its provider.
- **Rows in the hub's database** (`extensionRows`): one table extensions share for their own records, keyed by
  extension, collection and id, indexed by time, its fields as JSON that list reads filter and search. They live in the
  hub's database, so they're in its transactions and backups.
- The auditable events `auth.signed-in`, `auth.sign-in-refused` and `admin.action` carry the client's address
  (`from`) when it is known.

### Key sign-ins

- **Key sign-ins** (`HubExtension.keySignIns`): long-lived keys with their own prefix, checked by an extension and
  limited to the endpoints their scopes name, so automation can call the web API without a person's sign-in. A key
  never reaches the sign-in endpoints, the account behind it is checked again on every call, and a key's prefix can't start
  with `ey` (every sign-in token does).

### Fixes

- `@fnloom/sdk` compiles from `node_modules` without js-yaml's types (an extension's typecheck no longer fails).

## 0.8.0 (first public release)

The source is public under Apache 2.0, and the SDK and the hub's contracts are on npm as their own packages.

### Packages

- **New on npm:** `@fnloom/core`, `@fnloom/sdk`, `@fnloom/hub` and `@fnloom/web`, released with `fnloom` at the same
  version. System authors depend on `@fnloom/sdk` (and `@fnloom/core`); extensions on `@fnloom/hub/extend` and
  `@fnloom/web/extensions`.
- **Renamed:** the workspace packages were `@harness/*` and are `@fnloom/*` (`@harness/sdk` → `@fnloom/sdk`, and so
  on). A system folder that imports `@harness/…` keeps working inside the `fnloom` package for now, and client
  renderers built before the rename still load; change the imports to `@fnloom/…` (`node scripts/rename-scope.mjs
  <folder>` from a clone does it for a folder under git).
- `fnloom` is no longer deprecated.

### Images

- A new premade system, **images**: make and edit pictures with image models (Replicate among the providers), mark up
  a picture with areas, arrows and notes to say what to change, and act on any picture the hub holds. Pictures lose
  their location data (including HEIC, HEIF and AVIF) before any of them goes to a provider. Artifacts can put a picture
  in a document.

### The desktop app

- **fnloom for the desktop** (`packages/desktop`): runs your own hub or connects to one elsewhere, with a tray icon,
  launch at login, notifications, `fnloom://` links and updates. Before its first start on this computer it asks which
  folder the fs system works in (`Documents/fnloom` unless you choose another). Installers are built from release tags.

### New hubs say fnloom

- A new hub keeps its data in `~/.fnloom` (the CLI and the desktop app) and `fnloom start` makes the admin
  `admin@fnloom.local`. When both folders exist, `~/.fnloom` is used and a line says so. A hub an earlier
  version made in `~/.harness` keeps using that folder and its saved sign-in.

### One person, and extension points

- **fnloom is for one person**, the hub's owner (the first account made at first start). Other people a hub already
  has are kept with everything they made, but can't sign in, and the admin sees how many are kept. People and group
  administration, OpenID Connect sign-in and seats moved out of the public code into fnloom Enterprise.
- **Extension points** (`docs/extending.md`): a hub loads the packages `FNLOOM_EXTENSIONS` names. An extension adds
  capabilities (turned on only by a valid signed license, checked offline), routes and endpoints, jobs, identity
  providers, hub fns (`HubExtension.hubFns`, run like the hub's own), store drivers, and web app pages, nav entries
  and slots. The public code enforces sharing, budgets and context rules for other people; managing them needs the
  capabilities an extension turns on.
- **The store's dialect seam** (`StoreDriver`): all of the hub's SQL is behind it, with SQLite as the public driver;
  another database's driver can run on it (values inside JSON compared per dialect, the driver's types and helpers in
  `@fnloom/hub/extend`, the store's tests on a registered test driver in `@fnloom/hub/extend/testing`).
- Sign-in limits and proxy trust moved to Settings › Hub.

### Fixes

- Scheduled ticks never stop on a store failure, and retries can't lose a job (`@ayepi` 0.6.1).
- Contributed hub fns are refused before anyone is asked when their capability is off; a fn off at start is never
  implemented.
- A refused external sign-in rolls back what it wrote; a revert never restores a refused owner.

### Libraries

- `@ayepi/*` 0.7.0 (the SQLite rate store comes from `@ayepi/sqlite/rate`) and `@aeye/*` 0.13.0.

### Repository

- `CONTRIBUTING.md` (contributions under Apache 2.0 with a DCO sign-off), `SECURITY.md` (private vulnerability
  reports) and this changelog.
- The release workflow publishes every package with npm trusted publishing and provenance.

## 0.7.0

Published as `fnloom` before the source was public.
