A system can draw its things in the chat with **Vue 3 components**. `client(contract, renderers)` in `client/index.ts`
(default export) registers them, and each component's props are typed by the contract, so a component with the wrong
props doesn't compile. Props are reactive: a running fn's renderer updates as its progress, state and result come in.
Everything is optional; without a renderer the chat draws a sensible default.

| `renderers` key | One per | Props |
|---|---|---|
| `fns` | fn | `FnViewOf<typeof contract, '<fn>'>`: `run`, `status`, `args`, `result?`, `error?`, `progress?`, `state`, `submit` (fns with a `form`), and `system` |
| `kinds` | kind (used for its fns without their own renderer) | `FnView<UntypedFn> & WithSystem<…>` |
| `approvals` | `{ fns }`: a run of one of its fns waiting for approval | `ApprovalViewOf<typeof contract, '<fn>'>`: `approval`, `run`, `fn`, `args`, `preview`, `argsType`, `editable`, `locked`, `rememberable`, `irreversible`, `asker`, `approve({ args?, remember? })`, `decline(reason?)`, `system` |
| `results` | `{ fns, kinds }`: a finished run's result, by fn or kind | `ResultViewOf<typeof contract, '<fn>'>` (a kind's: `ResultView<UntypedFn> & WithSystem<…>`): `run`, `fn`, `args`, `result`, `title`, `system` |
| `attachments` | attachment | `AttachmentViewOf<typeof contract, '<attachment>'>`: `data`, `title`, `system` |
| `inputs` | named type | `InputViewOf<typeof contract, '<Type>'>`: `modelValue`, `problems`, `readonly`, `system`; works with `v-model` |
| `mentions` | mention provider | `MentionView<Target> & WithSystem<…>`: `label`, `target`, `type?`, `hover` |
| `resources` | resource format (`markdown`, a system's own) | `ResourceView & WithSystem<…>`: `stat`, `section?`, `forms`, `text(form?)`, `bytes()`; given as a component, or `{ component, mode: 'replace' | 'tab', label? }` |

A result card made for the person to see or use (an artifact's preview, a picture made, a widget) declares it on its fn in the contract: `fn({ ungrouped: true })` (or `kind({ ungrouped: true })` for every fn of a kind). Its runs then always show in the message flow as their own card, never folded into a group of fn calls or summed into the Dense line, at every detail level; the calls around it still group (**Session state, forms and display**). The artifacts system declares it on every write that shows its card, the images system on the pictures it makes or marks, the widgets system on its widgets and proposals.

<!-- include: scripts/docs/example/client/index.ts#client -->

In a single-file component, type the props with `defineProps<FnViewOf<typeof notes, 'find'>>()` and import the contract
with `import type`, so the renderer bundle doesn't carry it twice:

<!-- include: scripts/docs/example/client/FindView.vue -->

**Talking back.** `view.system.send.<action>(input)` sends an action and returns a `Delivery` (`id`, live `status`, and
`result`); it waits in the hub while the system is offline, and `view.system.online` says which. `view.system.run.<fn>(args)`
starts a new run of one of the system's fns in the renderer's session, as a person would: the run is its own turn, and
the chat's agent is not woken for it (no model call, no cost); it reads the run in the chat's history once the person
next says something. To have the agent take it up now, ask it on purpose (`CHAT_HOST`'s `ask(text, true)`). A fn with a `form` gets
`view.submit(value)` (the notes `review` form, `client/ReviewForm.vue` in **Worked examples**, calls
`view.submit({ approved, note })` and shows the answer once the run is done).

**Approvals.** An approval component draws a run of one of the system's fns that waits for the person's approval, in
every place a waiting call shows: the chat's tray (and a phone's Dense sheet, which covers it), a run's details, the inbox, the run's page, the runs browser, an A/B compare column and a page's `components.Approval`. It sits inside the app's own frame, which keeps the fn's name, the
subagent that asks and how long it has waited, and offers **Standard card** (the app's card, with its own **Edit**), so
a system's card can show more but never hide what the app would. It shows the call its own way (`args` decoded with
the fn's types; `preview` is what the app's card would show: the system's preview, the sensitive files, the chat mode's
words) and answers with `approve()` or `decline(reason)`. With `editable` it may let the person change the args and
send them with `approve({ args })` (never the `locked` ones): the hub checks the changed call again as a new call
(**Fns**: Editing a call before approving it). `approve` resolves `{ status: 'approved' }`, or `{ status: 'asked-again',
why }` when the change needs a fresh look (the frame then shows the fresh card), and rejects with the hub's words when
it refuses the change; show them. fs draws its `edit` and `write` cards this way: the change as a diff that follows the
new text as the person types it, and "Approve with changes".

**Results.** A result renderer draws only what a finished run gave, under the chat's own run line (its status, cost and
args stay the chat's); a fn renderer, which draws the whole run as it goes, wins over it. It may draw with the app's
result view, `inject(RESULT_VIEW)` (`ResultViewProps`: a result table or a shown result, core's `ShownResult`, with its
visuals, pager, drill and row actions; `keepLook` lets Settings keep the look picked there; its `controls` slot,
`ResultControls`, is where the renderer draws its own controls and runs the result again with other args, as the
widgets system's chips do; `client({ resultItems })` adds an item to plain result tables' menus), and with the app's controls,
`inject(APP_COMPONENTS)` (the same `SharedComponents` a page has as `host.components`). In a chat, `inject(CHAT_HOST)` asks the agent
(`ask(text, send)`), waits for a run the renderer started to end (`settled(run)` gives a `RunOutcome`), moves the app
(`navigate(path)`) and reads quietly (`read?.(fn, args)`: a read fn's output as the person, with no run in the chat and
nothing told to the agent, for what a renderer draws; it is optional, so draw without it when it is absent). The widgets system draws a `make_widget` proposal's card with Save this way, and a saved widget's
result by its kind.

**HTML with scripts.** HTML in a frame's `srcdoc` (or a `blob:` or `data:` URL) is held to the app's content security
policy, so its scripts never run there. To run HTML nobody vouched for, frame the hub's sandbox page:
`<iframe :src="SANDBOX_PAGE_PATH" :sandbox="SANDBOX_PAGE_SANDBOX" @load="…">` (both from `@fnloom/core`), and on the
frame's **first** `load` only, `contentWindow.postMessage(html, '*')`. It writes that one message over itself, under a
policy with inline scripts, no network and an opaque origin. Never listen for `message` events from it, and never add
`allow-same-origin`. For HTML that needs no scripts, use `srcdoc` with `sandbox=""`.

**Inputs** are editors (and, read-only, viewers) of a named type, used wherever the chat draws a value of it: `!` forms,
handler prompts, config forms, run cards, mention cards. They work with `v-model`: emit `update:modelValue` with a whole
new value, and show `problems`. With `readonly` the same component only shows the value (the notes input,
`client/NoteInput.vue` in **Worked examples**, draws a card then).

**Resource viewers** are shared by format: a resource is shown with the viewer for its format, whichever system serves
it, and the hub has viewers for the common ones (text, markdown, code, images, PDF, JSON, CSV, folders). A system's
viewer either replaces the hub's preview for its format (`mode: 'replace'`) or adds a tab beside it (`mode: 'tab'`, named
`label`); a bare component replaces. `view.forms` lists the forms the hub made of the resource and `view.text(form)` reads
one (the notes system's `client/WordCount.vue` adds a Words tab to every markdown resource). Inside any
renderer, `inject(RESOURCE_VIEWER)` gives the component that shows any resource (`<ResourceViewer :uri="uri" compact />`).
A renderer or page that draws code itself (line numbers, change bars, a selection) highlights it with the app's Shiki
through `inject(CODE_HIGHLIGHTER)` (`CodeHighlighter`): `tokens(code, language)` answers at once with what is loaded,
as `CodeToken`s drawn as text with the `tok-<kind>` classes, and `prepare(language)` resolves true once a grammar has
loaded and `tokens` would answer better.

**Look.** Renderers sit inside the chat, so use its design tokens (`var(--space-2)`, `var(--surface)`, `var(--border)`,
`var(--text-dim)`, `var(--accent)`, `var(--danger)`, `var(--radius)`, `var(--text-sm)`, …) in scoped styles, so they
follow light and dark themes, and keep them responsive (`min-width: 0`, wrapping, no fixed widths).

**Building.** `buildClient({ entry, outDir })` (from `@fnloom/sdk/build`) bundles `client/index.ts` with Vite, `.vue`
files and CSS included. What the chat already has stays external, and renderers share the chat's copies (`SHARED_IMPORTS`):
`vue`, `@fnloom/sdk` and its `sync`, `client`, `client-ui` and `client-ui/state` parts, `@fnloom/core`, `zod` and
`@aeye/gin`. A bundle then carries only the system's own code and the libraries only it uses (a chart library), so
keep it small: the first-party systems' bundles have a size budget (`scripts/system-bundles.test.ts`). A bundle built
this way needs a hub that shares all of these, which the hub versions it is built for (`hubRangeFor`) see to. Pass `outDir`
as `serve`'s `client` option and the system uploads the bundle when it connects; `harness system build` does the same
for a packaged system. Before bundling, `harness system build` and `fs/install_system` typecheck the folder with `tsc -b`,
which can't read a `.vue` file: `import Page from './Page.vue'` fails there with TS2307 unless the folder declares what
a `.vue` module is. The template has that declaration, `client/vue-shim.d.ts` (`declare module '*.vue'` as a Vue
`DefineComponent`), and a folder made from it (`harness system new`, or a copy of `systems/template`) keeps it; a folder
without it needs the same file in `client/` before its first `.vue` import.

**Visuals for a registry.** A system adds components to a registry (its own or another system's, such as
`hub/visuals`) with `client(contract, { visuals: { 'hub/visuals': { bullet: { component, veto } } } })` (`VisualEntry`).
Each must be listed in the contract's `contributes` with a declared shape (`visual({ shape })`), or `client()` throws:
the shape alone judges and ranks a fit, the same in the hub, the widget agent and the browser. `veto(table, facts)` may
only take a fit away, with a reason; keep it cheap and pure. The chat's runtime lists the visuals a result may use
(`visuals(registry, table, facts)`, in load order), leaving out a vetoed one and one whose veto throws; the result view
ranks them with the built-in table and value cards (every chart, the widgets system's included, comes this way). How to
draw one with ECharts is in **Visuals and widgets**.

**Pages.** A system can add whole pages to the app, each at `/s/<system>/<segment>`. Declare each in the contract's
`pages` (`segment`, `title`, `description?`, `icon?`, `nav`: `main` puts it in the sidebar, `hidden` leaves it for links
such as one item's page; `access`: `everyone` or `admin`; `area`: `app`, the default, or `admin`; and `component`), and give
the component in
`client(contract, { pages: { NotesPage } })`. `client()` throws when a declared page has no component, or a component
no page names. The hub lists a page while its system is installed and live with its renderers on (an admin reviews and
can switch off each page like any component), so the page and its sidebar entry appear and disappear with the system;
an old link to a page whose system is gone keeps its URL and says the system isn't installed.

**Admin pages.** A page with `area: 'admin'` is drawn inside the admin area, at `/admin/s/<system>/<segment>`, for admins
only (whatever `access` says), and a `main` one joins the admin nav's Systems group while the system is live. The mcp
system's MCP servers page (`/admin/s/mcp/servers`) and the api system's API services page (`/admin/s/api/services`) are
drawn this way: one page each, the list at its root and one item under it (`servers/<instance>/<tab>`). Beside the
host, the app provides `AppParts` (`inject(APP_PARTS)`): the admin pages' own parts (`Tabs`, `Segmented`, `Switch`,
`ChipInput`, `IconButton`, `Card`, `FnList`, `Facts`, `Confirm`, and `People`, the people and groups picker), `href(place)` / `go(place)` to the app's own places
(`AppPlace`: a fn's page, an instance, a connections page, the resource browser under a root, a context item) and
`bytes(count)`. `@fnloom/sdk/client-ui` holds what such pages share, taken from the chat like the SDK: `useParts()` (the
host's components and the admin parts together), `useAppParts()`, `usePageHost()`, `plainClick`, the state helpers
(`Loaded`, `Task`, `problemText`, `checkPaths`, `draftFields`), and for a remote service's forms the sign-in draft and
kept secrets (`authDraft`, `authCandidate`, `checkConfig`, `withoutKept`) with `RemoteAuthFields`, `PairRowsEditor`,
`InstanceNameField`, `AddServiceDialog` and `ServiceRows`; and the config kit for a system's own config page
(`ConfigPage`, `ConfigSection`, `ConfigPathPicker`, `ConfigCheck`, …: **Config, events, lifecycle and data**). Its tests use `@fnloom/sdk/client-ui/testing` (`fakeHub`,
`fakeHost`: mount with `global: { provide: made.provide }`).

<!-- include: scripts/docs/example/shared/index.ts#pages -->

A page's props are `PageViewOf<typeof contract>`: `page` (its segment), `path` (the URL's parts under it, so
`/s/notes/note/42` gives `['42']`), `system` (its own actions and fns, as every renderer gets) and `host`:

| `host.` | What it gives |
|---|---|
| `user` | the person looking at the page (`id`, `name`, `role`, …) |
| `hub` | the app's typed hub client: `host.hub.caller('records').call({ type: 'notes/Note', search })`; calls run as that person, so the hub's access rules apply, and search, filters and counts run in the hub's database |
| `query` | the URL query, live: `values`, `get(key)`, `set({ key: value }, { push? })` (undefined or '' removes a key) and `bind(key, fallback?)`, a two-way binding for `v-model`. Keep the page's search, filters, tab and open item here, so every state is a URL |
| `href(to)` / `go(to, { replace? })` | links and moves between the system's own pages: `{ page?, path?, query? }` (this page when `page` is left out) |
| `openChat({ title, run? })` | starts a new chat as the person, runs `run` (`{ fn, args }`) there first as the person's own run, and goes to it (the widgets page opens a saved widget this way). The chat's agent is not woken: the chat rests with the run's card until the person says something |
| `chatHref(session)` / `goChat(session)` | a link to, and a move to, one of the person's chats (an item's own chat) |
| `runHref(run)` / `goRun(run)` | a link to, and a move to, a run's own page (`/run/<run>`: its result, tree, approval card and Undo), for a run outside any chat |
| `eventHref(event)` / `goEvent(event)` | a link to, and a move to, an event's own page (`/event/<id>`: what happened, its payload with outside text marked, and its cause chain), for anyone who may see it |
| `runs({ title })` | runs the page starts and waits on (`PageRuns`): each `run(fn, args, { on?, waiting? })` is the person's own run, started outside any chat, so approval rules apply and its run page records it (result, tree, Undo); no chat is made for it. It resolves only once the run settled with its outcome (`{ ok, output }` or `{ ok: false, problem }`, never early on the hub's `done`). A run that asks first waits in the person's inbox and in `approvals` (with `argsOf(run)`), answered on the page with `approve` (`waiting` is called once when it stops). `attach(session)` runs them in a chat the page chose on purpose (an item's own chat) instead, and its approvals join `approvals`. `run` is for changes the person makes: read what the page shows through `hub` (`records`, `readFn`), never with `run`, so a visit leaves no runs behind. `close()` when the page goes (`title` once named a chat; no chat is made now) |
| `inbox` | the approvals waiting outside any chat, for runs the page knows wait on the person: `load(runs)`, `byRun(run)`, `decide` |
| `notify` / `format` / `live(refresh, every)` | the app's toasts (`ok`, `error`); money and times as the app writes them (`cost`, `relativeTime`, `fullTime`); and keeping the page live (every `every` ms while it is in view, once more when it comes back) |
| `components` | the app's own components, so a page looks like the rest of the app: `Frame` (the page frame: title, description, width, `actions` slot), `Input` (a search box or field), `Button`, `Select`, `Textarea`, `Dialog`, `Banner`, `Badge`, `Skeleton`, `Markdown`, `Icon`, `Empty`, `LoadState`, `FnPill`, `ResourceViewer`, `ValueEditor`, `DataView` (data shown readably, `DataViewProps`: a `value` or JSON `text` as a tree with long text folded, links, dates, arrays of like objects as a small table, a search, copying a value or its path, and the JSON under Source; `type` (a gin `TypeDef`) labels its fields, `place` remembers Viewer or Source; use it wherever a page would show JSON), `RecordPicker` (the record picker, below), `Events` (the hub's event log as the person may see it: the live tail with a pause, the history with filters and a search by meaning, each row opening the event's page; `EventsProps`: `event` narrows it to a name or pattern, `subject` to one thing, `live: false` hides the tail) and `Sharing` (who may see and use one of the person's saved fns, `SharingProps`: `fn`; it shows nothing on a hub for one person); and the chat's own parts: `Reasoning`, `Typing`, `Approval` (an approval card, `inChat` when answered through `runs`, so it may be remembered; the fn's system's approval view and **Edit** show on it as everywhere else), `Conversation` (`ConversationEntry`s drawn as the chat draws a thread: the person's bubbles, answers with reasoning folded, calls as run cards folded into one section) and `Composer` (`v-model`, `@send`, `@stop`). The claude system's pages are drawn this way |

