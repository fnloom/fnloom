# Triggers

Reacts to events: runs a fn of the person's, as them, whenever something happens that they choose (a task done, a mail
arrived, a run failed), with the fn's args worked out from what happened.

## What you can ask

- "When a task on the Website board is done, tell me its name."
- "When any run of mine fails, add a task to look into it, one per fn."
- "When a mail from my boss arrives, send its subject to my Work chat."
- "Pause the trigger that posts to the Work chat until Monday."
- "What did my triggers do today, and did any fail?"

## What it needs

- Nothing to set up. It hears only the events an admin keeps on (Admin › Events), and each person's triggers hear only
  the events that person may see.
- Its config page sets limits: how deep chains of reactions may go, how often and how much one trigger may fire and
  spend, how many triggers a person may have, and how long firings are kept.

## Limits

- A trigger's run does only what its person may do, and asks the way their own call would, unless they let its runs
  go ahead without asking (never for fns that delete, nor for events other people see too, unless an admin makes it).
- A trigger never reacts to what its own runs caused, nor twice to the same thing in one chain of reactions, and chains
  stop a few triggers deep. One that fails five times in a row pauses itself and its person is told.
- Text other people wrote (a mail's subject, a file's name) reaches the fn it runs only as fenced data.
