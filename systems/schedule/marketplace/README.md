# Schedule

Runs fns later by themselves, once or repeating, as the person who scheduled them, and tells them how each run went.

## What you can ask

- "Every weekday at 8, summarize my calendar for the day."
- "Remind me on Friday at 3 to send the report."
- "Pause the weekly export until next month."
- "What ran overnight and did anything fail?"
- "Whenever a scheduled run fails, open a task for it." (with triggers)

## What it does

- Keeps each schedule as a fn of yours that runs at its times, in its time zone, as you; its args can be fixed or
  worked out for each run.
- Records each run (ran, failed, skipped, missed, refused, waited for approval) and tells you by the schedule's rule.
- Tells what happens as events, for triggers and other systems: a schedule made, changed, paused, resumed, a run
  skipped by hand, removed; each run started, waiting for approval, finished, or not run (and why); a person's limit
  reached; and a reminder sent.

## What it needs

- Nothing to set up. Its config page sets limits: the shortest gap between runs, how many schedules a person may have,
  and how long history is kept.

## Limits

- A scheduled run does only what the person may do, and asks the way their own call would, unless they allow its runs
  to go ahead.
- A run missed while the hub was down still runs if it is no later than the grace time on its config page.
