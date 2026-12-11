# Schedule

Runs fns later by themselves, once or repeating, as the person who scheduled them, and tells them how each run went.

## What you can ask

- "Every weekday at 8, summarize my calendar for the day."
- "Remind me on Friday at 3 to send the report."
- "Pause the weekly export until next month."
- "What ran overnight and did anything fail?"

## What it needs

- Nothing to set up. Its config page sets limits: the shortest gap between runs, how many schedules a person may have,
  and how long history is kept.

## Limits

- A scheduled run does only what the person may do, and asks the way their own call would, unless they allow its runs
  to go ahead.
- A run missed while the hub was down still runs if it is no later than the grace time on its config page.
