**Context** is text for the LLM: a guide, a skill, a reference, the state of something. The hub suggests it when a
message is about it, an agent can always have it (`agent({ context })`), it can be injected into agents' system
prompts (`inject`), and a person loads it with a `/command`. `context({ description, … })`:

- **Static** when it has `content`: the text is in the contract. `{{name}}` in the content is filled from the
  command's args.
- **Dynamic** when it has no `content`: the server makes the text each time it is loaded, so it can be current (a folder
  tree, the newest notes). The server **must** implement it under `context`, as `async (args, ctx) => text`.
- `command: { name, args? }` makes it a `/name` command. Each arg is `arg(hint, { required? })`, required unless
  `{ required: false }`; the implementation's `args` are typed from them (`{ tag?: string }`).
- `fns`: fns that come with it, loaded into the toolset when it is loaded; `suggestFns`: fns suggested with it.
- `imports`: other context it brings along.
- `suggest` and `visible`: who it may be suggested to and who can find it in searches (`both`, `user`, `llm`, `none`).
- `title`: what people (and an injected item's heading) call it; its description when absent. `tags`: free labels.
- `inject: { into, order?, requires?, mode? }` puts it in the system prompts of the agents it targets, in their
  `{{injectedContext}}` section, once an admin approves it (a new or changed injection waits in the system's Pending
  review as its own card, flagged `injects`); an admin can switch it off per agent. Each `into` entry is an agent's ref
  (`crm.fns.reviewer`; only `hub/llm` fns compile) or a pattern holding `*`: `*` alone is every agent, otherwise
  `system/local` where each `*` is any run of characters on its own side of the `/` (it crosses `.`, never `/`; case
  counts; `**` is refused). Build patterns from refs so a rename breaks the build: `agents.startingWith(hub.fns.chat)`
  is `hub/chat*`, `agents.of(crm)` is `crm/*`, `agents.all` is `*`. A string without `*` doesn't compile. An exact name
  that is no agent is refused when the system declares it; a pattern that hits no agent yet is accepted, with a warning
  on its review card. `order`: lower comes first (default 100; the hub's own items are 10 to 30). Its `fns` join the
  agents' starting tools; `requires` names fns its text mentions without bringing, and it is left out while they can't
  be used. `mode: 'tools' | 'static'` only when the text is true in one chat mode.
- An agent says how it takes its injected section: `agent({ injected: { detail: 'summary', maxTokens: 600 } })`, or
  `injected: 'none'`. A hook says what its block means with `hook({ explains })`, injected with its system's items.
- `question`, `when`, `lastModified` and `askedBy`: the one question the item answers, when it is worth reading, when
  its text last changed and who would ask it (**How do I write a context item as one question?**, below).
- For the graph contextor (the one small local models use): `weight` (0 to 2, default 1) is how much it counts,
  `summary` a short form sent when the budget allows only a little, `parent` and `next` place it in a hierarchy or a
  chain of pieces, and `links` are weighted edges (`{ to, relation, weight? }`) to other context, fns, named types or
  resources (`{ uri, section? }`). `imports` and `brings` make items travel together; `suggests`, `related`, `about`,
  `parent` and `next` pass on part of an item's score.

<!-- include: scripts/docs/example/shared/index.ts#context-decl -->

<!-- include: scripts/docs/example/server/impl.ts#impl-context -->

A dynamic context's `ctx` is the system context (config, LLM, resources, types, log, data folders) plus who is asking
(`ctx.user`, `ctx.time`, and the session when there is one). Keep context focused: a short guide that names its fns
beats a long manual, and the hub budgets what it sends to small models.

**A context folder.** Static context can live in markdown files under the system's `context/` folder instead of the
contract: each file starts with a YAML header between `---` lines holding any context option (`ContextFileHeader`:
`key`, `title`, `description`, `summary` (required), `fns`, `imports`, `choices`, `parent`, `next`, `inject`, `tags`,
`visible`, …), and the rest of the file is the content. `key` is a stable, readable name people never see
(`notes.guide.adding`); it is never taken from the path, so a file can move or be renamed and the hub keeps updating the
same record with its links, stats and embeddings.

```md
---
key: guide
title: Notes guide
description: Where to start with notes.
summary: The index of the notes guide; pick the part you need.
question: How do I keep and find notes?
when: When the person wants to write down, change or look up a note.
lastModified: 2026-11-28
askedBy: system
choices:
  - to: notes/guide.adding
    when: You are adding or editing a note.
---
Notes are plain markdown. Use fn:notes/add to add one, or read [adding notes](context:notes/guide.adding).
```

`harness system build` checks the folder and fails with `file:line:col` problems on a header that doesn't match, a
duplicate key, a link to a fn or context that doesn't exist (in the header, and `context:` / `fn:` references in the
body), a context that imports itself in a cycle, and a missing summary. `serve` sends the files as the system's context;
with `FNLOOM_CONTEXT_WATCH=true` (development) it watches the folder and sends each saved change to the hub. Keep each
item to one idea with a short summary, start with a shallow index whose `choices` are worded as decisions, and let a
small model walk the graph a step at a time instead of reading one long list.

### How do I write a context item as one question?

The hub treats every context item as the answer to one question, and searches compare a request's meaning with each
item's question (or with its content, when it has none). So the question is how an item is found, and how the hub
tells that two items say the same thing. Give every item, in the contract or in a context file's header:

- `question`: the one question it answers, worded the way someone who needs it would ask, ending with its only `?`
  ("How do I keep a fn's results in a table?"). Not a title ("Tables"), and not two questions joined ("What is a
  table, and how do I add one?").
- `when`: the situations it is for, written for a model that decides whether to read it ("When the person asks to
  change how a fn retries."). Start with "When", and name what the request would be about rather than the words it
  would use.
- `lastModified`: when its text last changed, in ms since the epoch (`Date.parse('2026-11-28')`); a context file may
  write the date (`2026-11-28`) or an ISO time. Change it with the text. Without it the hub uses when it first saw
  this version of the item. Of two items that say the same thing, the older is the one marked as a possible duplicate.
- `askedBy` (optional): who would ask it. `system` for how a piece of software or the harness works or is used (a
  system's guides are this), `person` for a person's own life, work or choices, `research` for a fact that could be
  looked up.

**One item per question.** When an item answers several questions (how to declare a thing, and how to test it, and
what goes wrong), write one item for each, and keep them together with links: a short overview item whose `imports`
name the others loads them all, each item's `fns` bring what its answer needs, and `parent`, `next` and `choices` let a
model walk from one to the next. The hub's metadata model splits a hub item that answers several questions on its own
(an admin can ask it to split a system's item too, which hides the original), so a system that writes one item per
question keeps control of its own wording.

**What the hub does with them.** Every item has a status: `active` (in use), `hidden`, `pending_approval` (an admin
chose to approve new context from systems first, in Admin › Context › Review), `pending_removal` (a new contract no
longer declares it; it keeps working until an admin confirms the removal), `not_applicable` and `pending_plan` (the
questions of plans `hub/ctx_plan` makes), and `staged` (context a plan's research found and cited, waiting for the
person to approve the plan). A decision model compares a new or changed item with its nearest neighbours and flags
possible duplicates and contradictions for Review.

**Staged context and the `plan` origin.** A plan's research reads with read fns and stages what context lacks as items
with status `staged` and origin `{ type: 'plan', plan, research, sources }`: `plan` is the `hub/ctx_plan` run, `research`
the run that staged it, and `sources` at least one cited source (a web page with the read's run, a file with its system,
instance, path and lines, another read's result, an item already in context, or the person). The hub checks every
cited run is a finished read of that research before it stages the item, and checks the item against context itself
(new, updates, conflicts or duplicate). Staged items are never searched, loaded or shown to a model until the person
approves the plan. A system never writes a staged item or a `plan` origin itself; what a system does is answer reads
well: give URLs, paths with line ranges and stable text, so a research run can cite them.
