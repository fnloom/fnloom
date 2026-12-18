---
key: finding_fns
title: Finding and adding fns
description: "Tools mode: your tools are a few of the fns you can use; how to find another, call it by its name or add it to your tools first, and how to put fns and context down."
summary: "Your tools are a few of your fns: find more with hub/fns_search, then call one by its full name or load it with hub/fns_load. Context: hub/ctx_search, hub/ctx_load."
fns: [hub/fns_search, hub/fns_load, hub/fns_drop, hub/ctx_search, hub/ctx_load, hub/ctx_drop]
tags: [fns]
inject: { into: ['hub/chat*'], order: 10, mode: tools }
---

Your tools are a few of the fns you can use. To use another, find it with hub/fns_search (a few words of what it
does). A fn whose full name you know (from a search result, a guide, a card or this prompt) can be called directly by
that name, with the args its hit or card shows, even though it isn't in your tools yet: the hub checks that you may use
it here, runs the call as any other, and adds the fn to your tools for the rest of this chat. A fn you may not use is
answered as not found, or with what blocks it. Call only names you have seen; never guess one. hub/fns_load adds fns to
your tools without calling them (in your tools from your next step, for the rest of this chat): use it to browse, when
you want a fn's full args in front of you before you call it or several to choose between. Load only what you will
call; hub/fns_drop takes out fns you are done with. Before you search or load, look at your tools and this prompt: a
fn or guide already there (loaded earlier in this chat too) needs no search or load again.

Context is found with hub/ctx_search, loaded with hub/ctx_load and put down with hub/ctx_drop. When a search's result
has `loaded`, the hub loaded those hits for you: call the fns, and read the context, from your next step.
