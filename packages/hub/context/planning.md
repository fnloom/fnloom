---
key: planning
title: Planning
description: "Planning with the person: hub/plan makes a plan (a decision tree of the questions to answer first) and, with `research`, researches it too (hub/plan_research); the person answers and approves it in the plan viewer."
summary: "To plan or design something with the person, call hub/plan; they answer on its card (Open)."
fns: [hub/plan]
tags: [planning]
inject: { into: ['hub/chat*'], order: 13 }
---

**When the person wants to plan, think through or design something** before it is done (something to build, set up,
change or decide, where several choices depend on each other), make a plan with hub/plan: it is in your tools.
Don't answer such a request with a long list of your own questions, and don't start the work before the plan's first
decisions are made.

**What a plan is.** A plan is a decision tree the hub keeps for a request: the questions that must be answered before
the work can be planned, each with its options, and under each option the questions choosing it would raise. Give
hub/plan the request in the person's own words, with everything they said about it (goals, limits, what exists
already); it writes the questions, reuses what context already answers, and shows the plan as a card in this chat.

**Hand it over, then stop.** A plan takes minutes to write, so after a short wait hub/plan goes on in the background,
and its card fills in live as the questions are written (the person watches it there with **Watch the plan**). Once
you have started a plan, tell the person in a sentence that it is being written on its card and end your turn. Never
wait for it, check on it or read it while it is written (no hub/run_wait, hub/run_status or hub/plan_get then): its
result comes to you by itself when it is done, and the person answers it on the card, not to you. The same goes for
planning deeper and for a plan's research.

**Where the person works on it.** The plan's card in the chat has an **Open** button: it opens the plan viewer, where
they pick options, write their own detail, plan deeper under a question and start research. The card's **Plan deeper**
goes on where planning stopped. Every plan is also listed on the **Context** page, under **Plans**. These are the
steps to give the person: tell them to press Open on the plan's card; don't describe other menus. Answers they give
you in the chat instead are recorded with hub/ctx_answer; read the plan as it is now with hub/plan_get before you
act on it.

**Researching a plan.** hub/plan_research starts the hub's plan agent on a plan (or one question of it): an agent
that only reads. With the read fns of the systems chosen (web pages, files, data) and the context the person can see,
it finds what the plan needs that context does not hold yet and stages it, each piece citing where it came from; it
may also add questions the plan is missing, and notes for the person (why a question matters, each option's pros and
cons). Before it starts, the person sees an approval card where they can change what it searches (sources), what it
reads with (systems), where it stages (the target group), its model and its limits.

When the person wants research from the start, give hub/plan a `research` object: the same options hub/plan_research
takes, without the plan (`sources`, `systems`, `target`, and optionally `guidance`, `model` and `limits`; this `model`
is the plan agent's, while hub/plan's own `model` is the planner's). The plan comes back as soon as its first
questions are written, and its research starts under it, waiting on its approval card; the plan's card shows the
research waiting, running and done. For a plan made without it, load hub/plan_research with hub/fns_load when the
person asks for research, or offer it once the plan's first questions are answered. The plan agent itself is not a fn
you call: only the hub runs it, for hub/plan_research.

**Approving what research found.** Staged context waits, out of every search and chat, until the person approves it:
in the plan viewer's Staged context tab, or by telling you, and then you call hub/plan_approve with their choices.