**Picking records.** A field that holds the ids of records of a stored type (a task's project, a declared ref) is
picked by the records' titles, never typed as an id. On a page, `host.components.RecordPicker` (`RecordPickerProps`:
`v-model` of ids, `type` such as `tasks/Task`, `label`, `max` (1 for one record), `placeholder`, `hint`, `error`)
searches the type's records as the person sees them (by words, and by meaning for an embedded type), newest first
with nothing typed, and labels the chosen ones by their titles. A config page uses `ConfigRecords` from
`@fnloom/sdk/client-ui`, kept as ids the same way. Both ask the hub's pickers (`pick` with `source: 'record'` and
`type: 'tasks/Task'`, `PickQuery` in `@fnloom/core`), which answer only records the asker may see; a chip whose record
is gone shows as missing. The Data page draws a declared ref's cells with the same picker.

```vue
<RecordPicker v-model="task.project" type="tasks/Project" label="Project" :max="1" />
```

A link a renderer or page builds from data (a URL a system, a model or a web page sent) goes through `safeHref(url)`
first: it gives back the URL when a link may go there (http and https, mail, places in the app, resource URIs) and
`undefined` for `javascript:`, `data:`, `//host` and the like. Show a refused URL as plain text, never as a link.

Components under the page read the same host with `inject(PAGE_HOST)`. The notes system's page searches its notes
in the hub with the words in `?q=`:

<!-- include: scripts/docs/example/client/NotesPage.vue -->
