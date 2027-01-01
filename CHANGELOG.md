# Changelog

Every package (`fnloom`, `@fnloom/core`, `@fnloom/sdk`, `@fnloom/hub`, `@fnloom/web`) is released together with the
same version.

## 0.16.1 (2026-12-31)

The Linux desktop app, which 0.16.0 couldn't build.

### Fixes

- **The Linux desktop app (AppImage and deb) is built again.** Its build in Docker installs the desktop app alone, and
  since the app reads which fnloom a hub update installed through `@fnloom/hub/runtime`, it couldn't find that module.
  The build now brings the workspace modules the app imports. 0.16.0 has no Linux desktop app and no Linux runtime
  bundle; installed Linux hubs update straight to 0.16.1.

## 0.16.0 (2026-12-31)

- **Fetching a URL can't be turned toward the hub's machine by DNS rebinding.** The hub's own URL imports, the web
  system's fetches and crawls, and the api system's requests, service checks and OpenAPI reads resolve each host once,
  check it, and connect to that same address (`@aeye/resources`' guarded fetch and `pinnedConnect`). The SDK's
  `followRedirects` takes a `connect` for this, and `addressVerdict` gives the address it checked.
- **How an image edit's mask reaches the model comes from aeye's model data** (`ModelInfo.imageMask`, on the hub's
  model list as `imageMask`) instead of a table in the hub; Replicate's fill and inpainting models are told apart by
  what their transformer sends, not by their names.
- Token estimates without a model use aeye's `estimateTokens`, and a model's characters per token come from aeye's
  ratio for its tokenizer family (Grok and Nova now have one). Embedding models aeye now sizes (Bedrock's, Replicate's,
  Cohere Embed v4, Voyage 4) can be picked for the index.
- **Change an api fn by asking.** `api/make_api` takes `fn`, an api fn to change, with `request` saying what to
  change: the agent sees the fn as it stands (its signature, its request and output programs as written and as code),
  writes the change through the same checks (a GET is tried) and saves it as a new version under the same name, so
  whatever calls it keeps working and its earlier versions stay in its history. Its service, and the person's
  connection to it, come from the fn. It refuses a fn that isn't an api fn, one of another service than the one
  named, and another person's fn (unless an admin asks).
- **Only a fn's owner or an admin can save over it.** `hub/fns_save` with `replace` now refuses anyone else
  (`not-yours`), as `hub/fns_remove` already did, for every system that saves fns (`save_api`, `make_code`, …).
- A key-scoped fn's `connectKey` can say `{ arg, fn }`: a call that leaves `arg` out but names one of the system's
  fns in `fn` acts through that fn's own key, which the hub sets as `arg` before the run starts.
- **Change your password** in **Settings › Account › Password**: the current one first, then the new one. Your other
  devices are signed out; this one stays. `admin.json` follows when `fnloom start` made the account.
- **See and sign out the devices signed in to your account** in **Settings › Account › Signed-in devices**: what each is,
  when it signed in and was last seen, **Sign out** for one, or **Sign out all other devices**. Phones signed in with a
  link are listed too.
- **`fnloom reset-password`** sets a lost password from the hub's data folder (the owner's, or `--email` someone's),
  signs that account's devices out and updates `admin.json`. A running hub closes their open windows' live updates
  within about 15 seconds. The sign-in page points to it after a refused password.
- The admin made from `FNLOOM_ADMIN_EMAIL` / `FNLOOM_ADMIN_PASSWORD` no longer leaves an unused sign-in behind.
- A new auditable event, `auth.password-changed`, and the hub event `hub/person.password_changed`; `hub/access.ended`
  says when a sign-in ended because of a new password or another device.
- **A system's output is kept across restarts.** What each system logs, and the hub's notes on when it connected and
  exited, are saved for `FNLOOM_LOG_KEEP` days (7), at most `FNLOOM_SYSTEM_LOG_MAX` bytes a system (100 MB). Its
  **Output** tab narrows them by words, level and instance, and shows older lines; `hub/system_logs` also takes a run and a
  time. Admins only, as before.
- **Lines a system logs while the hub is away are sent once it is back**, with the time they were logged; the newest
  `FNLOOM_LOG_OFFLINE` (2,000) are kept.
- **What a system prints itself is in its output as it happens**: a `console.log`, a warning from Node, a crash's stack.
  This is for systems the hub starts, built with this version of the SDK or later.
- **Secrets the Vault holds are masked in systems' output**, and so is what follows a name like `password=` in printed lines.
- **Deleting a chat takes all of its words with it**: besides its messages, the prompts and answers of its model calls,
  its fn runs (their args and results), its turns, summaries, context searches and the subagent chats it started. What
  it cost stays in the cost figures. Chats deleted before this are cleaned up by the hourly sweep.
- **Model calls keep their whole prompt and answer for `FNLOOM_MODEL_CALLS_KEEP` days (90)**; after that an hourly sweep
  removes them and keeps the call's tokens, cost and timing. A 200-step chat's calls went from 33 MB to 2.6 MB. `0` keeps
  them for good.
- **A run's cost is never lost when several of its children are charged at once** (parallel tool calls, subagents): the
  run and every run above it add up in the database, in one go. A run settling is charged and gets its new status in
  the same step, so a settle that fails part way is never charged twice, and resuming or continuing a run keeps a charge
  that lands meanwhile.
- **The newer fnloom always runs.** After an update from **Settings › Updates**, installing a newer fnloom yourself
  (`npm install -g`, or an update of the desktop app) runs that newer version; before, the version the hub had updated
  itself to kept running. The desktop app and its background service look for an update at each start of the hub.
- **Stopping the hub from the desktop app or its background service is quick after a hub update**: the stop reaches
  the hub at once instead of waiting 20 seconds and ending it, and a hub is no longer left running if the app closes
  unexpectedly.
- **The desktop app no longer misses that the hub has started** when its output arrives in pieces, which made it wait
  for its 6-minute timeout.
- **An update step that asks a hub with no control endpoint yet gets an answer** (unreachable) instead of an uncaught
  error in the launcher.
- **`fnloom --help` and `fnloom mcp` start faster** (about 0.4 s and 1 s, from about 2.5 s): each command loads only
  what it uses.

### Security

- **The database system checks a SQL Server's certificate.** A SQL Server connection was encrypted but took any
  certificate, so anyone between the hub and the server could read it. Now the certificate is checked against the
  machine's trusted authorities, unless the server is `localhost`, `127.0.0.1` or `::1`.
- **If you connect to a SQL Server on another machine with a self-signed certificate** (or one your company's own
  authority signed), that connection fails after this update until you change it: on the database system's page,
  either give the authority's PEM file under **Certificate authority file** (`caFile`), or turn on **Trust the server's
  certificate as it is** (`trustServerCertificate: true`), which is only safe on a network you trust. Postgres and
  SQLite connections are unchanged.

### Development

- A test workflow runs on every push to main (`.github/workflows/test.yml`): the checks `npm run check` runs, the unit and
  web tests in shards with their coverage floors checked on the merged result, the load tests, the update tests and the
  desktop app's tests. A release packs and publishes nothing until it has passed on the tagged commit.
- The load tests run at full size in a project of their own, `npm run test:load`; `npm test` and `test:full` run them with
  a small fixture, about 140 s less in a full run.

## 0.15.0 (2026-12-24)

- **A subagent starts with the fns it was named**: the fns in `hub/subagent`'s `fns` (names, not patterns; the first 12)
  are in its tools from its first step, so it no longer spends steps on finding and loading them.

### Security

- **Files the hub keeps are private to whoever they belong to.** On a hub with several people, what you upload or attach,
  and what is made for you (exports, pictures), is seen by you and the admins until you share it: open it on the
  **Resources** page and choose under **Sharing**. Sharing a chat or an artifact also gives its readers the files it uses or
  was exported to (its pictures, its logo and its slides' backgrounds too), and taking the sharing back takes them away again. Only a file's owner or an admin renames or deletes it.
- **Files already on a hub** become their uploader's or maker's when the hub starts on this version; one nobody can be
  named for is shown to admins only. Pages fetched from the web and files from context sources stay open to everyone.
- **A file imported into an artifact is read in a process of its own**, with limits on its time, its heap and all the
  memory it holds. One made to hang, fill the memory or crash its reader is refused in plain words and ends only that
  process, where it could end the whole artifacts system before. The system may start processes for this (`system.json`:
  `childProcess`); where it can't, files aren't imported.
- **When you update the artifacts system**: the marketplace's review now says it asks to "start other programs, start
  worker threads"; the first is new, and confirming the update allows it. The system starts again and keeps working, but
  as with any changed contract, what is new or changed (importing files, reading scans and tidying, asking a model and
  asking for your OK) stays off until an admin approves it on the system's page under **Admin › Systems**.

### Documents with a page and look of their own

- **Page setup**: a document's front matter sets its paper (a4, letter, legal, a5), orientation, margins, text columns,
  a header and footer with `{title}`, `{date}`, `{page}` and `{pages}`, page numbers, a title page (subtitle, logo and
  abstract), a table of contents, numbered headings and a page break before each chapter; and its look: four themes
  (classic, modern, report, memo) with your own accent, fonts, text size and spacing.
- **`artifacts/doc_style`** sets them (and `remove` takes them out); it refuses what the document couldn't use and an
  accent too pale to read.
- **In the text**: `::pagebreak` (or `{break=page}` after a heading), `:::landscape` … `:::` for wide content, callouts
  (`> [!note]`, as in decks), `::toc`, and `:mark[…]`, `:kbd[…]` and `:span[…]{color=accent}`. Pandoc's and VitePress's
  spellings (`::: note`, `::: {.callout-note}`, `\newpage`) are read too, with a warning that shows the form to write.
- **Pictures, diagrams and widgets** take a width and height, an alignment, a caption and an id in braces after them
  (`![Plan](… "Ground floor"){width=60% #plan}`, `` ```mermaid {width=50% caption="…"} ``); captions are numbered
  (Figure 1, Table 1; in Word with Word's own caption fields). `float=right` puts one beside the text, which runs on below
  it, in PDF, Word and HTML.
- **Tables** (`:::table{look=striped widths="3,1,1" caption="Costs"}`): the decks' looks, column widths, header rows, and
  merged cells (a cell that is only `<` joins the one on its left, only `^` the one above). These, and every table in a
  document with a look, span the text with the same columns in PDF, Word and HTML.
- **Boxes, columns, alignment and spacing**: `:::box{tone=accent}`, `:::columns` with `::colbreak`, `:::center`, `:::right`,
  `:::left`, `:::justify`, `:::block{lineHeight=1.2 space=tight}` and `::space{size=2em}`.
- **The Markdown export reads well anywhere**: layout becomes plain Markdown (captions and numbers as text, contents as
  links, merged cells repeated). `artifacts/export` with `markdown: "source"` gives the document exactly as it is kept. A
  document without layout exports unchanged.
- **`artifacts/doc_outline`** also gives each section's id, whether it starts a page and its figures, tables and callouts, and
  lists everything with an id. The check names merges that don't fit, sizes and names nothing reads, and ids used twice.
- **Word files in named styles**: a document with a look of its own exports with Word's styles (Normal, Heading 1 to 6,
  Title, Quote, Code, Callout…), sections, header and footer, page number fields and a contents field, so it can be
  restyled in Word in one place. HTML gets the same page setup when printed.
- A picture of a page is as wide as that page when a document has upright and landscape pages.
- **The View tab shows a document as its exports look**: its theme, fonts, title, contents, tables, boxes and columns, in the
  app's light or dark, where it used to show directives as text. Widgets and diagrams are live as before, pictures open
  large with their actions, code has Copy, wide tables scroll sideways, and links to a heading (the contents too) go there.
  The chat's card and templates show documents the same way: the text at once, then the page in its place. The document
  runs in a frame with no scripts and no network.
- **A Pages tab** shows a document's real pages, one under another, as last saved (in place of Exact look, which other
  kinds keep).
- **Markdown (source)** among a document's downloads keeps it exactly as it is, layout and all.
- Pages of a document are drawn from one typesetting, so the ones after the first come several times faster, and a picture
  kept from before says how many pages its document has.
- For system authors: a renderer in a chat can read quietly (`inject(CHAT_HOST).read?.(fn, args)`): a read fn's output as
  the person, with no run in the chat.
- **Real italics**: the fonts carried with the artifacts system (Inter, Lora, Nunito, Barlow Condensed) now have their
  italics and bold italics, so *this* is slanted in a PDF, a deck and an HTML file too.
- **References**: `:ref[an-id]` says what has that id (Figure 2, Table 1, Section 3.1, Equation 4, a callout's title) and
  links to it, with the same words and numbers in PDF, Word, HTML, the View and plain Markdown; `[your words](#an-id)`
  links in your own. In Word they are real cross-reference fields to bookmarks, which update when someone edits there.
- **Citations**: a document keeps its sources in its front matter (`references:`); `:cite[smith04, p. 3]` cites one and
  `::bibliography` lists those cited, author-date (Smith, 2004) or numeric ([1]) with `citations: numeric`. A Word file
  holds the sources in Word's Source Manager too. The check names a source that is missing, cited nowhere or never listed.
- **Equations**: with an id (`$$ {#eq-flow}`) an equation is numbered at the margin. In Word, equations are Word's own,
  to edit there; the check says which can't be, and those stay a picture or the text as written. An equation the PDF
  can't set no longer stops the whole file.
- **A section can be named by its id** (`#results`) wherever its heading path is asked for.
- **Code has the same colours** in the View and an HTML file as in a PDF.
- **Exports, tidied**: in a PDF, the title of a callout or box and the caption of a diagram stay on the page of what they
  belong to; in Word, callouts in a row stay apart, the contents list shows the headings' numbers from the start, and
  every picture has its alt text. `\color{red}{x}` colours only `x` in every format.
- Documents without any of this export exactly as before, but for equations in Word, which were pictures or text, and
  the alt text of pictures there.

### Files become documents

- **Import Word, OpenDocument, RTF, EPUB and web page files as documents** (`artifacts/import`, or Upload and drag and
  drop on the Artifacts page): headings, nested lists, tables with merged cells and column widths, pictures with their
  size, side and caption, links, footnotes, equations, page breaks, landscape pages and columns; and from Word files the
  paper, margins, header and footer, page numbers, fonts and accent. Pictures are kept as resources under the artifact.
  Word came through as plain text before.
- **A Word file's cross-references, citations and sources, and equations** come in as `:ref`, `:cite` with the document's
  own source list, and LaTeX, so they stay live; one that would say something else keeps its words, linked.
- **Import PDFs with their structure**: headings, columns in reading order, lists, tables, footnotes, links, pictures,
  captions, landscape pages and paper; running headers and footers become the document's own. A tagged PDF keeps what its
  tags say; one without them is read by the look of its pages, and the report says so. `pages: "1-20"` reads some of
  them. Chinese, Japanese and Korean files that only name their fonts, and scans in JPEG 2000, JBIG2 and fax, are read
  with files the system carries (0.6 MB); nothing is fetched.
- **Scanned pages** are kept as pictures and read into text by the model in the `ocr` role ("Text in images"), each page
  in its place; a file with both keeps its real text. `artifacts/doc_read_scans` reads them later, when a model is set.
- **Tidying** (`tidy: "off" | "auto" | "on"`, `artifacts/doc_tidy`, **Ask the agent to tidy** on the import's card): a
  model puts headings, lists and tables right a part at a time, and a part that comes back with other words, numbers,
  links or pictures is thrown away. `auto` does it only when a file came out with little structure.
- **Asked before it costs**: model work on a document estimated over $0.25 (the artifacts system's **Ask first over**,
  `ARTIFACTS_ASK_OVER`) waits for the person's OK, runs no further than twice what they agreed to, and the report says
  what it cost. The pictures, the text as read and the tidied text are versions of their own, so either can be undone.
- **A report with every import**: what was kept, what was kept in another form, and what was left out, with how many and
  where. A document's comments are listed there; `comments: "notes"` puts them in the text instead, `"drop"` leaves
  them out. `lost` stays, with the same lines as the report's `dropped`. For a PDF it counts links within the file and
  formulas made plain text, pictures taken from beside the text and tables whose merged cells may stand apart, and under
  **Check against the file** names what no PDF tells (highlights, underlines, the colour of single words, text boxes).
- **Letters the hub can't draw are said**: Chinese, Japanese, Korean, Thai and other scripts need a font on the machine
  the hub runs on for Pages, PDF and pictures; an import whose letters would be empty boxes there says which (decks and sheets too).
  On a Linux server without Chinese, Japanese and Korean fonts, the admins are told once which package to install, and the
  artifacts config page's renderers check says it too.
- **Clear refusals**: a file with a password, a damaged one, one past 100 MB and one of a kind that can't be read each say
  so and what to do.
- A document with a link that has an `&` in it can be drawn as a picture again (`artifacts/render`).
- **PowerPoint and OpenDocument presentations become decks** (`.pptx`, `.potx`, `.odp`): titles, bullets with their levels,
  tables, pictures (large ones beside or behind the text), speaker notes, links, sections and slide size, with the theme's
  colours, fonts, logo and footer as the deck's own. Their charts are drawn over a new sheet that holds the numbers.
  Undo takes the deck and the sheet away.
- **Spreadsheets keep their charts, tables and rules** (`.xlsx`, `.xlsm`, `.xltx`): charts become ours, over the same cells
  where they can be, else over a sheet of formulas; tables, colours that follow the values, input limits and theme
  colours come along, and a formula our engine can't work out keeps its last value. **OpenDocument spreadsheets**
  (`.ods`) come with values, formulas, merges, formats, names, notes, dropdowns and charts. Old `.xls` and binary `.xlsb`
  files say to save them as `.xlsx`.
- **A sheet's charts are in its Excel file**, as Excel's own over the same cells, in their kind, colours, axis and labels, so
  they follow the numbers there and come back when the file is imported (a waterfall and a pareto as plain columns).
- **Charts on a dark deck are drawn on the slide's background**, with axes, legends and captions that read there, in PDF,
  PNG, PowerPoint and HTML; they stood in a white box.
- A deck's tables are as wide as the slide in every format, their columns sized by what they hold; and slide titles have
  more room under them where the slide has it to spare.
- **`titleColor`** in a deck's look (`artifacts/deck_style`) gives the slide titles a colour of their own; imported decks keep
  theirs. An import also says when a background became one colour in place of a gradient, picture or pattern.
- An import of a presentation names the shapes without words it leaves out, and under **Check against the file** the slides
  drawn with boxes of their own; one of a spreadsheet names there the formulas that come to something else than the file says.
- A chart fence takes `"asOf": false`, which leaves out the "data as of" line; imported charts have it.
- A picture given a width on a slide is made smaller when it would cover the slide's title or footer (it did on the page and in
  PDF, PNG and HTML; PowerPoint files were right).
- A deck exported to PowerPoint has real title placeholders (its outline view and screen readers find them), and its
  pictures carry their descriptions.
- A sheet's chart whose first column is years or dates is drawn as a chart; it was drawn as a table.
- Markdown files written with Pandoc's or VitePress's directives are put in ours when they are imported.

### Artifacts: one question for every row, section or slide

- **`artifacts/sheet_eval`, `artifacts/doc_eval` and `artifacts/deck_eval`** do one task for every row or cell of a sheet,
  section or page of a document, or slide of a deck: pick from given answers, write one, or give several named answers
  from one read. Many items go to a model at once, so a few hundred rows take seconds to minutes and don't fill the chat.
  Pages and slides can be looked at as pictures too.
- **Into the sheet**: `saveTo` writes the answers beside the rows as one change (one undo). It refuses cells that hold
  something unless told to overwrite, and never writes beside a row that was changed while it worked.
- **Rank and sum up**: `rank` scores every item and lists the highest; `summary` writes one text over all the answers.
- **Fns for each item**: `fns` names fns the model may call while it works on an item, any fn the person can use, with the
  same approvals as in the chat. What was called for each item is in the result; nothing is called twice for an item.
- **`artifacts/doc_rewrite` and `artifacts/deck_rewrite`** make one change to every section or slide (shorter, another
  language, another tone), each checked so links, pictures, widgets and numbers stay.
- **What isn't done is said**: items that failed, were left or were changed meanwhile are listed with why, on the card and
  to the model. Answers are remembered, so calling again asks only what is missing or changed (not with `fns`).
- **Slides and pages looked at as pictures** can be judged by a decision model on OpenRouter too, at a fraction of a cent
  for a deck; its pictures weren't sent in a form those models read.
- **The cost is said for what it is**: a free model costs nothing, and a model with no known price is named, instead of a guess.
- **Three model settings of its own** on the artifacts system's page: **Artifacts: decisions**, **Artifacts: text** and
  **Artifacts: vision**; empty, they use the hub's Decide, Chat and image description models. Answers a decision model is
  unsure of, or can't give, are asked of the text model. Work estimated over **Ask first over** waits for your OK.
- **For authors**: a fn's `passesFns` names the arg through which its caller hands it fns for the subagents it starts, and
  a system can send pictures to a model by reference (their hash), so many fit in one call.

### Artifacts: templates

- **Save any artifact as a template** and make new ones from it: a document, deck, page, diagram or sheet with slots
  written where values go. The Artifacts page has a **Templates** tab (a picture of each filled with sample values, by
  kind and category); **Use template** asks for the slots in a form, or **Fill with the agent** opens a chat with a copy
  to write. **Save as template** finds the slots in the text and lets you set each one's type, what the form asks and a
  guide for the agent.
- **Slots**, the same in every kind: `{{client.name}}`, `{{#each items}}…{{/each}}`, `{{#if discount}}…{{else}}…{{/if}}`,
  and `money`, `date`, `number`, `upper`, `lower`, `list` and `json` to format. Only declared slots are filled; each value
  is escaped for where it lands, so it stays text (never markup, a script or a formula). In a sheet a slot on its own is a
  number, date or yes/no, and a repeated row takes its sums, charts, named ranges and formats with it.
- New fns `artifacts/templates`, `artifacts/template_slots`, `artifacts/from_template` and `artifacts/template_set`; the
  chat looks for a template before writing something you make often. Templates keep versions, share and copy like any
  artifact, and an artifact remembers the template and version it was made from.
- **Office files become templates**: **Upload** on the Templates tab, or `artifacts/import` with `as: "template"`, for Word,
  PowerPoint and Excel files and their templates (`.dotx`, `.potx`, `.xltx`). By default only the look is kept (`uses:
  "look"`), none of the words; with `uses: "both"` all of it, and Word merge fields and `{{name}}` written in the text or a
  cell become declared slots.
- **Use a look** on an open document, deck or sheet (`artifacts/apply_look`) puts a template's look on it, or some `parts` of
  it, without changing a word, and can be taken off again. A document's look is its page, fonts, colours, logo, header,
  footer and numbered headings; a deck's its size, theme, colours, fonts, logo and footer; a sheet's its column widths,
  table looks, tab colours and gridlines. Pages and diagrams are refused with the reason.
- **Office templates to download**: `artifacts/export` makes `dotx`, `potx` and `xltx`. A template's slots are merge fields in
  Word, for its Mailings, and `{{name}}` text in PowerPoint and Excel; repeats with the slots in them, and the tags
  of a condition, stay text in Word too, which has no field for them. A picture slot is a grey picture named after its slot. All of them are slots again
  when the file is imported.
- **What is made from a template keeps its own pictures**, and so does a copy of an artifact or one given a template's look:
  removing the template, or its pictures, leaves them as they are.
- **A picture slot** is filled by uploading a picture or picking one of your images; it asked for an address. The slot
  editor has each slot's **sample value**, used in the template's picture.
- Diagrams drawn without the browser show Mermaid's character codes (`#34;`) as the characters.

### Fixes

- **HTML pages made in a chat run their scripts again.** The hub's own content security policy also applied to the frame a
  page is shown in and stopped every script, so buttons and games did nothing. Pages now run in a small document of
  the hub's (`/sandbox/page`) with a policy of its own: scripts run, with no network, no sign-in and no way to reach the
  app, and the app's own policy is as strict as before. A page that leaves its frame is started again. Reverse
  proxies that pass only some paths to the hub need `/sandbox/` too.
- **"null removes it" does.** Fns that take a null to remove something never got it, so nothing was removed:
  `artifacts/deck_style`, `deck_brand`, `deck_replace_slide`, `deck_insert_slide`, `sheet_layout` (`tab`) and
  `sheet_annotate`, and `hub/session_update`, `connection_update`, `vault_share`, `ctx_group_update`, `ctx_decide`,
  `approve_pairing`, `create_pairing_token` and `ctx_injection_set`. For system authors: an arg typed
  `g.optional(g.nullable(…))` now keeps an explicit null and tells it from an arg left out.
- **A null at any other arg a caller doesn't use reads as left out**, instead of refusing the call. A fn whose args give
  null a meaning isn't sent as a strict tool, where OpenAI's models must write null for every arg they leave out.
- **PDFs, Pages and pictures look the same on every machine.** A font of the same name on the machine the hub runs on
  could stand in for one the system carries, and a symbol its fonts lack (☑) came from any font there. The carried fonts
  now always come first; the machine's are for scripts none of them has.
- **PowerPoint files**: the footer, slide number and logo show on slides with a background picture, a split picture or a
  background of their own (in that slide's colors); the text starts under a title that wraps; links are in the accent
  color; a quote isn't dimmed; charts have larger labels; callouts take less room. Links in an accent panel can be read
  (in PDF, PNG and HTML too).
- **PowerPoint files use fonts every Office has**, on Windows and Mac: Arial, Georgia, Trebuchet MS, Arial Narrow and
  Consolas for the deck's Inter, Lora, Nunito, Barlow Condensed and DejaVu Sans Mono, in the theme, charts and tables too.
  They named the deck's own fonts, which most computers don't have. Text is measured in those fonts: what follows a table
  no longer covers its last rows, long titles keep their room, and a slide that fits in the deck's font and not in
  Office's has its text a little smaller. A big number in a serif deck is in Times New Roman, whose digits all stand on
  the line. Imported again, such a file has the deck's own fonts back. PDF, PNG and HTML
  keep theirs.
- **A system that names a decision, speech, picture or embedding model gets that model**: named as the hub lists it, with
  its provider, the call failed ("does not exist"); only the model set for the role worked.
- **Excel files**: columns and rows are as wide and tall as in the app (dates showed `########`), and read back from a file
  at their real size; serif and mono cells use their fonts; dashed borders show; a merged cell has its whole border; links
  look like links; the lowest value of an icon rule has its icon.
- **Uploads on the Artifacts page are read.** A system couldn't read a file the hub keeps, so every upload there failed;
  now it can, for the person whose run asks and only what they may read. An upload the hub is too busy for is sent again.
- **A chart whose look sets only some of its parts is drawn**; it showed an error.
- **Charts on the page**: a sheet's charts have their titles, and one on a slide takes the slide's colours and size, where a
  light slide in the dark app had pale labels and a phone showed only its top.
- An email address in angle brackets is a link in a chat and on a slide, where the brackets showed.
- What a fn refuses on a system's page is said in its own words, and a hub picture that didn't arrive is asked for again.
- **Pictures of a sheet** show a number too wide for its column as `###` and cut off a long word at the cell's edge, where
  both ran over the next cell.
- A slide with a picture behind its text is no longer said to have text too pale to read, judged by a colour that isn't there.
- **Conditional formats that compare with text or another cell** (`= "Open"`) work in the app and in pictures of a sheet.

## 0.14.3 (2026-12-23)

A security release: Word, Excel and PDF files people upload are read outside the hub's own process, with maintained
parsers and limits on what reading one may cost, and dependencies are updated for their security fixes. Old `.xls`
workbooks (Excel 97-2003) are no longer read. (0.14.2 was tagged but never published: its changes are part of this
release.)

### Security

- **Word, Excel and PDF files are always read outside the hub's own process**, whatever their size and whether or not
  workers are running: by a free worker, or in a short-lived process of its own with limits on memory and time. A file
  is recognised by its content as well as its name. The fs and web systems read these files the same way.
- **A file that stops the program reading it is remembered** and not read again until it changes, fnloom is updated, or
  an admin chooses **Try again** on Admin › Workers. Reading it says why.
- **Word files and the pictures of scanned PDF pages have limits too**, as Excel files and PDFs already do.
- **Excel files and PDFs are read with maintained parsers.** `xlsx` 0.18.5 (CVE-2023-30533, prototype pollution;
  CVE-2024-22363, a regular expression that can be made to run for minutes; the fixes were never published to npm) and
  `pdf-parse` 1.1.4 (which carries a pdf.js from 2018) are gone from the hub and the fs and web systems. PDFs are read
  with `pdfjs-dist` 6.5; workbooks with a small reader of our own over `fflate` and `numfmt`, which gives the same tables
  and number formats. Text from PDFs keeps the spaces between columns that used to run together.
- **Each document has limits**: what a workbook may unpack to (512 MB), its cells (ten million), a PDF's pages (20,000),
  the text (100 million characters), and two minutes to read it. One past a limit is refused, and reading it says why.
- **Updated for their security fixes**: `vite` 8.3.8 (a development server open to the network could be made to run code),
  `cross-spawn` 7.1.2 (command injection on Windows), `ws` 8.23.4 and `tedious` 20.6.0 (denial of service) and
  `dompurify` 3.5.2 (a way around one of its sanitizing options).
- **Update Node.js too**: run fnloom on Node 22.23.4, 24.22.1 or 26.12.1, or a later version of the same line. Earlier ones
  have a flaw in Node's own Brotli decoder (CVE-2026-111497) that no fnloom release can fix. The desktop app comes with
  its own Node, 24.22.3.

### Added

- For system authors: `FileProcess` (`@fnloom/sdk/server/file-process`) runs a job on one file in a process of its own,
  and `createDocumentRegistry(limits, { apart })` reads documents through it.

### Changed

- **Old `.xls` workbooks (Excel 97-2003) are no longer read.** Reading one says so, and to save it as `.xlsx` or CSV; so do
  a workbook or PDF with a password, `.xlsb`, and a damaged file. (`.xls` files that are really CSV or an HTML table, as many
  programs export, still read.)
- For system authors: `createDocumentRegistry()` from `@fnloom/sdk/server/documents` is the `@aeye/resources` registry with
  these readers; use it instead of `createDefaultResourceRegistry()`.

### Fixes

- The resource browser's loading placeholder for a group is as tall as it was meant to be.

### Development

- `npm run typecheck` (TypeScript 7), `npm run lint` (cached) and `npm test` (what changed) are the quick checks while
  working; `typecheck:stock`, `lint:full` and `test:full` are the full ones (CONTRIBUTING.md).

## 0.14.1 (2026-12-19)

Fixes for data fns on Postgres, chats and agents on Gemini models, and authoring agents that gave up after a few failed
calls.

### Fixes

- **Optional filters on Postgres**: a generated data fn with an optional filter (`… IS NULL OR …`) no longer fails
  on a Postgres store: the parameter is typed, or folded away when it isn't given.
- **Tool calls on Gemini models**: fns with recursive or deeply nested args are offered to Gemini models in a shape
  they accept (recursion only where a definition is guarded, no recursion and a depth of 3 for Gemini's tools), and a
  value the model wrote as JSON text in the wrong option of a union is repaired instead of failing the call.
- **Authoring agents keep their tools after failed calls**: an authoring agent (`make_api`, code, queries, hooks,
  schedules, widgets, inputs) sends up to `FNLOOM_AUTHORING_TOOL_ERRORS` (default 8) calls whose args don't parse or
  whose tool throws back to the model with what was wrong. It was 2 for the whole run, so a model that wrote a draft's
  args wrong twice and then hit one more error answered in words and nothing was saved ("stopped in the … stage
  without saving"). An agent can set its own with `toolErrors`.
- Testing: `realModel.it(name, body, timeout, { models, schemas })` runs a live test on its own models, with schema
  rules in place of the defaults for any of them (`OpenRouterOptions.schemas`). The `make_api` live test answers the
  fake service's host lookup itself (it failed every time adding the service, on any model).

### Dependencies

- `@aeye/*` 0.18.1.

## 0.14.0 (2026-12-18)

Plans you can research, watch live and approve, approvals you can change before they run (with systems' own cards),
chats that call any fn by name, decks, sheets and charts with a look of their own, a Stop on every running call, chats
that never hang on a quiet model, and a Files page.

### Plans and the plan agent

- **Planning is first class in a chat**: ask the assistant to plan, think through or design something and it makes a
  plan right away (`hub/plan` is in every chat's tools; a new hub item, **Planning**, says when to plan, how you answer
  it, and how research and approving work). Its card has **Open** and **Research**. Once a plan goes to the
  background the chat hands it over and ends its turn instead of checking on it.
- **Renamed:** the plan fns dropped `ctx_`: `hub/ctx_plan` is now `hub/plan`, and `hub/ctx_plan_get`, `_expand`,
  `_research`, `_approve` and `_knob` are `hub/plan_get`, `hub/plan_expand`, `hub/plan_research`, `hub/plan_approve`
  and `hub/plan_knob`. No aliases: the data step `store.fn-names` renames them in stored runs, chat messages, sessions,
  policies, approvals and item switches on the first start.
- **Research a plan**: the plan agent reads with the systems you choose (the web, one machine's files, any system's
  read fns), searches the context you choose, and stages what the plan needs and your context lacks, each piece citing
  its source, into a group you pick. Its card asks first and lets you change what it reads, where it stages, the model
  and its limits; it only reads. `hub/plan` takes `research` to plan and research in one go. Admins set the plan
  agent's instructions, model, steps and limits on its page (each change a new version), and Models has a **Plan
  agent** role. Web text it stages is fenced as untrusted wherever a model reads it.
- **Approve what a plan found**: a plan's **Staged context** tab lists what its research staged (new, updates,
  conflicts, duplicates) beside the item each matched, with quotes from its sources; keep the old, use the new or keep
  both, then approve (with **Undo**). Stale items are checked again first. Approving answers the questions the new
  context answers and writes the plan's summary item; the **Context** tab searches within the plan
  (`hub/ctx_search { plan }`). Staged context (status `staged`, origin `plan`) stays out of every search, chat and
  Review until then.
- **Change a plan's questions in place**: each open question's **Change** menu adds options, condenses, breaks it up,
  uses simpler words, researches just it, parks it, or recommends with reasons, with **Undo**. Under each question: why
  it matters, what follows, each option's pros and cons, pictures, files, links and a before/after slider.
- **Watch the plan** and **Watch the agent**: a plan being written opens in the plan viewer live (`hub/plan_get` with
  `live: true`), and a plan's research or any subagent opens its own chat live. Plan cards always show on their own.
- **Pick the plan model**: New plan and Plan deeper take a model of your own (`model` on `hub/plan` and
  `hub/plan_expand`), else the Plan role's. Admin › Models › Roles says when each role is called, and roles with no
  model stand out.

### Approvals

- **Change a call before you approve it**: an approval card has **Edit**, which opens the call's args in a form; the
  changed call is checked again as a new one (its args, the sensitive files it touches, the rules, what it would do)
  and the chat, the run's page and the agent all see what you changed. A fn opts out with `editable: false` (installs
  do) or locks some args with `editable: { lock }`.
- **Custom approval cards**: a system draws its own (`client({ approvals })`) and lets you change the call its way; fs
  shows a file edit or write as a diff whose new text you can change. The same card shows wherever the call waits:
  the chat's tray, a phone's Dense sheet, a run's details, the inbox, the run's page, the runs browser, an A/B compare
  column and a system page.

### Chat

- **A chat calls a fn by its name without loading it first** (dynamic tool calling, `@aeye/*` 0.18): a fn the model
  read about in a search result, a card or a guide is checked exactly as `hub/fns_load` would, added to the chat's
  tools within the agent's `maxTools` (or run this step only), and runs like any other call, with the same policies,
  approvals and card. A fn the model may not have still reads as not found; one blocked now says what blocks it.
- **Loaded fns stay within the agent's room**: loads take out the fns loaded longest ago (`<dropped_fns>`,
  `LoadFnsResult.dropped`) or refuse with `tools-full`, so a fn just loaded always reaches the model. A call to a fn
  the step didn't offer says so plainly on its card.
- **A quiet model no longer hangs a chat**: a model call that streams nothing for the first-answer wait, or goes quiet
  after it started, is stopped and the step tried once more; a second quiet try ends the answer saying so. While a
  call waits, the chat says on what ("Waiting for the model to answer (30 s)", "Waiting for a free model slot"). Admins
  set the waits in **Settings › Hub › Waiting on models** (`modelWait`; defaults from `FNLOOM_MODEL_FIRST_TOKEN_WAIT`,
  `FNLOOM_MODEL_STREAM_GAP`, `FNLOOM_MODEL_STALL_RETRIES` and `FNLOOM_MODEL_WAIT_NOTE`).
- **Wait for these**: a switch on the chat's **Background** strip holds your next message (no model is called; it
  survives closing the tab) until the calls running in the background have ended, with **Send now** and **Cancel**
  (`send` takes `waitFor`; a new `hold` endpoint). `hub/run_wait` now waits for a background run to end, and the hub
  stops an answer that polls a running run over and over.
- A run you start in a chat (a plan, Plan deeper, Run again, a widget or page, a `!` run) waits for you, and never
  calls the agent on its own.
- "Systems changed" says only what changed, in plain words ("fs: github turned off in this chat"), and never shows
  empty; an fs instance reconnecting after a hub restart no longer reports its folders gone and back.
- A read file's text is highlighted in its language, a grep card shows matches by file, a long bash command opens in
  full, an edit's card names its file once with **Open in files**, and on phones a Dense answer opens its calls in a
  bottom sheet. The words after an arg-less `/command` are sent, and a sent message no longer shows twice.

### Runs and data

- **Stop a call where it shows**: a running call has its own **Stop** (and **Pause** / **Resume** when its fn can
  pause) in its details, an opened card, a phone's Dense sheet, a background chip's menu, its run page and the runs
  browser. Stop says first what else it stops, then **Stopped by you**; the run keeps who stopped it (`Run.stopped`).
  Only the run's person or an admin may (`runControls`, `controlRun`).
- **Every way to see a call**: a run's details offer **Card**, **Form**, **Viewer** and **Source** for its args and
  result, and an approval card's args switch between Fields, Form, Viewer and Source, remembered for each place. Asked
  and Returned sit above their values, full width, on a phone.
- **One data viewer** for JSON anywhere in the app (runs, model calls, transcripts, attachments, events, declarations,
  a hook's test args, a schedule's args): a tree, long text folded, links, dates and ids that read as such, arrays of
  like objects as a table, search, copy a value or its path, big data a page at a time. Pages get it as
  `components.DataView`.

### Artifacts and charts

- **Decks get their own look**: `artifacts/deck_style` (eight themes, and an accent, background, text colour, fonts
  and scale over one; the check warns about low contrast) and `artifacts/deck_brand` (a footer, slide numbers and a
  logo on every slide, as real slide masters in PowerPoint). Slides take their own background, text colour and
  alignment, Marp-style picture placement, callouts, filled panels, table looks and five more layouts (three-column,
  comparison, big-number, agenda, title-image). It all draws in PDF and PNG slides, PowerPoint, HTML and the app's
  slide view. Lora, Nunito and Barlow Condensed are bundled (OFL). A chart over a sheet range exports to PowerPoint as
  an editable chart. PowerPoint files follow the schema strictly.
- **Sheets look finished**: `sheet_format` (number presets, fonts, alignment, indents, borders, row heights),
  `sheet_layout` (merges, hidden rows and columns, gridlines, tab colour, frozen panes, protection with editable
  ranges), `sheet_rule` (conditional formatting: colour scales, data bars, icon sets and highlight rules),
  `sheet_table_style`, `sheet_validate` (dropdowns, number and date limits) and `sheet_annotate` (notes and links). All
  of it goes into the XLSX and comes back on import, moves with inserts, deletes and sorts, and draws in the grid and
  the range's picture.
- **Sheet charts in more types and their own colours**: `artifacts/sheet_chart` adds 100% stacked, stacked sideways,
  labelled bars, smooth lines, waterfalls, paretos, bars with a line and radars, and takes a look (`colors`, `legend`,
  `axis`, `labels`). The look is the widgets system's `ChartOptions`, now on every chart family in the app and in
  pictures drawn on the server; `widgets/make_widget` sets it when asked ("in our brand colours, legend on top, in
  dollars"), and `chartLook(visual)` says what a chart resolves to.

### Files, context and systems

- **Files page**: browse the files on your machines from Files in the main menu (the fs system), and open one to read
  it; a file an agent edited, wrote or read opens there with the changed lines marked.
- **Context sources and groups**: fs folders are a context source (pick an instance and several folders; fs watches
  them for live syncs). A manager turns a context group off (kept, but out of every search and chat) and back on; an
  admin removes a group with everything in it after a dry run that says what goes. Adding a source picks instances
  and folders from cards.
- **Turn an instance off**: an admin turns any system instance off for the whole hub: its process stops, its link is
  refused, no call routes to it and no chat or context source lists it, across restarts, until it is on again
  (`switchInstance`).
- **Marketplace**: Install a system and Browse systems list what you don't have yet first, with **Updates** (a count
  on its corner), **Installed** and **All**; an installed system's newer version says **Update (vX → vY)**.
- Model pickers and searches leave deprecated models out unless you ask (**Show deprecated**), and mark a chosen one.
- A system whose new contract adds the events grant no longer has its emits refused while the change waits for review.

### Models and sign-in

- **Use your ChatGPT plan**: sign in with ChatGPT in Settings › Account, and your chats, scheduled runs and background
  work can use OpenAI's models on your own plan. Only you see its models.
- `@aeye` 0.17: recordings go to a model in their real audio format, and Amazon Bedrock transcribes recordings and
  live speech; Bedrock settings a model refuses are dropped and the call tried again.
- **Signed in on load** (`@ayepi` 0.11): the web app refreshes an expired access token before its socket connects, and
  a socket refused for its sign-in signs in again and sends its waiting calls, so opening the app after a while no
  longer says "Can't reach the hub" until Retry.

### Fixes

- A system with a store that runs from a folder with no `node_modules` above it starts again: the hub links its own
  SQLite drivers for it.
- On a Postgres store, removing a source file (or a source) no longer fails, and the hub's owner is read as the hub.
- Overlays stack in the order they opened: a dialog from a sheet shows on top.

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
