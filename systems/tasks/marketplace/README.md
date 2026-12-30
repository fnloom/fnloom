# Tasks

Tasks for people and agents: boards, plans with parents and dependencies, work that is ready now, the order it goes
in, and how long it really takes.

## What you can ask

- "Plan the website relaunch as tasks: copy and design first, then the build, then publish."
- "What can be worked on now?"
- "Work through the relaunch plan, two tasks at a time."
- "What's holding up the build?"
- "What sets the finish date, and what is running late?"
- "How long will the release notes take? Base it on the last ones."
- "Whenever a task on the launch board is overdue, tell me." (with hooks)

## What it does

- Keeps tasks with a state, priority, due date, estimates and actuals, one assignee (a person, an agent, a chat, a
  Claude Code session, or someone outside the hub), on a board.
- Relates tasks: parent and children, "blocks", related, duplicate, repeat, and "found while doing". A link that would
  make a loop is refused, saying which links form it.
- Works out what is blocked and what is ready, groups the rest into levels that can run at once, and finds the
  critical path and each task's slack.
- Lets agents claim a task for a while, renew the claim while they work, and complete it with the result. A task type
  can list checks that must pass before it is done, and send agents' work to review.
- Suggests estimates from finished tasks like the new one: the same type, the same assignee, similar wording.
- Keeps its pages live: an open board, list, tree, graph, gantt or task shows what agents, executors and other people
  changed within 15 seconds (and as soon as you come back to the tab), without a reload. It waits while you drag a
  card or answer a prompt.
- Tells what happens to tasks as events, for hooks and other systems to react to: a state change (and done, failed,
  cancelled, sent to review), a new assignee, unblocked and ready, due soon, overdue and its scheduled time, claims
  taken, released and run out, links, comments and attachments, executor runs, levels and repeats, a board paused or
  its people changed, and a spend cap or an agent's cap reached.

## What it needs

- Nothing to set up. Its config page sets limits: how long a claim lasts, how many changes an agent may make per run
  and per day, and which executor targets people may use.

## Limits

- Agents make and change tasks without asking, up to the limits above; new task types and categories they propose wait
  for a person's approval.
- One person's hub gets everything, agents and executors included. Boards shared with other people and groups need
  fnloom Pro.
- Executors are kept in this version; starting them when a task is ready comes next.
