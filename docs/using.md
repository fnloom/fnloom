# First steps with fnloom

Once `fnloom start` is running and you have signed in as the admin (see [Installing and running it](install.md)), these
are the first things most people do. Every page named here is in the app's side bar; **Admin** pages are for admins.
Everything the hub keeps is in its data folder, `~/.fnloom` (or the `~/.harness` a version before 0.8.0 made, which an
existing hub keeps using).

## The Setup guide and the tours

**Guides**, in the menu under your name at the foot of the sidebar (on a phone, open the menu first), holds the
**Setup guide** and a tour of each part of the app. On a brand-new hub the Setup guide opens by itself for an admin,
once: the first time the app shows after they sign in, while no model provider is set up and no system is installed
beyond the ones every hub starts with, and they haven't touched the guide yet. Anyone else, and an admin of a hub that's
already set up, gets a card on the chat's start page instead (**Start the guide** or **Not now**); **Settings ›
Account** links to it too, and it can be run again at any time.

The Setup guide goes one step at a time: **Welcome** (what the hub, systems, fns, chats and context are), **Systems**
(the recommended ones from the marketplace, ticked to start: **Check selected** downloads and checks each one and shows
what it can do, **Install checked** installs them, and each shows where it is: checking, installing, connecting, going
live, live; fnloom's own systems, published by fnloom as a verified publisher, go live right there as soon as they
connect, their config pages ready, while a system from anyone else waits for your review on its page), **Models**,
**Search by meaning** (EmbeddingGemma with Ollama on this machine, or a provider's embedding model; a hub on a server
with no computer of yours paired to it offers only a provider's), **Context**, **Fns**, **Connections**, **Where everything lives** (a map of the sidebar,
Admin and Settings) and **Try it** (first chats, opened with the message written for you). Each step says what the part
is and how it fits, shows where your hub stands now, and offers the action there or **Take me there**, which opens the
page that does it with a chip on it leading back. A step is **Done** when the hub shows it set up (a model answers,
search finds by meaning, a source or memory of yours exists), not because it was clicked; only Welcome, Fns and the
map are marked done by hand. Steps can be skipped, and say **Needs attention** when something is set up but not
working (a system waiting for its config or review). For people who aren't admins, the steps only an admin can take
say where they stand and that their admin sets them up.

Each **tour** walks over the real pages and rings each piece it talks about: **People and permissions**, **Budgets and
spending**, **Approvals and rules**, **Context and owners**, **Systems and the marketplace**, **Notifications**, **Hub
MCP and Claude Code**, **Models and roles** and **Data and privacy**. **Back**, **Next** and the × (or Escape) move
through it; the page stays usable while it runs. A part fnloom Pro or Enterprise adds shows as locked, with what
unlocks it. The **ⓘ** in the header of Budgets, Policies, People, Chat settings, Systems, Browse systems, Models, Hub
MCP, the Vault, Context and the Inbox starts that page's tour. Admin-only tours are listed for admins only. Your steps
marked done or skipped, how far each tour got and whether you put the card away are kept with your account, on every
device.

## Connect a model

**Admin › Models › Add provider.** Pick OpenAI, Anthropic (Claude) or Google (Gemini) and paste its API key, or pick
OpenRouter (one key, hundreds of models), an OpenAI-compatible server (OpenAI with a base URL), Amazon Bedrock, or a
local Ollama. If you set `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY` or `OPENROUTER_API_KEY` before the
first start, that provider is already there. Each chat can then use a different model.

