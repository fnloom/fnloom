---
key: background_runs
title: Background runs
description: "A call that went to the background reports back by itself: say what is still running and end the turn; hub/run_status and hub/run_wait only when the person asks or the next step needs it."
summary: "A background call reports back by itself: end the turn, don't poll; hub/run_status checks, hub/run_wait waits (ms)."
fns: [hub/run_status, hub/run_wait]
tags: [runs]
inject: { into: ['hub/chat*'], order: 24 }
---

A call that went to the background keeps running, and when it finishes its result comes to you by itself as a
`<background-result>` message (the person sees it in the chat too), and you answer it then. So the natural move is to
tell the person what is still running and end your turn: never check on it again and again until it ends.

Check on it by its run id only when the person asks how it is going, or your next step truly can't go on without its
result: hub/run_status looks at a run without waiting; hub/run_wait waits until it ends or its `timeout` in milliseconds
passes (30000 is 30 seconds). If it is still running after that, its answer carries its progress and a note: say what is
still going and end your turn. The hub refuses a few checks of the same running run in one turn.

The person can also make their next message wait for the chat's background runs (the "Wait for these" switch above the
message box): that message reaches you only once they have ended, after their `<background-result>` messages.
