The hub is a system too, named `hub`, declared with the same SDK as the contract `hub` (`import { hub } from
'@fnloom/sdk'`). Systems use it like any other contract: depend on its fns (`deps: { ask: hub.fns.ask_user }`), give
them to agents (`tools: [hub.fns.search_resources]`), use its types as fields (`hub.types.ContentRef`,
`hub.types.LongText`), declare agents with its `llm` kind (`agent()` does), and refer to its sectioners. The hub's
fns cover searching and loading fns and context, following runs, asking people, resources, context, memory, metrics
and configuration (admin fns are tagged `admin` and run only for admins).

This is the hub contract as the SDK declares it now:

<!-- generate: hub-contract -->

### Which hub fns work with context questions, statuses and plans?

Every context item is the answer to one question, with a status (**Context and commands**). These hub fns work with
that; give them to an agent (`tools: [hub.fns.plan]`) or depend on them like any other hub fn:

- **Finding:** `hub/ctx_search` compares a request with each item's question (`semanticOver: 'content'` compares with
  the text instead), returns items in use (`active` and `pending_removal`), and with `returnNotApplicable: true` also
  the questions a plan ruled out. A hit carries its question and, for an answered question, its answer in short.
  `groups` narrows to some context groups (and those under them); `plan` (a `hub/plan` run) to one plan's context:
  its answered questions, the context its research found and added, the existing items it relies on and its summary
  item, never what it discarded or replaced. `hub/ctx_load` and `hub/ctx_crawl` load what was found. No search a model
  makes returns `staged` items (context a plan's research found, waiting for approval).
- **Planning:** `hub/plan` turns a request (`description`, with optional `limits`: `openQuestions` 60, `depth` 6,
  `minutes` 10, `cost` 2 dollars by default) into a decision tree: the questions that must be answered before the work
  can be planned, each with options, and the questions each option raises. Every question is a context item (named
  like `hub/plan.q-1a2b3c4d`), shared between plans. The person answers on the plan's card; `hub/plan_get` reads
  the plan as it is now (or as markdown), `hub/ctx_answer` picks options for the person when they answer in the chat
  (questions under options not picked become `not_applicable`, each with why), and `hub/plan_expand` plans deeper
  under one question or writes its options again after its answer changed. Planning needs the plan and decision models.
  Planning is first class in a chat: the hub's own context item `hub/planning` (injected into `hub/chat*`) tells the
  chat agents when to plan, what a plan is, which buttons the person presses (Open on the plan's card; Plans on the
  Context page), how research and approving work, and brings `hub/plan` into their tools from the first step;
  `hub/plan_research` and the rest are named there for loading when needed.
  Both take `model` to plan with another model this time: a model the person may use, by its id as the hub lists it,
  or a model category; one the hub doesn't offer, or one zero data retention rules out, is refused before the run
  starts, with why.
  `hub/plan` also takes `research`: the options of a research (`sources`, `systems`, `target`, and optionally
  `guidance`, `model`, `limits`; `hub/plan_research`'s args without the plan and its question), checked before
  planning starts. Once the plan is done (its result comes back to the caller at once), `hub/plan_research` starts as
  a child of the plan's run with those options and waits on its approval card like any research; the plan records it
  in `research` as `waiting`, then `running` and how it ended (`stopped`, with why, when it was denied or its options
  refused). `research.model` is the plan agent's; `model` is the planner's. The plan fns lost their `ctx_` with this
  (`hub/ctx_plan` was the old name of `hub/plan`, `hub/ctx_plan_research` of `hub/plan_research`, and so on): the
  store migration renames them in stored runs, chat messages, policies, approvals and item switches.
- **Research:** `hub/plan_research` runs the plan agent (`hub/plan_agent`, an agent only the hub runs: its
  visibility is `none`, so no model's search, API index or load offers it, and a model that names it is refused with
  what to call instead) on a plan, or on one question of it
  (`focus`): it reads with the read fns of the systems chosen (`systems`: `"all"`, or a list with instances), searches
  the context chosen (`sources`: all, some `groups`, or none), and stages what the plan needs that context lacks into
  `target` with the plan agent on `model` when given (a model the person may use, else its settings' or the Plan agent
  role's), each item citing its sources, within `limits` (minutes, dollars, items staged, questions added, and
  `perSource` caps such as `{ web: { calls: 40 } }`; anything over the admin's ceilings is lowered, and `notes` says
  so). It always asks first: its card says what it reads and where it stages, and the person may change everything but
  the plan and its question before approving. The plan agent runs in a chat of its own that may only read: its calls
  keep to the chosen systems and instances, and a source past its cap is refused. Its result counts what it staged
  by class (new, updates, conflicts, duplicate) and the questions it added. `hub/plan_agent_get` and
  `hub/plan_agent_set` (admins) read and change the plan agent's settings (instructions, model, steps, the limits'
  defaults and ceilings, per-source caps, how staged items are checked); each change is a new version of the agent.
- **Approving a plan:** `hub/plan_approve` decides what a plan's research staged, per item (`items`, each with a
  `choice`: `add`, `keep_old`, `use_new`, `keep_both` or `discard`; left out, new → add, updates or conflicts →
  keep_old, duplicate → discard) or all at once (`all: 'new'` or `'all'`). An item staged longer ago than the plan
  agent's re-check days (7) has its web pages and files read again as the person and is checked against context again;
  one that changed waits in `rechecked` (with the diff) until the person approves it again with its name in `confirm`.
  `use_new` hides the existing item it matched (or proposes hiding it to whoever decides for it); `keep_both` links the
  two as related. A model's call adds outside the person's own groups as `pending_approval`, telling the group's
  managers. Approving also answers the research questions the added items inform, links everything to the plan, and
  writes the plan's summary item `hub/plan.p-<hash>` (what was decided and ruled out, the context found and relied on,
  the sources), whose links and choices reach every item: load it, crawl from it (`hub/ctx_crawl`) or search
  `hub/ctx_search { plan }` to carry the plan out, or to try again with the same context. The whole approval is
  undone with its run's turn.
- **The plan viewer's knobs:** `hub/plan_knob` (people only: no model is offered it) changes one open question
  of a plan: `more_options` (the Plan role's model writes options it lacks; what each would raise waits in `later`),
  `condense` (fewer words, alike options merged, the questions under them moved over), `break_up` (two to four plainer
  questions take its place, each matched with context and given its options; it is ruled out while they stand),
  `reword` (simpler words, `options: true` for its options too), `research` (answers with the args to research just
  this question, from the plan's last research), `park` (`not_now` or `dont_know`: open, but out of the plan's
  `decide` count, counted in `parked`; `none` takes it back) and `recommend` (which options and why, into the
  question's notes; it never picks). Each but `research` keeps the question as it was, so `undo` puts back the last
  one. A question that is answered, known before the plan, ruled out or broken up is refused. A question's notes (why
  it matters, pros and cons, pictures, files, comparisons, the recommendation, the knobs used) are people-only: the
  plan viewer reads them, and only the plan agent and the knobs pass any to a model.
- **Review (admins):** `hub/ctx_review` lists possible duplicates, contradictions, items waiting for approval and items
  waiting for their removal to be confirmed; `hub/ctx_status` approves, hides, restores or confirms the removal of up
  to 200 items; `hub/ctx_merge` keeps one of two duplicates and hides the other; `hub/ctx_not_duplicate` clears a
  wrong flag for good; `hub/ctx_reextract` fills an item's question and `when` again with the metadata model (splitting
  it when it answers several questions); `hub/ctx_new_status_get` and `hub/ctx_new_status_set` read and choose what new
  context from systems and documents starts as.