Some providers also list a cheaper copy of a model that only works in bulk batches (OpenRouter's `:batch` models).
Those never show in a model list or picker and are never picked for a chat or a job; a chat that names one is refused
with the model to use instead.

**Test** checks the details before you save them: it asks the provider for its models and says how many it can see,
or what is wrong in plain words (the key was refused, the login has no access, the region is wrong, Ollama isn't
running). Nothing is stored until you save. Asking the chat to test a provider runs without an approval, since it only
reads; it is still for admins only.

**Edit** on a provider's row changes it later: its region, base URL, inference profile prefix or zero data retention
switch start as saved, and its key fields start blank, showing the saved key's last four characters. Leave a key blank
to keep the saved one, for Save and for Test alike; the saved key is used on the hub and never sent to the browser.
Switching Bedrock to another way of signing in needs that sign-in's keys.

**Amazon Bedrock** starts on *This machine's AWS login*: the hub uses whatever AWS login the computer it runs on
already has (an `aws sso login` or `aws configure` sign-in, the `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` env
vars, or the machine's own role on AWS), so you type only the region and no keys are stored. `AWS_PROFILE` in the
hub's environment picks a named profile. Access keys or a Bedrock API key work too; pick them under *Sign in with*.

**Your ChatGPT plan.** Settings › Account › **Continue with ChatGPT** lets your chats use OpenAI's models on your own
ChatGPT Plus or Pro plan instead of paying per token. Sign in on the ChatGPT page that opens and allow fnloom to use your
plan. When fnloom runs on another computer, that page ends on an address that can't load: copy it and paste it into
Settings. The plan's models then show in your model picker as *Your ChatGPT plan*, for you alone.

- It is used only where you pick one of its models: never by the hub's own choice, a role or someone else's chat.
  Scheduled and background work on such a model spends your plan too.
- It covers chat. Search by meaning, pictures, dictation and speech still need a provider of the hub's.
- Nothing is charged per token, so spend limits don't see it; token and call limits do. When the plan, or the share of
  it you gave fnloom, is used up, the chat says so and stops; it doesn't move to a model that costs money. **Manage
  usage** opens ChatGPT's own page for both.
- It can't keep zero data retention, so its calls are refused while the hub requires that.
- The sign-in is kept encrypted on your hub and renewed by itself. **Disconnect** ends it here and at ChatGPT.

**Require zero data retention** (Admin › Models › Providers) makes every model call keep nothing at its provider:
only models that can are picked or offered (the others show greyed out, with why), calls to any other are refused,
and the admins get an inbox item listing every model in use that can't, with a link to change each. OpenRouter routes
to its zero-data-retention endpoints by itself; OpenAI, Anthropic and Amazon Bedrock keep nothing only for an account
with their arrangement, which you switch on when adding the provider; Google's Gemini API offers none.

**Models › Models** lists every model your providers offer, 50 at a time (**Show more** for the next): search by
name, id or what a model can do, and filter by provider, ability (tools, vision, reasoning, embedding, hearing…), price
band, price, context size, **In the chat's picker** (the models people can pick in the chat: ones that chat, serve live
calls and that zero data retention doesn't rule out; a deprecated one is still there, with its chip), whether a role
uses it, or deprecated; sort by any of them. The search is kept in the address (`can:vision context>=128000
sort:-context`, `inPicker:yes`). **Model limits** has its own search, a
**Changed here** choice and **Show more**.

**Roles** says, for each role, what it powers; its editor adds what you get with a model there, what happens without
one (most borrow another role's model), and a good pick.

**The model list stays up to date by itself.** Once a day, at a time between 4 and 7am Eastern picked for your hub,
the hub fetches the newest model list from fnloom.com: new models, prices, context sizes and limits, read from the
providers every night. When it starts, it fetches the list if the last update was over a day ago. Each list is signed,
and the hub checks the signature before using it. It is merged over the list fnloom came with, and the newer of the
two wins. Your own settings stay as they are: model limits, roles, categories, and models your providers list
themselves, such as Ollama's. **Admin › Models › Models** shows when the list was last updated. It warns you when
fnloom.com couldn't be reached, and the hub keeps using the list it has. **Sync now** fetches the list straight away.
The switch below it turns the daily update off, and `FNLOOM_MODELS_SYNC=off` in the hub's environment turns it off for
good.

A model its provider no longer lists isn't removed, so a role or chat that uses it keeps working while the provider
still serves it. It is marked **Deprecated** everywhere models are shown: the model pickers, Admin › Models and the
role settings. When a role uses one, the roles list says so; when a chat uses one, its model chip in the composer turns
to a warning. Pick another model before it stops working. The mark goes away if the provider lists the model again.

## Search by meaning

Search, suggestions, memory recall and plans find things by what they mean (not only by their words) once an
embedding model is chosen: **Admin › Models › Roles › Search meaning**. Pick one model for what is stored and one for
searches (usually the same). The list shows every embedding model connected now: a provider's (OpenAI's
`text-embedding-3-small`, Gemini's, OpenRouter's, any whose vector size is known) and Ollama models you offer
(EmbeddingGemma, which local search sets up, is the default); the ones that can't be used say why. Changing the model for what is stored embeds everything again
in the background, with progress in the dialog; search keeps using the current model until that is done, and the old
vectors are dropped afterwards.

**Local search, free and private.** The same dialog's *Local search with Ollama* sets it up on this machine: **Add the
Ollama system**, **Approve** it once it connects, then *Continue on the Ollama page*, whose **Set up local search**
installs Ollama, starts it, pulls EmbeddingGemma and chooses it, each step waiting for your approval on the page. If
several Ollama instances serve the same model, the hub spreads the work over them, and the dialog shows how each is
doing.

## Chat

Open **Chat** and ask for something in plain words. While it works, each fn it calls shows as a card with its live
status and progress; changes that need your yes appear as approval cards, in the chat and in your **Inbox** (which also
holds notifications). Every answer shows what it cost.

When a model call fails for a passing reason (the provider is rate limiting or overloaded, the stream dropped, a
provider error), the chat waits and tries the same step again, saying so under the answer ("Rate limited (429): trying
again in 12s"); it tries up to `FNLOOM_LLM_STEP_RETRIES` times, waiting what the provider asks or
`FNLOOM_LLM_RETRY_WAIT` and longer each time. A retry never uses up a step. A request the provider refuses is not sent
again as it was. In the run tree each step is one model call: "attempts: 3 (2 failed)", why each try failed or what
stopped it (the person, a newer message, a limit), the provider's own words, and what every try was billed together.
The tree's summary counts the retries.

**A model that goes quiet** is not waited on forever. A call that sends nothing at all (no word, no reasoning) for two
minutes after it went out, or stops sending for two minutes part way, is stopped as timed out and the step is tried
once more, the chat saying so ("The model didn't answer in 2 min: trying again in 2s"); if that try goes quiet too, the
answer stops with "The model didn't answer in 2 min, so the hub stopped waiting. Try again, or pick another model for
this chat." Meanwhile the line under the answer (and the Dense line) says what it waits on instead of only "Working…":
"Waiting for the model to answer (30 s)", "The model has gone quiet (40 s)", or, when every model call slot is busy,
"Waiting for a free model slot (4 of 4 in use, 20 s)". A model on a GPU worker that is starting waits that out first.
Admins set the waits in **Settings › Hub › Waiting on models**: seconds before a first answer, seconds an answer may
stop part way, how many more tries, and when the chat says what it waits on; 0 turns a wait off, and a blank field uses
the hub's default (`FNLOOM_MODEL_FIRST_TOKEN_WAIT`, `FNLOOM_MODEL_STREAM_GAP`, `FNLOOM_MODEL_STALL_RETRIES`,
`FNLOOM_MODEL_WAIT_NOTE`).

The line under a working answer says what its calls are doing now. A call that failed and was tried again (the agent
fixed its args, or ran it once more) leaves the line as soon as the next try starts; its row in the chat keeps the
failure. A call that failed for good shows on the line for a moment, then only on its row.

**Coming back to a chat** shows it as the hub has it now. Opening a chat (from the Inbox, a notification or the list)
and returning to the page after it was hidden for a moment (a locked phone, another tab or app) read the chat again
and listen for its updates again, so a call approved in the Inbox, or an answer that finished while you were away, is
never shown still waiting. When the hub can't be reached, a small chip floats over the page after a few seconds
("Offline. Reconnecting…", or "Connection unstable" when it keeps dropping) and "Back online" shows briefly once it is
back; tap it or its X to close it. A drop of a moment, or one while the page was hidden, shows nothing. **Settings ›
Appearance › Show connection status** chooses Always, Only when offline for a while (the default), or Never, per device.

### Which model answers

The chat says which model it uses, by the model's name from the hub's model list (hover for its id):

- **The status bar** shows the model the next message will use: "Model: Claude Sonnet 5.5". When the model is chosen
  for each call (automatic selection, or a router model such as `openrouter/auto`, the hub's default when no one has
  picked a model), it says so and what it came to last time: "Model: Auto → Nemotron 3.5 Super VL (free)". Hover it
  for the id and where the choice comes from (this chat, its agent, the hub's Chat model role or its default); click
  it to pick another model. When the row is short of room its other words give way to icons first; a phone's row,
  already full, leaves the model to the answers' tags.
- **Each answer** has a small tag beside its time naming the models that wrote it. A turn that used several (a model
  switch, a retry on another model, subagents) lists them all ("Claude Sonnet 5.5 · subagent: GPT-5 mini"); hover it
  for each model's id, its calls and how many failed.
- **The run tree, an answer's details, an LLM call and a transcript** name each model call's model the same way, a
  router's pick as "Auto → …". **A subagent's card** says which model its agent used.

**Settings › Hub › Show people which model a chat uses** (admins) decides who sees model names: **Everyone** (the
default), **Everyone except chosen people and groups**, or **Admins only**. Admins always see them. The hub enforces it:
someone it hides model names from gets them blank from everything they can ask (the status bar, answers' tags, the run
tree, run details, LLM calls, model calls, transcripts and subagent cards), and can't search or sort model calls by
model.

### How the chat looks

Fn calls in a row fold into one line ("3 fn calls, 1 failed") that you open to see each call; any of them, failed
calls or not, closes again from its line. Diffs, previews and tables a fn adds close from their header too, and a
closed diff still says which file changed and how many lines (+5 −0). What you open or close is remembered for that
kind of card, in every chat and on every device you sign in on. While an answer is still coming in, what it has
already drawn stays where it is.

**Detail** (chat settings › Look & detail, or Settings › Appearance) says how much of each answer's work you see, in
every chat and on every device:

| Detail | Fn calls | Reasoning |
|---|---|---|
| Detailed with reasoning | every call on its own row | shown where it happened |
| Detailed | every call on its own row | left out |
| Grouped with reasoning (the default) | calls in a row fold into one section | shown |
| Grouped | calls in a row fold into one section | left out |
| Dense | one line per answer | in the line's opened view |

**Dense** draws each answer as one line and then its words: the line sums up what the answer did ("Searched 3 files,
edited 2 files and ran command") and names the latest fn with its live status. While the answer comes in the line
changes in place, never its size, so nothing below it moves. Tap it to see the work (grouped, with reasoning); an
answer you opened stays open on that device. A call waiting for your approval or answer still shows its card.

**Stop, pause or resume one call** wherever it shows while it is going: its details (the panel beside the chat, or
the sheet on a phone), an opened card, a background chip's **⋯** menu, its run page and the runs browser (a row's
stop button, and the opened run). Before you press, Stop says what it also stops (the calls still going under it,
subagents among them), and Pause what keeps going (calls it already started finish); Pause shows only for fns that can
pause (agents, saved llm fns, fns with a resume point). Stop reads **Stopping…** until the call has stopped, then
**Stopped by you**; a call someone else stopped says so. Only the person who started it, or an admin, can stop or pause
it (the hub checks); anyone else it's shared with sees why not. The composer's Stop still stops the whole turn.

**Calls in the background** keep running while you chat: they sit in the **Background** strip above the message box,
and when one finishes its result comes back to the assistant by itself, which tells you what came of it. The assistant
says what is still running and ends its answer rather than checking on it again and again (the hub tells it to stop
after a few checks of the same running call). To make your next message wait for them, turn on **Wait for these** at
the end of the strip (it reads **Next message waits**) and send: the message shows in the chat marked **Waiting**, a
bar above the message box says how many calls it still waits for, and nothing is asked of the AI until they have all
finished (a failed or stopped call counts as finished; the assistant reads how each ended before your message). The
hub holds it, so closing the tab doesn't lose it. **Send now** on the bar sends it without waiting any longer, and so
does sending another message without the switch; **Cancel** calls it off, and it is marked **Not sent** (the AI never
reads it). The switch is for one message; another held message joins the one already waiting.

The older **Group fn calls** and **Hide reasoning** switches became Detail: if you had changed either, you start at the
level they amounted to (both off: Detailed with reasoning; grouping off and reasoning hidden: Detailed; and so on).
**Show diffs** sits beside Detail: open, collapsed (the default: the file and its +/− counts, opened with a tap), or
summary only (one line per change).

### Chat settings

A chat's settings come in sections you open and close with a tap: **Look & detail**, **Model & reasoning**, **Agent &
instructions**, **Systems & instances**, **Limits & cost**, **Compaction** and **Sharing**. Which are open is remembered
for you, on every device.

- **Reasoning effort** (Off, Low, Medium, High, or the model's default) asks a model that reasons to think less or more
  before it answers; **Keep reasoning between turns** says whether its earlier turns' reasoning goes back to it, where its
  provider supports that. A model that doesn't reason ignores both.
- **Instructions for this chat** don't replace the agent's own system prompt. They go to the model with your next
  message, in a hidden block, and again whenever you change them (or after the chat is compacted), so the agent's system
  prompt, and the provider's cache of it, stays the same.

**What went into a message.** A message of yours that carried something hidden to the model shows **+N hidden** under
it: tap it to see each part as the model read it (the chat's instructions, settings you changed, citations going on or
off, your local time, what was loaded for you, systems that came or went).

**Change lines.** When you change something in chat settings that changes what the model gets (the model, reasoning,
agent, chat mode, instructions, context, citations, systems), a small line marks the place in the chat ("Switched model
to …", "Changed the chat's instructions"). Tap it to see each change, old → new, and a text's changed lines. The model
is told the same with your next message. Changes the agent makes itself, or that the hub makes, leave no line.

**Set by your admin.** An admin can give any chat setting a default, lock it, or hide it, for everyone or for some
people or groups (**Admin › Rules › Chat settings**). A locked setting still shows, with "Set by your admin" under it,
and can't be changed (the hub refuses it, from the app or a fn); a hidden one isn't shown. A new chat starts with the
admin's defaults. Everyone's rules apply first, then a group's, then a person's own.

### Your chats

The chat list's toolbar holds **New chat**, the search box (it says how many chats are listed) and one menu that sorts
the list and switches to your archived chats. On a wide screen the button at its end hides the list so the chat takes
its room; the **Chats** button in the chat's header brings it back.

To keep chats apart, open a chat's **⋯** menu and choose **Move to folder**: pick a folder you have or name a new one.
Folders show at the top of the list, each folding to its name; a folder goes away when its last chat leaves it.
Search with `folder:Work` to list one folder's chats.

**Delete** in the **⋯** menu (the chat's owner only) removes the chat for everyone it was shared with, and with it
everything that holds its words: its messages, the prompts and answers of its model calls, its fn calls (their args and
results), its summaries of older messages, the context searches it made and the chats of the subagents it started. What
it cost stays in the cost figures and budgets. A call that is still running and can't be stopped keeps what it needs
until it ends; the hub removes the rest within the hour after.

### Export and import chats

To keep or share a chat, open its **⋯** menu and choose **Export chat…**:

- **Markdown** is the conversation to read: each message under who wrote it and when (in UTC), with the files it held,
  the fns it used and its cites listed under it. What the chat hides (what the hub told the model, reasoning) stays out.
- **JSON** is the whole chat, everything it shows: every message with all its parts, every fn card with its args,
  result, status, cost and timing, approvals as they ended, the model calls behind each answer (the run tree and Details
  views), subagents' chats, the people in it and what it cost. Import it, on this hub or another, and it is the same chat.
- **Include attached files** downloads a zip instead: the chat as Markdown and JSON, with its files beside them, which
  the Markdown links to. Use the zip to move a chat to another hub with its pictures and files.

Anyone a chat is shared with can export it too. An agent can do the same with `hub/chat_export` (for example, "export
this chat as Markdown and save it to my notes folder").

**Settings › Account › Your chats** exports every chat of your own (archived ones too) as one zip, with or without their
files. A file whose bytes are gone from the hub is named in the zip's `missing-files.txt`.

The same card imports your history from ChatGPT or Claude. Ask for your data export there (ChatGPT: Settings › Data
controls › Export data; Claude: Settings › Privacy › Export data), then choose the zip they email you, or the
`conversations.json` in it; a fnloom chat's JSON export works too. Each conversation becomes a chat of yours:

- in a folder (**From ChatGPT**, **From Claude** or **Imported**, or the one you name), archived unless you turn
  **Archive them** off, so your chat list stays yours; open them under **Archived**;
- with its own dates, a first line saying where it came from, your messages as yours and the answers as the chat
  agent's; ChatGPT's edited-away branches, tool calls and hidden messages are left out, and the model's thinking is
  kept as reasoning;
- ready to carry on: choose **Restore** in an archived one's **⋯** menu (an archived chat takes no messages), then send
  a message; the agent reads the conversation so far (compacting a long one first), and `hub/chat_search` finds its
  earlier messages by words and meaning.

A fnloom chat's JSON (or its zip, or the zip of every chat) imports as the same chat, on this hub or another:

- it looks the same: the same messages, times, reasoning, fn cards (status, args, results, costs, timing), approvals as
  they ended, subagents' chats, run tree, Details and Detail levels, tables and widgets;
- it is history only: nothing runs again and nothing is charged. Its cost shows as it was (the chat's cost line and each
  card), but it isn't this hub's spend, so budgets and Admin › Spending leave it out. A call still running or an
  approval still waiting when it was exported shows as cancelled or expired, and no fn of it can be undone;
- your messages are yours; everyone else's show under their name, and the chat isn't shared with anyone. A fn, system
  or agent this hub doesn't have still shows its cards as they were (a widget a missing system draws shows its plain
  result instead); the chat goes on with its own agent if this hub has it, else the chat agent;
- its files come from the zip; a JSON file alone brings only the files this hub already has (a file it can't get shows
  by its name and size).

An export from a newer fnloom is refused, saying so: update the hub, then import it again. An older JSON export
(format 1, before chats exported their history) imports as its conversation only.

Files the conversations held aren't in those exports, so they're named in the message instead (`[Attached: report.pdf]`);
the text of a file attached in Claude is kept in its message, up to 20,000 characters. Importing the same export again,
or a newer one, skips the conversations already imported. Importing calls no model: nothing is spent, and no memories are
proposed from imported chats.

### Branch from here

To try something else without losing what a chat already has, hover an answer and choose **Branch from here**. You get
a new chat of your own with everything up to and including that answer: the messages, what the agent remembers and
had loaded, and the chat's settings. The chat you branched from stays exactly as it was, and the new one says at its
top which chat it came from, with a link back to the answer.

Editing an earlier message or pressing **Retry** offers the same: **Edit in a new branch** (or **Retry in a new
branch**) sends your edit, or your message again, in a new chat with everything before it, instead of undoing the later
turns here. Undoing a turn in a branch takes it out of the branch's conversation only; what its fns did stays done.

A branch is yours, even of a chat someone shared with you to send in; people it is shared with only to read can't
branch it. It isn't shared with anyone until you share it, and it keeps the cards of the answers it copied, also if the
chat it came from is deleted or no longer shared with you later. Only those cards: the branch never shows you anything
else of the chat it came from. The session state systems keep for a chat is copied as it is now.

### Dictate

Tap the **mic** in the message box and speak; tap the tick to stop (or the cross to throw it away). What you said goes
into your draft, to read over before you send it.

Out of the box the mic uses your browser's own speech recognition: nothing is recorded or sent to a model, and the words
appear in a strip above the message box while you speak. A browser without speech recognition (Firefox, for one) shows
no mic until an admin picks a dictation model.

An admin can pick a model instead under **Admin › Models › Roles › Dictation** (only models that can hear audio are
offered, and while zero data retention is required, only those that keep nothing). The roles list says how its text comes
back:

- **Streams live** (OpenAI's `gpt-live-transcribe`, `gpt-realtime-whisper`; `gpt-4o-transcribe` and
  `gpt-4o-mini-transcribe` after each pause): your voice goes to the model while you speak and the text appears as it
  hears it; stopping finalises it.
- **Streams its text once the recording ends** (`gpt-transcribe`): your voice still goes to the hub while you speak, so
  the model starts the moment you stop, and the text streams back.
- **In one piece**: the recording is uploaded when you stop and its text comes back whole.

Each dictation is one model call (purpose `dictation`) with its cost, under the same budgets and privacy rules as every
other call.

### Suggested replies

With **chat suggestions** on, each time the agent finishes an answer a model offers a few short messages you might send
next, written as you would write them:

- **One suggestion** is the message box's placeholder. Press **Enter** on the empty box to send it, or **Tab** to put
  it in the box and change it first. On a phone, tap **Send** on the empty box.
- **Several** show as buttons under the answer. Tap or click one to send it as your message; whatever you were typing
  stays in the box.

They go away once you send anything, and they come back if you reload the chat before you do. None are offered after an
answer that failed or that you stopped, or in a chat shared with other people (sharing a chat clears them).

An admin turns them on in **Settings › Hub › Chat suggestions**: whether they are offered, at most how many per answer
(0 offers none; the model may offer fewer, or none) and how many characters of the end of the conversation the model
reads (4096 unless changed, at most 32768). It reads only the words of your messages and the answers, never what fns were called with
or returned. The model is the **Chat suggestions** role under **Admin › Models › Roles**; until one is set it uses the
Chat model, so a small, fast model there saves time and money. The model is asked after the answer is done, so it never
holds the answer up, and waits behind other work. Each time it is one model call (purpose `chat_suggest`) that counts toward your spend and budgets,
listed as **Chat suggestions** on the **Hub work** line of **Admin › Models › Budgets**. None are offered once the
answer's limits or your budgets are used up.

### Long chats

When a chat grows past a share of its model's window (80 % unless changed), it is **compacted** the next time you
send a message: the model writes a summary of the conversation so far (goals and your key words, decisions, facts and
values, the fns used and what they found, what is still waiting, your preferences and corrections, and the next step),
and the chat carries on from that summary and the messages since, with one more message asking for a summary of a set
size (by default a tenth of the model's window, between 2,000 and 16,000 tokens).

Each compaction goes the **cheapest way**, by estimate. The hub prices each way it could write the summary and takes the
lowest:

- **The chat's own model, reading its prompt cache:** the same request the chat just sent (instructions, fns and
  messages), with the fns declared but not callable, so the provider's prompt cache reads almost all of it. Only while
  that cache is likely warm: the chat's last answer came from the same model within *Prompt cache lasts* (5 minutes
  unless changed; the hub's default is FNLOOM_PROMPT_CACHE_MINUTES, once FNLOOM_COMPACT_OLD_MINUTES, still read). If
  the provider refuses this request, the next cheapest way writes it. A draft's cost estimate (**Warn before costly
  requests**, under *See what it costs*) counts the cache the same way.
- **The chat's own model without fns:** the fn calls and results written out as text. Nothing is read from a cache.
- **The compaction model** (the **Compaction** role under **Admin › Models › Roles**, when set), the same way.

The estimate for each is *(prompt tokens not cached × input price + cached prompt tokens × cached-input price + summary
size × output price)*, from the model's listed prices. A way that can't be priced comes after those that can. The
compaction's line opens on which way it took and why ("Compacted with *model*: cheapest (est. $0.012 vs $0.041 with no
fns)"), with every estimate.

- **Compact now** in the chat's header menu or its settings compacts at once.
- **A line in the thread** marks each compaction ("Compacted 142k → 6k tokens", or why it couldn't). Open it to read
  the summary; **Undo compaction** puts the full conversation back. Everything above the line stays on screen.
- **Switching to a model with a smaller window** that the chat no longer fits asks first, with the size and the
  estimated cost, then compacts (the cheapest way, as above) and switches.
- **Settings:** the threshold, the summary's size, *Prompt cache lasts (minutes)* (0: never use the cache) and
  **Always use compaction model for compaction** (the compaction model writes every summary, whatever the estimates
  say) live in the chat's settings, in **Settings › Account › Chat compaction** for all your chats, and in
  **Settings › Hub** for the hub's default; a chat's own setting wins over yours, and yours over the hub's.
- **Earlier messages stay searchable.** In a compacted chat the model can search the chat's own earlier messages
  (literal text, a regex, words, meaning, or words and meaning together) and read the messages around a hit.

A compaction is a model call like any other: it shows its cost and counts toward budgets. If a budget refuses it or the
model fails, the chat is left as it was and the line says why, in the chat itself, for an automatic compaction too.

### Subagents

The chat can hand a self-contained piece of work (reading through many files, a careful check, a draft, or one of
several parts of a bigger job) to a **subagent**: a second chat agent that gets only the brief the chat wrote for it,
works in a chat of its own and answers back. It finds and loads fns and context as the chat does, gets suggestions and
your memories for its brief, and acts for you with your permissions, never more:

- **Kept to some fns** when the chat says so (only the file fns, say), and never to a fn the chat itself couldn't use.
- **With its own time and money**, not what the message has left: the chat picks them by the size of the job (by
  default 30 minutes and $2 — `FNLOOM_SUBAGENT_TIME` and `FNLOOM_SUBAGENT_COST`, or what an admin sets — and no step
  limit). There is no ceiling out of the box: a subagent asked for 10 hours gets 10 hours. An admin may set one in
  **Admin › Models › Budgets › Turns and subagents** (24 hours, say); then a limit asked over it is lowered to it and the
  chat is told. The chat gives it a token or model-call limit only when you ask for one; a token limit counts every
  model call's prompt and answer, but however low it is, the subagent always gets its first model call: it never stops
  before it starts, and one that stops at its tokens says so. What it spends still counts toward
  the chat's total and your budgets. When the chat's own message runs out of time first, the subagent keeps working in
  the background and its answer comes back to the chat later.
- **It reports instead of running out**: about a minute before its time ends (or near its last steps or its money) it
  is told to stop and answer with what it found; when its calls are stuck waiting for your approval for a couple of
  minutes it reports back what it needs; and one that stops at a limit still gives back what it found, never nothing.
- **Its approvals come to you** in the chat that started it, like the chat's own.
- **It works in the chat's own state** (the working folder a fn set, say): what it changes there shows in the chat, and
  undoing the chat's message puts it back. When the chat and a subagent change the same thing at once, the later
  change wins, and a change made from what was there before is tried again on top of the other.
- **On its card** in the chat: its limits and what it has used (steps, model calls, spend, time left), live, with
  **+10 min** and **+$1** while it works. One that stopped at a limit says which ("Stopped: subagent time (30 min)")
  with **Continue with more time**; one stopped otherwise has **Continue**. Carrying it on keeps its chat and what it
  found, and its answer goes back to the chat. The chat's agent can carry one on too (`resume`).
- **Open** on its card opens its chat like any chat, live, with a way back to the chat that started it; your chats
  list each one's subagents under it. Write to it while it works (to steer it, answer it, or **Wrap up**): it reads
  your message at its next step. Write to one that stopped and your message carries it on, as **Continue** does (its
  last limits, its answer back to the chat), with your message as what to do next. Stop works as in any chat.
- **In the run tree** its run hangs under the chat's call, with every fn it called. Stopping the chat stops it too.

A subagent can't start subagents of its own unless the chat allows it, and the hub caps how deep they go
(`FNLOOM_SUBAGENT_MAX_DEPTH`, 2). **Admin › Policies** can ask before `hub/subagent` runs, or turn it off.

### Chats talking to chats

Ask a chat what your other chats are doing, or have it tell some of them something. The chat can list the chats you
can see (yours, chats shared with you, your subagents' chats, and your archived chats, marked as archived) and the other
model loops working for you (saved llm fns other runs called, agents started on their own), newest activity first, a
page at a time, each with its status: **running**, **waiting** on you (an approval or a question, and for how long),
**paused**, **stopped** (at a limit, on an error, or by you), **idle** or **done**, and when it was last active, from
now ("3 h ago": its last message or run, not when it was renamed or archived) (`hub/chats_list`). Only chats and
subagents take messages. It can then send one message to one or more of them (`hub/chat_send`), which gets to each as
early as it can:

- **A chat that is working** reads it at its next step, in the turn it is on (no new turn).
- **An idle chat** starts answering it in a new turn, which costs a model call (more when it has been idle a while: its
  cached prompt has lapsed).
- **A stopped subagent** carries on with it as what to do next, and its answer goes back to the chat that started it.

**You are always asked first.** The card lists each chat the agent named: whether it is a subagent, its status, whether
it is archived, when it was last active, and what sending does there (joins its running turn, starts a new turn,
resumes the stopped subagent), each with a tick. Archived chats, and chats idle longer than
`FNLOOM_CHAT_SEND_IDLE_UNTICK` (24 h), start unticked with the reason ("archived", "idle 9 days"). Untick the ones that shouldn't get it and press **Send**; **Deny**
sends to none. A chat the message can't go to is listed with why, without a tick. No chat mode skips this card, **Auto**
and **Full access** included, and auto mode's model never decides it; only **Always** on the card (your own rule for
`hub/chat_send`) lets later sends go without it, to every chat named, except archived chats, which get a message only
when you tick them on a card. An admin's policy that turns `hub/chat_send` off still wins. The agent is told to message
only chats that are running or were active recently and need it, never archived or long-idle chats unless you named
them, never the same thing to many chats, and never a reply that only says thanks.

In the chat it went to, it shows as one quiet row, **Received message from** and the sending chat's name (a link to
it), folded until you open it; the row remembers whether you last left such rows open. That chat's agent reads it as a
message from the other chat, not from you, and answers back the same way when an answer is wanted. The sending chat's
card says **Sent to** and the chats' names, and which you skipped ("Sent to Launch checklist, Budget (skipped Old
notes)"). A message only goes where you may send yourself: never into another person's chat, or one shared with you to
read. Sending is a write, so a chat set to **Read only** can't send. Two chats may send each other at most
`FNLOOM_CHAT_SEND_CHAIN_MAX` messages (6) since you last wrote in either; past that, sending is refused, so two agents
never keep answering each other.

### Notifications from chats

Ask a chat to tell you when something is done ("ping me when the export finishes", "let me know if the backup fails")
and its agent can notify you (`hub/notify_me`): an item in your **Inbox**, a notification on your phone and computers,
or both. It reaches only the chat's own people (in a subagent's chat, the people of the chat it came from), each as
their notify setting for the chat says: everyone who chose all messages, and the person whose turn it is unless they
chose none. The agent is told to notify only when you asked to hear, or when something needs you (it waits on your
answer, a long job finished, something failed), never for routine progress, and to use only the Inbox or only your
devices when you asked for that. It needs no card in **Auto** or **Full access** (or any other mode); a chat in **Read
only** can't call it. To be asked each time, set **Always ask** for `hub/notify_me`.

A notification can be **urgent** (delivered at once and marked **Urgent** in the Inbox) or **low** (it can wait; the
Inbox shows it quieter), can replace an earlier one with the same tag, and can offer up to two buttons, or one button
and **Reply**. Pressing a button, in the Inbox or on the notification, or replying, sends your answer into the chat as
your message, marked **via notification: Deploy** (or **reply**), and the agent reads which button you pressed. Reply
opens a small page in the app (`/reply?n=…`) with the notification and one text box; on an iPhone, which shows no
buttons on notifications, tapping a notification that takes an answer opens that page. A notification takes one answer,
for a day unless an admin changed it; after that, answer in the chat.

| Where | Buttons | Reply | Picture, stays until dismissed, buzz again |
| --- | --- | --- | --- |
| Android (Chrome, app installed or not) | yes, two | yes | yes |
| Desktop Chrome and Edge | yes, two | yes | yes |
| Firefox | not on most systems: tap opens the reply page | from the reply page | no |
| iPhone and iPad (app installed, iOS 16.4+) | no: tap opens the reply page | from the reply page | no |

**Settings › Notifications › Chats** sets **Let chats notify me**: in the Inbox and on your devices, in the Inbox only,
or off (the agent is told you turned it off and says so in the chat instead), and **quiet hours**, in your time zone,
when your devices stay quiet and the Inbox still gets everything.

**Settings › Hub › Chat notifications** (admins) switches them on or off for everyone, or keeps them to some groups;
limits how many one chat may send an hour (5) and one person may get a day from all chats (20); can keep them off
devices (Inbox only); can turn answers off, and sets how long a notification takes one (24 hours); and sets the longest
text (160 characters).

How an answer is kept safe: a notification that takes an answer carries a code made for it alone (32 random bytes). The
hub keeps only its SHA-256 hash, tied to that notification, that person and that chat. The service worker posts a
button press with it, with no sign-in (it may not have one); the hub takes it once, before it expires, for one of that
notification's own buttons, and forgets it once used, so a replay, a guess, another notification's code or a late press
is refused and changes nothing. A refused press opens the reply page, which says why. Replies are sent from the reply
page with your own sign-in. The notification carries nothing else secret; pictures are links to the hub's own image
resources (never a web address) that work as long as the notification can be answered (24 hours unless an admin
changed it), and no longer.

### Time zones

fnloom keeps your time zone so your schedules, background work, "today" in your spending and the chat agent's sense of
"now" happen in your day. **Settings › Account › Time zone** follows the browser you last used, or you set the zone,
the clock (12- or 24-hour) and the first day of the week by hand; the app then shows times in them too. A schedule runs
in its own zone. **Settings › Hub › Hub time zone** (admins) is used for people whose browser hasn't reported a zone
yet and for work with no person behind it (`FNLOOM_TIME_ZONE` when not set there, else the computer's). Admins see
each person's zone on the People page, where the hub has one. Daily counts kept for the whole hub (runs per day, MCP
calls today, context spend, source budgets) are UTC days and say so. If your device's clock is more than a minute off
the hub's, the app says so.

### Share a chat

On a hub with more than one person and sharing with named people (fnloom Pro), a chat's
owner shares it from its **People** panel (the faces in the chat's header): pick a person and whether they **Can send**
or **Can read**. They find it in their chat list ("Shared with you") and see it live: every message and answer as it
happens, each message with who wrote it.

- **Can send:** they send messages and stop its work, like you; the agent answers each person's message, and is told
  who wrote it. A message's work runs as its sender (their budgets, their access to systems and fns). A reply to
  another person's message is between people and wakes no agent (use **Reply all** to ask the agent too).
- **Can read:** they read it live but can't send, stop, undo or change it.
- **Remove** takes them out at once: it leaves their list and their open window.
- Only the owner shares, renames, archives, deletes or changes the chat's settings (the model, agent, fn mode and
  systems): people it is shared with don't see those controls.
- **Only answer when someone addresses it** (the owner's switch in the People panel, off unless set): the agent then
  answers only a message that replies to one of its messages, is sent with **Reply all**, or names it with `@`
  (`@agent`, or `@` and its name such as `@chat`). The composer says whether the agent will answer.
- **A message sent while the agent works** (yours or someone else's) joins what it is doing: it reads it at its next
  step, after the calls it is waiting on, and answers it in the same reply. Nothing is cut off, its calls and their
  cards stay where they are, and nothing is added to the chat about it. Messages left unanswered earlier (a turn that
  ended without an answer) are covered by the next answer: the agent is given each with who wrote it and asked to
  answer each person by name, and the chat shows "Also answers Bo: …" on that answer.
- Each change of who may use a chat is the auditable event `permission.changed` (kind `chat`, with the chat's title and
  the person's name and email).

### Who sees your files

On a hub with more than one person, a file you upload or attach, and one made for you (an export, a picture), is yours: only
you and the hub's admins see it. To let others see it, open it on the **Resources** page and choose under **Sharing**: only
you, chosen people or groups, or everyone.

- **Sharing a chat** also shows its people the files you sent, made or read in it, and **sharing an artifact** the pictures
  it shows and the files it was exported to. A context item others can see shows them its pictures. Taking the sharing
  back, or deleting the thing, takes that away again.
- Someone it is shared with can read it, download it and make context from it; only you or an admin rename or delete it.
- Pages fetched from the web and files a context source imports are for everyone.
- Files that were on the hub before this became their uploader's or maker's. One the hub can't name anyone for is shown to
  admins only: they can share it.

## Give it more to work with

- **Files:** the fs system serves the folder you started `fnloom` in. Ask about its files, or have it run commands.
  Ask for a file itself ("send me the build log") and it comes to the chat as a download (`fs/send_file`); the model
  never reads it. The other way, a picture or file you attached in a chat saves into those folders with **Save to
  files** (the picture's actions, or the folder button on a file's chip): you pick a folder (starting with the files
  folder's name when there are several) and a file name, and `fs/save_resource` saves it as your own run, so other
  agents and systems can use it as a file. A file already there is kept unless you choose **Replace**. Every chat
  attachment is a hub resource (`hub://resources/uploads/<day>/<name>`), and `fs/save_resource` saves any hub resource
  under fs's folders by name, so agents use the same fn; there is no separate hub fn for it.
- **More systems:** `fnloom system available` lists the premade ones; `fnloom system install database` (with widgets),
  `web`, `claude` and the rest add databases and charts, web search and reading, and Claude Code sessions. Manage
  them under **Admin › Systems**.
- **The marketplace:** **Admin › Systems › Browse systems** lists the systems people publish, and so does the
  **Marketplace** choice of **Admin › Systems › Install**, the one the install dialog opens on (beside Zip, npm, Folder
  and Git). Both list the systems you don't have yet (**Not installed**); **Updates** (with how many on its corner)
  shows the ones you have that have a newer version listed, **Installed** the ones you have, and **All** everything.
  **Install** downloads one, checks it carries the marketplace's signature and hasn't been changed, shows what
  it is and what it can do, and installs it once you confirm; review what it adds on its page, then press Go live.
  **Details** (or a listing's name) opens its page: pictures of its config page, what it is for and what to ask, every
  fn grouped with whether it reads, changes, deletes, sends or asks first, what it signs in to with each permission in
  words, what it keeps, its config, and whether it is Free or comes with Pro or Enterprise. A
  system you have shows **Installed · v1.2.0** (and how many instances when there are several), and its button says
  what pressing it does: **Installed · v1.2.0**, greyed out, when that version is listed; **Update (v1.2.0 →
  v1.3.0)** when a newer one is, which upgrades the system you have (every instance of it) after its review rather than
  adding another; and **Install downgrade**, greyed out, when the listed version is older than yours, since downgrades
  aren't supported. A system that runs many instances also offers **Add another instance**, on its page. Systems that come with fnloom Pro or Enterprise show what they need until a license
  is entered (**Enter a license**), or that your license doesn't include them. On a hub that runs on a server, systems
  that work with the computer they run on (fs, claude) show **Runs on your own computer** and the command that runs
  one on your computer, connected to the hub (`fnloom system run fs --hub https://hub.example.com`). Systems nobody
  packaged show the command line that installs them.
- **MCP servers:** **Admin › Systems › MCP servers** (the mcp system's own page, there while it is installed) adds
  one (stdio, HTTP or SSE); its tools become fns.
- **Action messages:** MCP actions show generic messages while they run ("Calling linear create issue…"). Under the
  list of MCP servers, **Action messages** has a model write clearer ones (the **Action messages** model role under
  Admin › Models › Roles; without one it uses the Context metadata model):
  - **Written once per action:** on an action's first call the model reads its name, description, input schema and
    server, and writes its messages for every state (running, trying again, done, failed; one call and several). They
    use the same placeholders fns' status messages do (`{args.title}`, `{args.team|a team}`, `{n}`), and each is
    checked: one that names a field the action does not have, names a field that may hold a secret (a password, token
    or key), or does not parse, is dropped and the generic words stay for it. They are kept per action and version, so
    they are written once and written again only when the action or its server changes. A server's **Messages** tab
    shows them, which words are in use, and what was dropped and why; **Edit**, **Reset** (back to the model's) and
    **Write again** change them. Edited messages are used from then on, even if the model could not write its own;
    only **Write again** replaces them.
  - **Written live for each call:** the model reads the call's own input and writes a short running message, then a
    short result message from the result or error (plain text keeps its last characters, 1,500 by default; JSON is
    shortened). Secrets are taken out of all of these first: fields named like a token, password, key, secret,
    session, cookie or signature, and text shaped like one (bearer credentials, provider keys, JWTs, long random
    strings). The running message is asked for only when a call is still running after a moment, so quick calls cost
    nothing, and a hub asks for at most a few at once. The call never waits: the usual message shows first and the
    live one replaces it when it comes, or is given up on after the timeout (10 seconds by default). Each call's cost
    goes to the person who made it.
- **Web APIs:** **Admin › Systems › API services** (the api system's page), or ask the agent to connect a service from
  its API description.
- **Context:** the **Context** page holds guides, rules and memories. The right ones are picked for each message.
- **Data:** the **Data** page lists the records the hub keeps and the charts you saved. **Filter** narrows a type's
  records by a field; a list field such as a task's categories filters by its values: **has**, **has any of**, **has
  all of** or **has none of** (type the values with commas between them), or **contains** some text. A form or a
  system's settings that names records (a task, a project) picks them by their titles as you type, offering only those
  you may see.
- **Calendar:** the **Schedule** page's calendar shows your schedules' runs, and the dated things other systems put
  there (a task's scheduled time, else its due date; an event they keep), each in its own colour. The chips above the
  calendar show or hide each calendar (**Schedules** and one per system); an entry opens with its time, its details
  and a link to its item. If a system can't be read, the page says so and shows the rest.
- **Pictures:** `fnloom system install images` adds the images system (an admin sets the **Pictures** model role under
  Admin › Models › Roles first). Ask for a picture, or click any picture in the app for its actions: open it large, add
  it to a chat, mark it up (circle, point, write a note, or brush over the part to change), edit it, make variations,
  take the background off, or save it to your **Images** page, where each change is kept as a version you can go back
  to. A picture call that would cost more than the admin's limit ($0.25 by default) asks you first. The drafts you see
  while a picture is being made are cleaned up in the background a day after it is done (`FNLOOM_DRAFT_HOURS`; 0
  keeps them); the finished pictures stay.
- **Documents, diagrams, sheets, decks and pages:** `fnloom system install artifacts` adds the artifacts system: ask
  for a report, plan, letter, diagram, budget or tracker spreadsheet, slide deck, or a small web page or tool to keep,
  and it lands in your **Artifacts** page. There you see it live (a document as its exports look, a deck as slides, a web
  page running in a locked-down frame with no network), edit its source, edit a spreadsheet in a simple grid (click a cell, type a
  value or a formula, Enter; a dropdown cell offers its choices and refuses anything else), see versions, and download: documents as PDF, Word, HTML or Markdown; diagrams as SVG,
  PNG or PDF; sheets as Excel (XLSX), CSV or a picture; decks as PowerPoint (editable), PDF or HTML; pages as HTML.
  **Share** puts a copy in the shared library everyone sees (switch the page to **Shared**); others use **Copy to
  mine** to change it. Install `web` too and every kind of Mermaid diagram draws, and web pages can be drawn as PNG or
  PDF (without it: flowchart, state, sequence, class, ER and xychart diagrams; pages export as HTML only). Charts in a
  sheet, document or deck come from the widgets system. A sheet can look finished, and the look goes into its picture
  and its Excel file: number formats, fonts, borders, merged titles, banded tables with totals and filter buttons,
  colours that follow the values (colour scales, data bars, icons, over-limit cells in red), dropdowns and input
  limits, charts (Excel's own, over the same cells), notes and links on cells, hidden columns, and protection that leaves only the input cells editable in Excel.
  A document can have its own page and look: a theme (classic, modern, report, memo) with your accent, fonts and
  spacing; paper, margins, columns and landscape pages; a header, footer and page numbers; a title page, contents and
  numbered headings ("make it a formal report with a title page and page numbers"). In the
  text: pictures at a size, on a side with the text beside them, with numbered captions; tables with a look, column
  widths and merged cells; coloured boxes, columns, alignment and spacing; references that keep the right number
  ("see Table 2"), equations with numbers, and citations with a list of sources, by author and year or by number, kept in
  the document (in Word, references and equations are Word's own, to edit there). **View** shows the document as its
  exports look, in the app's light or dark, with its charts and diagrams live, pictures that open large and links and
  contents that work; **Pages** shows the real pages of the PDF, as last saved. The **Markdown** download turns the layout
  into plain Markdown that reads well anywhere; **Markdown (source)** keeps the document exactly as it is. The Word file keeps them as
  Word's own styles and sections, so you can restyle it there.
  **Upload** a file on the Artifacts page (or drop it there, or give it in a chat: "turn this into a document"): Word,
  OpenDocument, RTF, EPUB, PDF and Markdown files become documents, PowerPoint and OpenDocument presentations decks,
  Excel, OpenDocument and CSV spreadsheets sheets, HTML files pages, Mermaid files diagrams. A Word file keeps its headings, lists,
  tables, pictures, links, footnotes, equations, cross-references, citations and their sources, page setup, header and
  footer, fonts and accent. Each import says what it kept, what it kept in another form and what it left out: tracked
  changes are taken as accepted, and comments are listed there (ask for them "as notes" to have them in the text). A PDF
  keeps its headings, columns in reading order, lists, tables, footnotes, links, pictures, and its header and footer:
  exactly when the program that made it tagged them, else as well as the look of the page tells, so check the tables.
  Its report also names, under **Check against the file**, what no PDF tells us (highlights, underlines, the colour of
  single words). When the machine the hub runs on has no font for a file's letters (Chinese, Japanese, Korean, Thai), the
  report says they are empty boxes in Pages, the PDF and pictures; the View and a Word file show them in your own fonts.
  Ask for some of its pages only ("import pages 10 to 40"). **Scanned pages** come in as pictures, and the model an
  admin picked for text in images (**Settings → Models**) reads their text; check names and numbers against the
  pictures, which stay in the document's versions. Without such a model they stay pictures until there is one. When
  the structure came out poor, **Ask the agent to tidy** on the import's card: a model puts headings, lists and tables
  right, and any part that comes back with other words is left as it was. Either is asked of you first when it should
  cost over 25 cents (an admin can change that on the artifacts system's page).
  A presentation (`.pptx`, `.potx`, `.odp`) keeps its titles, bullets, tables, pictures,
  speaker notes, links and slide size, with its colours, fonts, logo and footer as the deck's own; its charts become ours,
  and their numbers a sheet beside the deck that you can change. Shapes, SmartArt and animations have no match here:
  their words are kept as text, and slides are laid out our way, not to the millimetre. A spreadsheet (`.xlsx`, `.xltx`,
  `.ods`) keeps its formulas, formats, tables, colours that follow the values, dropdowns and limits, notes and charts (an
  `.ods` without the colours that follow the values). A formula we can't work out keeps its last value, and one that comes to
  something else than the file says is named under **Check against the file**, as are slides drawn with boxes of their own. Macros are never
  run, and nothing outside the file is fetched. Save an old `.ppt` or `.xls` as `.pptx` or `.xlsx` first.
  Decks take a theme (light, dark, classic, midnight, paper, bold, ocean, forest) with your own accent, background
  (even a gradient), text and title colours, fonts and size; a footer, slide numbers and a logo on every slide; per-slide
  backgrounds and pictures (full-bleed or beside the text); callouts, coloured panels and table looks; and layouts such
  as three columns, a comparison, a big number and an agenda. Ask for them in words ("dark theme in our brand orange,
  logo bottom right"). The PowerPoint file uses the nearest font every Office has (Arial for Inter), so it
  looks the same on any computer.
  **Templates:** open something you make often, write `{{client}}` where a value goes and `{{#each items}}…{{/each}}` around
  what repeats (or ask the chat to), and pick **Save as template**: check each slot's type, what to ask for it, and add
  a guide. It is then in the **Templates** tab, where **Use template** asks for the values in a form, or **Fill with the
  agent** opens a chat with a copy and the agent fills it from what you say; in any chat, "make an invoice from my
  template" does the same. In a sheet, put `{{#each items}}` in the row's first cell and `{{/each}}` in its last, and write
  sums over it as a range (`=SUM(B2:B2)`): they grow with the rows. Share a template to let others use it. Each slot can
  have a sample value, which the template's picture shows, and a slot for a picture lets you upload one or pick one of
  your images.
  **Your company's Office templates:** **Upload** on the **Templates** tab takes a Word, PowerPoint or Excel file (or one
  of their templates: `.dotx`, `.potx`, `.xltx`) and asks what to keep. **Only its look** keeps its fonts, colours, page,
  logo, header and footer and none of its words, to write your own in. **The whole file** keeps its text too, and Word's
  merge fields and any `{{name}}` written in it become slots; look over their types, which are told from their names.
  **Use a look** on an open document, deck or sheet puts a template's look on it without changing a word. You see it at
  once, and **Take it off** brings back what was there. For a sheet the look is its column widths, table looks and tab
  colours; pages and diagrams have none to take.
  A template downloads as an Office template too (**Word template**, **PowerPoint template**, **Excel template**). In the
  Word one the slots are merge fields, ready for Word's Mailings; `{{#each items}}`, `{{#if discount}}` and the slots
  that repeat stay written as they are, since Word has no field for them, and so do all slots in PowerPoint and Excel.
  Uploaded again, they are slots again. Ask the agent for any other document, deck or sheet "as a Word template" to get
  one with its text in it.
- **Charts:** every chart comes from the widgets system, which `fnloom system install database` installs with it.
  When a fn returns rows, the result's 3-dot menu → **Settings** offers the charts that fit them (bars, lines, pies,
  calendars, timelines, networks, trees, gauges, candles, ranges, profiles, progress and more, each with its styles).
  Without the widgets system, or while it is stopped, results show as a table or value cards.

## Give Claude Code this hub's tools

A **hub MCP** (**Admin › Hub MCP › New MCP**) is an MCP endpoint into the hub at `<hub>/mcp/<route>`: it exposes only
the systems, fns, types, context and resources its rules include, and every tool call made through it is a run on the
hub, with its approvals, budgets and limits, made as the person it **runs as** and shown as the MCP's in the runs
browser. Its main secret (`hmcp_…`) is shown once, when it is made or rotated.

- **Sessions the Claude system starts.** In the MCP's **Settings**, turn on **Let the Claude system give its sessions
  these tools** (the MCP's card then says "The Claude system gives its sessions these tools"). On the Claude system's
  config page, **Give sessions this hub's tools** lists the hub MCPs that allow it, each with the person it runs as and
  what it exposes (none, with a link to Admin › Hub MCP, until one allows it); pick one and press **Check the hub MCP**,
  which asks the hub for a session token and connects with it. You paste no address and no secret: for each session it
  starts (or picks up again), the Claude system asks the hub for the MCP's address and a short-lived token of the
  session's own (`FNLOOM_HUB_MCP_TOKEN_TTL`, an hour by default), labelled with the session's title, and renews it while
  the session runs, between turns where it can. Only the sessions of the person the MCP runs as get its tools, since
  every call runs as them. Each call's run shows the session's label (**Through** on the run, and a badge in the runs
  browser), and the MCP's **Activity** tab lists the open sessions by it. A Claude system set up before this, with an
  address and a secret pasted in, is moved when the hub starts: the address's route picks the hub MCP (the admins are
  told if it doesn't yet let the Claude system use it), or the admins are told to pick one again; the pasted secret is
  removed either way.
- **A Claude Code session you connect yourself.** The MCP's **Connect** tab has a **Connect a Claude Code session**
  card: the `claude mcp add --transport http …` command and a `.mcp.json` to put in the project, both ready to paste
  once a secret is shown on the page. Cloud sessions on claude.ai/code use the same address, so the hub must be
  reachable from the internet for them. Give each remote session its own **session secret**: **New secret for one
  session** makes one with a label ("laptop", "cloud session 12"), shows it once and fills it into the command. The
  list shows each label, when it was made and last used, and **Revoke**, which refuses that session's next call without
  touching the main secret or any other session. Calls made with a session secret run like the main secret's, and their
  runs show its label. The hub keeps only a fingerprint of every secret.
- **Clients that speak stdio only:** `fnloom mcp <route>` bridges a hub MCP to stdio, the secret in
  `FNLOOM_MCP_SECRET`.
- **Each person with their own account** (per-person sign-in for MCP, fnloom Pro and Enterprise): an app that speaks
  the MCP authorization spec's OAuth (Claude's custom connectors, Claude Code, VS Code, Cursor) is given only the
  address. It opens the hub in the browser, the person signs in as usual and allows it, and from then on its calls run
  as that person, with their access, budgets and approvals, their runs showing the app's name. Each person sees and
  ends their own sign-ins under Settings › MCP sign-ins; admins see everyone's, and can turn sign-in off per MCP. The
  MCP's rules still decide what it offers. Without the module the endpoint asks for a secret, as above.

## Keep context tidy

Every context item is one question and its answer: **How do I release a new version?** with the steps as its answer.
Each item also says *when* it applies, who the question is for (a person, a system, or something to research), and
when it last changed. With a metadata model set (see **Admin › Models › Roles**), the hub fills these in by itself, and
splits an item that answers several questions into one item per question.

- **Statuses.** An item is active, hidden, not applicable, waiting for approval or waiting for removal. Normal searches
  see active items, and items waiting for removal until an admin confirms. Filter by status on the **Context** page,
  and select several items to approve, hide or restore them at once.
- **Review.** The **Review** tab on the Context page lists possible duplicates (merge them, or say they're not),
  answers that contradict each other, new items waiting for approval, and items a system or resource dropped. At the
  top, an admin chooses whether new context from systems and resources is active straight away, waits for approval,
  or starts hidden.

### Owners and groups

Every context item has an **owner** (a person or a group) and a home **group**. Groups form a tree beside the
Context page's list (your own group is named after you; there are shared ones, one for documents, one for plans, and
one per system), and picking one filters the list. Each group has three levels:

- **View:** see its items.
- **Add:** add new items and edit your own; an edit to someone else's item becomes a proposal.
- **Manage:** merge, split, hide, remove, move, change an owner, change the rules and decide proposals.

A sub-group starts with its parent's rules and can only narrow who views it; whoever manages a group manages its
sub-groups. **New group** makes one where you manage; a group's settings hold its rules, whether new items start active,
waiting for approval or hidden, its sweep, and export and import. A model writing into a shared group always makes a
proposal; writes into your own group happen at once.

### Proposals and the sweep

The **Review** tab is for everyone, showing what *you* may decide: proposals grouped by kind, each with its before and
after field by field. Accept it whole, accept only some fields, or edit it first; a merge shows both texts and an
editable combined one, and a split shows its parts to choose and edit. Rejecting a merge or a contradiction remembers
the pair, so it is never proposed again. Deciders get an inbox item when something waits for them.

The **sweep** goes through a group's items (by hand with **Sweep now**, or on the group's schedule) and proposes what it
finds: duplicates, answers that contradict each other, items to merge, split or link, items filed in the wrong group,
and items too small to be useful. Nothing it finds takes effect until someone accepts it, and two people's own items are
never compared. Its checks use the **Context sweep checks** role and its texts the **Context sweep writing** role
(**Admin › Models › Roles**).

**History.** Every change to an item is kept with who made it and why, and the last 20 versions can be opened and
reverted from the item's page. Undoing a turn also puts back the context it changed.

### Sources

A **source** keeps a set of files as context in one group, and keeps it in step with where the files come from. Add one
on the Context page's **Sources** tab (it needs manage on the group): a **zip** you upload, **files** you pick, or a
**folder on your computer** that the browser walks (keep the tab open while it syncs). Google Drive and Dropbox come
with fnloom Pro, and GitHub, GitLab, SharePoint and Zendesk (help center articles, or tickets with their conversations)
with fnloom Enterprise; they show locked until then.

- **Rules first.** A source takes documents and text by default; choose other kinds of file, folders to include or
  exclude (excluding a folder rules out everything under it), name patterns and a size limit. Files the rules drop cost
  nothing.
- **Deciding.** Without decision instructions, every file the rules let through is imported. With them, the **Source
  file picker** role (a decision model; without one of its own it uses the Decisions role's) answers yes or no per file
  name, in calls of as many names as the model takes, or a chat model reads up to 256 names per call (set per source)
  and gives a reason for each. Only names are sent, never content. A folder with many files under it is asked about
  first, so one "no" leaves out all of it.
- **The ledger.** Every file a source has seen is listed with its decision, who or what made it and why. A decided file
  is never asked about again; a changed file that is in is imported again. Your include or exclude is final: no model
  changes it. **Re-evaluate** asks again about what a model decided and what is undecided, after showing what would be
  asked and what it would cost.
- **Removal is absolute.** Excluding an imported file, or the file going away at the source, deletes its context items,
  their history and index entries and its stored content; a one-line note in the source's audit says what, who and why.
- **Safety.** **Dry run** shows what a sync would do and what deciding would cost, and keeps nothing. A personal-data
  check holds files that look like they have personal data until someone lets them in. **Pause** stops one source or
  every source of a group. Each sync is a version you can **roll back** to; a budget pauses the source when it is
  reached and tells its owner.
- **When it syncs.** By hand, on a schedule (hourly, daily, weekly or every so many minutes) or live where the kind of
  source supports it. Everything a sync does shows as it happens, to everyone who can see the group.

### Context that keeps its meaning

Documents and files are split into sections that are worth reading on their own: a heading with nothing under it joins
the section below it, sections too short to mean much join their neighbour, and long ones split on paragraphs. Every
piece starts with its file name and heading path (`Handbook > Overtime > Rates`), so it never loses the titles that
gave it meaning. The same check applies to everything that becomes context (memories, edits, imports, splits): an item
needs real text beyond its title and headings, and one that is too thin is refused with the reason, or joins the item
next to it.

### The Context page, group by group

The Context page shows the group tree on the left (drag its edge to resize it) with **Every group** and **Plans** at the
top. Choose a group to see its tabs: **Items**, **Settings** (if you manage it), **Search**, **Sources**,
**Contributors** (if you manage it; fnloom Pro, shown locked until then), **Review**, **Costs** (if you manage it) and
**Activity**. Off by default, **Just this group** shows
only the group's own items rather than everything under it; your last choice is remembered.

- **Search** is the context search and crawl tester: ask a question, choose whether the search decision judges the
  hits and whether to follow the items' links (a context crawl), and watch the tree fill in: every hit with its scores,
  every link with the question asked, the yes probability against the threshold, its tokens, its cost, and whether it
  was loaded or why not. **Explain** adds a written reason for each decision at an extra cost. Nothing is loaded into a
  chat. Saved traces (yours, and agents' searches and crawls) can be opened or compared side by side; test questions
  check that a group still finds what it should; the questions that found nothing show what context is missing.
- Every chat answer has **Show the crawl** (the searches and crawls it made) and **Helpful** / **Not helpful**: a
  thumbs down lists the context items the answer used in their groups' Review.
- **Costs** shows what context work cost: spend over time by kind of work, source or sub-group; breakdowns by source,
  owner, sub-group, model and person; the costliest items, files and sources; cost per used item; budgets (set on a
  context group or a source under Admin › Models › Budgets) with a forecast; a receipt per import; and CSV of every chart.
- **Activity** lists changes, proposals, searches, imports and feedback in the group.

### Search the Context page

Each search result shows why it is where it is: its word score, its meaning similarity and its combined rank (the rank
only orders; the similarity says how well it fits). **Advanced** beside the search box holds the rest of the options:
how to match, what meaning compares, memory scopes, items by name and rows per page. With a context search decision
model set, *Judge with the search decision* asks that model too; each result then shows its verdict, and what it left
out is listed below the results. When a decision model picks which context comes along with a message, it is always
shown at least 10 candidates, even when fewer pass the similarity floor.

## Plan before you build

Ask for a plan ("plan moving our reports into an app") or press **New plan** on the Context page. The plan model lists
every question that has to be answered first (for you, for the systems, or to research), then the options for each,
and the further questions each option raises. It stops at the limits you give it (by default 60 open questions, 6
levels deep, 10 minutes, $2).

The plan shows as a card in the chat, always on its own (never folded into a group of calls or the Dense line): how
many questions are answered, how many are open, and how many you can decide now, with **Open**, **Plan deeper** and
**Research**. **Watch it being written:** while a plan is written its card, its details (tap **Details**) and its
background chip's menu say **Watch the plan**, which opens the plan viewer on the plan so far, questions appearing as
they are written; you can answer once it is done. The chat doesn't wait on it: it says the plan is on its card and
hands it to you. Every plan is also on the Context page, under **Plans**. Open it to see the questions as an outline or a graph, pick options (more than one if you like), and add your own
detail. Questions only reachable through options you didn't pick are ruled out, each with the reason, so nothing you
had to decide gets lost; change an answer and they come back. **Plan deeper** continues under any question, and
**Export** gives the whole plan as markdown. A plan needs a decision model, a plan model and an embedder. New plan and
Plan deeper use the Plan model unless you pick another under **Model** (your chat models; deprecated ones hidden).

**Change a question.** Each open question has a **Change** menu: **More options**, **Condense** (fewer words and
options), **Break it up** (two to four simpler questions take its place), **Simpler words**, **Research this more**
(the research form for just that question, filled in from the plan's last research), **Not now** or **I don't know
yet** (it stays open but leaves the decisions to make now, marked as parked), and **Recommend** (which options suit
and why; it never picks for you). A spinner shows on the question while it works, and **Undo** (on the question, and
on the note that pops up) puts it back as it was. Under a question you also see what its research and notes add: why
it matters and what follows, each option's pros and cons, pictures (press one to see it large), files (they open on
the Files page at the right line) and links, and before/after pictures with a slider you drag (or move with the arrow
keys). These notes are for you: chats and search never read them.

**Research a plan.** Press **Research** on the plan's card or in the plan (or ask a chat to research it). Choose what it reads with (every
system that can read, or some: the web, one machine's files), which context it searches (all you can see, some groups,
or none), the group what it finds goes into, the model the plan agent uses (the plan agent's own unless you pick one),
and its limits (minutes, dollars, how many items and new questions). A
card asks you first, with the same choices, so you can change them before it starts. The plan agent then reads, never
changes anything, and stages what the plan needs that your context doesn't hold yet, each piece citing where it came
from (a web page, a file and its lines). What it found waits in the plan's **Staged context** tab, marked **New**, **Updates**,
**Conflicts** or **Already known** against your context, and nothing is added until you approve the plan. Admins
change the plan agent's instructions, model and limits in Admin › Fns › hub/plan_agent › **Plan agent settings**, and
pick its model under Models › **Plan agent** (it uses the Chat model until one is set).
Ask a chat to plan *and* research something ("plan our move to a new host and look up the providers' prices") and it
does both in one go: the plan comes back first, then the research's card asks you, with the same choices, before it
starts. The plan's card says when research is waiting for you, while it runs, and how it went. **Watch the plan
agent:** the research's card, its details and its background chip say **Watch the agent** while it works (**Open the
agent's chat** after), which opens the plan agent's own chat live, with Stop and Pause on its calls; a plan's details
name its research (**Its research**) and its agent's chat too. A subagent's card and details say the same.
**Staged context.** When a plan's research finds something the context layer doesn't have yet, it stages it: the item
waits, out of every search and chat, until you approve it. The plan's **Staged context** tab lists what waits as New,
Updates (newer or more detail than an item you have), Conflicts (disagrees with one) and Duplicates (already known),
each with what it says, quotes from its sources, where it came from (a web page, a file and its lines) and the item it
matched; an update or a conflict shows that item beside it, what it says now against what was found. For an update or a conflict
choose **Keep old**, **Use new** (the old item is hidden, or hiding it is proposed to whoever owns it) or **Keep both**.
Tick what you want and press **Approve selected**, or **Approve all new**, or **Approve all** (new items added,
updates and conflicts keeping the old item, duplicates dropped). Something staged more than a week ago is checked
again first: if its page or file changed, it says so with what changed and waits until you approve it again. In a
group where you can't add on your own, approved items wait for a manager.

Approving also answers the research questions the new context answers, and writes the plan's own summary item (what
was decided and ruled out, what was found and relied on, and the sources), linked to all of it, so whoever carries the
plan out (or tries again) reads the same context. The plan's **Context** tab searches just that. **Undo** on the note
after approving (or undoing the approval's turn) puts everything back to waiting.

## Watch your machines

Every computer running the **fs** system shows on the **Machines** page. Pick one to see:

- **Metrics**: CPU (all cores and each core), memory, GPU use, temperature and power, network, disk, free space on each
  drive, and the busiest programs (admins only), over the last hour up to the last year. Turn on recording in that fs
  system's settings; it keeps two years in a fixed amount of space. The agent can read the same numbers.
- **Files**: browse the folders that fs serves, open files in a viewer that fits them, and see changes and git history.
  Comment on a file, a few lines, or a marked-up area of a picture (with photos if you like); the agent can read your
  comments, reply and resolve them, and **Send to chat** starts a chat about one.

## Where systems keep their data

A system that keeps data of its own (schedule, fs) keeps it in a **store**: with the system (the default), on the hub,
or in your own Postgres or SQL Server. You choose when installing, and can move it later from the system's **Storage**
panel under **Admin › Systems**, which also shows its tables, migrations and backups. See
[Where a system keeps its data](install.md#where-a-system-keeps-its-data).

## Let it build fns and systems

Ask it to make something repeatable ("keep this as a fn", "do this every morning"): it writes a fn of the right kind
(a code program, a saved query, an API request, a schedule) that then runs without a model. It can also write a whole
new system; an admin reviews it under **Admin › Systems** before it goes live.

**My fns** (in the sidebar) lists the fns you saved: llm fns, code fns and api fns, each with its kind, who may use
it and whether it can run now, and why not. A name opens the fn; **Edit** opens an llm fn's editor; **New llm fn**
starts one. Code fns and api fns are made and changed by asking in the chat ("make my open-issues fn give the
author too"): a change is saved as a new version of the same fn, under the same name, so whatever calls it keeps
working and its earlier versions stay in its history. An llm fn can use a **model category**:
the editor lists every category with the models it tries, for everyone, not only admins.

## Let outside services start your hooks (webhooks)

A **webhook** is a secret URL that GitHub, Stripe, a form tool or anything else that can call a web address sends
to. Each call becomes a **Webhook called** event (`hub/webhook.received`) that only the webhook's person hears, so a
hook can react to it: a notice when a payment arrives, a task when an issue opens.

- **Admin › Events › Webhooks** lists every webhook with its person, its calls and the calls it refused. **Make
  webhook** gives it a name, a number of calls a minute (60 unless you choose, at most 600) and, for an admin, the
  person it is for. Its URL is shown **once**: copy it into the sender. The hub keeps only a fingerprint of it.
- **New URL** replaces the URL (the old one stops at once); **Answers calls** turns it off without deleting it;
  **Delete** removes it. Events it already made stay until the event log's retention removes them.
- Only admins make webhooks until an admin chooses otherwise under **Admin › Events › Settings › Who may make
  webhooks** (everyone, or admins and some groups). People who may then find theirs under **Settings › Connections ›
  Webhooks**. When someone may no longer make webhooks, the ones they made stop answering; one an admin made for
  them keeps working.
- A call must be a `POST`, `PUT` or `PATCH` with a body of at most 32 KB. The event keeps the body as it was sent and
  a few headers (the content type, the sender, and the event and signature headers of common senders such as
  `x-github-event` or `stripe-signature`); every other header is dropped, including ones that carry a shared secret as is, such as `authorization`
  or GitLab's `x-gitlab-token` (GitLab calls can be told apart by `x-gitlab-event`). The body is outside text: hooks and models
  treat it as quoted data, never as instructions.
- The sender is told `202` with the event's id when the call stored an event, `404` for a URL that opens nothing (an
  unknown, replaced, turned-off or deleted webhook alike), `413` for a body too big, `429` over the webhook's calls a
  minute or the event's own rate (try again in a minute), and `503` while an admin has turned the event off in the
  catalog.

The URL starts with the hub's public address (`FNLOOM_PUBLIC_URL`). A hub on a laptop or a home network usually can't
be reached from the internet: put it behind a public address or a tunnel first, or the page warns that senders can't
reach it. Nothing answers at `/hooks/in/` until someone makes a webhook.

## Keep keys in the Vault

A fn that needs an API key or an account id asks the **Vault** for it (in the sidebar). The first time, the entry waits
for a value: an admin types a shared key on its set form, where it is sealed, or each person sets their own. Fns and
chats use it without ever seeing it; a model only ever passes its placeholder, `⟦vault:<name>⟧`, and a key is sent
only to the hosts its entry lists. **Admin › Vault** shows every entry, who may use it and its audit.

When someone's fn wants to send a secret to a host its entry doesn't list yet, the admins get an inbox item asking
them to allow it. Until an admin answers on the entry's page (**Hosts asked for**: Allow adds the host, Refuse leaves
it off), the fn shows as unavailable, saying it waits for an admin to allow that host. Both answers are in the entry's
audit.

## See what it costs

Every figure comes from one place, the cost each model call recorded, so they agree everywhere. Costs show to four
decimal places at most ($0.0123, $0.70); a cost under $0.0001 shows as "<$0.0001", and "$0" means nothing at all.

- **The chat's status bar** shows the whole chat's cost: its own calls, its subagents' chats, its summaries of older
  messages and its background work. It only goes up. Tap it for the breakdown: this turn, the last turn, subagents,
  summaries, background work, model calls that were retried, the costliest tools, and the budgets that apply (the
  small bar beside the cost is the tightest budget, as its tooltip says).
- **Cost by tool.** Only model calls are billed, but a fn costs through them: its definition is sent with every model
  call while it is loaded, its args are part of the answer that called it, and its result is read again by every later
  call until the chat is compacted. Each model call's actual cost is split over those parts (estimated from their text,
  then scaled to the tokens and cost the provider reported), so a fn's row in the run tree, its card and its run
  details show what it cost, with "~" when the provider reported no usage and the figure is an estimate. The parts
  add up to the chat's cost exactly.
- **Admin › Fns › Tool usage** lists each fn's calls, tokens, cost and share over a period (today, this week, this
  month, all time), for one system or model if you like, with flags for large results, big definitions and calls
  repeated with the same args, what usually fixes each, and the largest single results with their runs.
- **Admin › Models**: the Providers tab shows each provider's spend with its trend over the period; the Models tab
  each model's spend, calls, failed calls and tokens, sortable. **Admin › People** shows spend by person and by chat.
- **Settings › Hub › Show people their own spending** decides what people who aren't admins see: nothing, their own
  spend (their chats' totals and **Settings › Account › Your spending**, by chat and by model), or that and their
  limits. Admins see everything.
- **Settings › Hub › Warn before costly requests** (off unless set) gives a dollar amount per request. While you write
  in a chat, a quiet line above the message box says "This request may be above the $0.50 threshold" when sending it
  may cost more than that. Hover it, or tap it, for the estimate: the model, the input, cached and output tokens, and
  why the prompt cache was or wasn't counted ("the last request was 3 min ago, within the 5 min the prompt cache
  lasts"). Its × hides it for that message. It is one model request, not a whole answer: each fn call the answer
  makes is another request, so it says "may". The estimate is *(prompt tokens not cached × input price + cached
  prompt tokens × cached-input price + expected answer × output price)*, where the prompt is the chat's last request
  (as its provider reported it) plus its answer, your text and your files (a chat with no request yet: the request its
  agent would send now, with its instructions and fn definitions); it is cached while the last request went to the
  same model within *Prompt cache lasts* (the same setting compaction uses; 5 minutes unless changed) and the model has
  a cached-input price; the expected answer is the chat's usual answer size (1,000 tokens before its first). It needs
  the model and its prices: a model chosen per call, a router ("Auto →") or a model with no listed prices gives no
  estimate and no warning. People shown no spending get the warning without any figure.
- **How long calls keep their words.** A model call's whole prompt and answer (what **What it saw** and **Answer**
  show) is kept 90 days, or as long as the hub's `FNLOOM_MODEL_CALLS_KEEP` says; after that the call says they were
  removed and keeps its tokens, cost and timing, so every figure above stays the same.

## Set limits

Every limit that stops something says which it was, its value and what it measured, right where it shows: a turn that
ran out says "Stopped: turn time (10 min; default, FNLOOM_TURN_TIME)" with **Continue with more time** and **Change limit** (a number, and *Just
this once* or *From now on*); a subagent's card says the same for its limits; a command that took too long says whether
its own time limit or the turn's stopped it. A limit only an admin changes (a budget, a system's setting) says so, links
an admin to where it is set, and lets anyone else **Request more** (the admins get an inbox item). The chat's status bar
shows its turn limits (time, spending, steps): click it to change them for the chat from now on, and while a turn has
used 80% of its time or spending it warns, with **+10 min** or **+$1**. Every limit shown says where it comes from: an
env var's default ("10 min (default, FNLOOM_TURN_TIME)"), the chat's own ("set for this chat"), a per-turn budget, what
the chat asked a subagent for, or an admin's ceiling. There is no ceiling out of the box; an admin may set one (and
subagents' defaults) in **Admin › Models › Budgets › Turns and subagents**, which lists every default with its env var
and value, and each ceiling as "none" unless set. Hubs that stored the old built-in ceilings (4 h, $25, 5,000 steps for
a subagent; 2 h, $10, 1,000 steps for a turn) read them as none; values an admin changed stay.

fnloom on its own is for one person: you, the account made at first start. fnloom Pro adds people and groups
(**Admin › People**), shared chats, service accounts, model policy, the audit log and budgets per person and group;
fnloom Enterprise adds sign-in through your company's provider and more than 10 people (see
[fnloom Pro and Enterprise](#fnloom-pro-and-enterprise)).

- **Admin › Policies** decides what your agents and systems can run without asking you.
- **Admin › Models › Budgets** sets spending limits for the hub, you, a chat or a single message (with fnloom Pro, a
  group or another person too). A budget can cap spend, tokens or the number of model calls, and it covers every model call: chats, compactions, and
  the hub's own work (search decisions, embeddings, suggestions, dictation, indexing), which is charged to the person
  it serves. When a budget refuses the hub's own work, that work falls back (search by words only, indexing paused)
  and, under a budget that asks, admins get an inbox item; the **Hub work** line shows that work's spend by purpose for the day and month.

## Big files and workers

Excel workbooks read as tables (`.xlsx`, `.xlsm`; save an old `.xls` as `.xlsx` or CSV first) and PDFs as the text of each page.
A file with a password, or one past the limits of what is read at once (512 MB unpacked, ten million cells, 20,000 pages,
two minutes), isn't read, and reading it says why.

Converting a large spreadsheet, PDF or Word file, reading the pages of a scanned PDF, and packing or unpacking a
system happen in worker processes beside the hub, so chats and pages keep answering meanwhile. `fnloom start` keeps two
(one on a machine with 4 cores or fewer, `FNLOOM_WORKERS_LOCAL`), and they keep running when the hub restarts; when
no worker answers, the hub does the work itself. Word, Excel and PDF files are always read outside the hub's own
process: with no worker free, each in a short-lived process of its own. A file that stops the program reading it isn't
read again until it changes, fnloom is updated, or an admin chooses **Try again** on Admin › Workers.

**Admin › Workers** (under Activity) has the switch (**Hand heavy work to workers**), the workers connected now, the
work waiting, and how responsive the hub has been, with what held it up when something did. Start with
`FNLOOM_WORKERS=off` to run without workers.

## Keep fnloom up to date

**Settings › Updates** (admins) shows this hub's version and when it last checked (**Check now** checks at once). When a
new version is ready it shows what changed and what installing needs (a short stop, changes to your data, things to do
after), and **Check compatibility** checks it works with your data, systems and computer. **Install now** downloads
it, checks it against fnloom's signature and checksums, copies your data, lets running work finish (each run can be
stopped from the page), and stops fnloom briefly to start it again on the new version; open windows reconnect by
themselves. If the new version doesn't start, the old one starts again by itself, and **Go back to** returns to the
version before.

- Questions an update has for you wait on the page and in your inbox; **To do after an update** lists what's left.
- **Check for updates** is on and anonymous: nothing about the hub is sent. **Install updates automatically** is off
  (for now it only saves your choice), and **Beta versions** gets versions before everyone else.
- From a terminal: `fnloom update` (status), `fnloom update check`, `fnloom update install` and
  `fnloom update rollback`. `fnloom system check --against <version>` checks one system against a release without a
  hub.

Installing needs a hub run by `fnloom start` or the desktop app; elsewhere the page can check but not install.

## Back up your hub

**Settings › Updates › Backups** (admins) backs up the whole hub while you keep using it: chats, context, records,
settings and people, the Vault's keys, uploaded files, installed systems and their data. **Back up now** shows how far
it has got and lists the backups kept (the newest 5). Turn on **Seal the keys with a passphrase** so a copy that goes
astray can't open your Vault; putting it back then needs the passphrase. Copy backups to another disk or computer to be
safe from this one failing.

To put one back, stop fnloom and run `fnloom restore <backup folder>`; what was there is kept beside it, not deleted.
From a terminal, `fnloom backup` makes one too. [Installing and running it](install.md#backing-up-and-restoring) has
the details.

## fnloom Pro and Enterprise

Everything on this page comes with every hub. Where a feature fnloom Pro or Enterprise adds would be, the app shows a
calm locked page or a note saying what it does, with a link to fnloom.com: Admin › People (People, Service accounts),
Model policy, the Audit log, budgets per person and group, usage reports, per-person sign-in for MCP, sharing in a
chat's People panel, the Context page's Contributors tab, chargeback reports and sharing that follows the source.
Google Drive and Dropbox sources are fnloom Pro, and GitHub, GitLab, SharePoint and Zendesk sources are fnloom Enterprise.
**Settings › Hub** lists all of it. Notes can be closed for good, and all of it goes away once the feature is there.

**Settings › License** (admins) takes a license: paste it or **Choose its file**, then **Enter license**. It shows who it
is for, its edition, how many people and when its updates end, and is kept with the hub's data. **See what it comes
with** then installs what the license includes in one click: it is downloaded, checked against its issuer's signature,
kept in the data folder, and the hub starts again to load it (**Start the hub again**). A version of fnloom newer than
the license's updates runs without it until they are renewed. Once a day while online the hub fetches the issuer's
signed list of licenses taken back (the request sends nothing); offline, everything keeps working.

## Use it on your phone

**Settings › App › Use it on your phone** shows a QR code and the steps to trust the hub's HTTPS certificate; then the
app installs to the phone's home screen, with notifications. Admins can tap **Sign in on my phone** so the QR code
signs the phone in too, after the phone asks you to allow it; the link works once, for two minutes. Every password field has a show-password button.

## Your password and signed-in devices

**Settings › Account › Password** changes your password: type the one you sign in with now, then the new one (at least
8 characters) twice. Your other devices are signed out at once; the one you changed it on stays signed in. If
`fnloom start` made your account, `admin.json` in the data folder gets the new password too, so the `fnloom` commands
keep signing in. (If you gave the hub your own `FNLOOM_ADMIN_PASSWORD` in `.env`, change it there as well.) An account
that signs in through a sign-in provider has no password here, and the card isn't shown.

**Settings › Account › Signed-in devices** lists every browser, phone and command line signed in to your account: what
it is ("Chrome on Windows", "Safari on iPhone"), when it signed in and when it was last seen. **Sign out** next to one
ends it at once: its next step asks it to sign in again. **Sign out all other devices** does that to every one but the
one you are on. A device you signed in with a phone link is listed like any other.

Forgot your password? Whoever runs the hub sets a new one from its data folder:

```sh
fnloom reset-password                       # the owner's: makes a new password and prints it
fnloom reset-password --email ana@example.com   # someone else's
echo 'my new password' | fnloom reset-password --password -   # one you choose, read from stdin
```

It finds the hub's data the way `fnloom start` does (`--data <dir>`, else `FNLOOM_DATA`, else `~/.fnloom`), works
whether or not the hub is running, signs out every device the person was signed in on (with the hub running, each
device's next step asks it to sign in again, and a window left open stops getting live updates within about 15
seconds), and updates `admin.json` when
the account is the one saved there. A turned-off account stays off. A hub run without the `fnloom` command (in a
container) has the same as a one-shot of the hub's own entry, beside `migrate --exit`: `reset-password [--email <email>]`,
with the new password on stdin.
