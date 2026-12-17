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
that; give them to an agent (`tools: [hub.fns.ctx_plan]`) or depend on them like any other hub fn:

- **Finding:** `hub/ctx_search` compares a request with each item's question (`semanticOver: 'content'` compares with
  the text instead), returns items in use (`active` and `pending_removal`), and with `returnNotApplicable: true` also
  the questions a plan ruled out. A hit carries its question and, for an answered question, its answer in short.
  `groups` narrows to some context groups (and those under them); `plan` (a `hub/ctx_plan` run) to one plan's context:
  its questions and the existing items it relies on. `hub/ctx_load` and `hub/ctx_crawl` load what was found. No search
  a model makes returns `staged` items (context a plan's research found, waiting for approval).
- **Planning:** `hub/ctx_plan` turns a request (`description`, with optional `limits`: `openQuestions` 60, `depth` 6,
  `minutes` 10, `cost` 2 dollars by default) into a decision tree: the questions that must be answered before the work
  can be planned, each with options, and the questions each option raises. Every question is a context item (named
  like `hub/plan.q-1a2b3c4d`), shared between plans. The person answers on the plan's card; `hub/ctx_plan_get` reads
  the plan as it is now (or as markdown), `hub/ctx_answer` picks options for the person when they answer in the chat
  (questions under options not picked become `not_applicable`, each with why), and `hub/ctx_plan_expand` plans deeper
  under one question or writes its options again after its answer changed. Planning needs the plan and decision models.
- **Review (admins):** `hub/ctx_review` lists possible duplicates, contradictions, items waiting for approval and items
  waiting for their removal to be confirmed; `hub/ctx_status` approves, hides, restores or confirms the removal of up
  to 200 items; `hub/ctx_merge` keeps one of two duplicates and hides the other; `hub/ctx_not_duplicate` clears a
  wrong flag for good; `hub/ctx_reextract` fills an item's question and `when` again with the metadata model (splitting
  it when it answers several questions); `hub/ctx_new_status_get` and `hub/ctx_new_status_set` read and choose what new
  context from systems and documents starts as.
