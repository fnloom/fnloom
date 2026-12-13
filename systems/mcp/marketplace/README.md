# MCP

Use the tools, prompts and resources of MCP servers. Each server added is an instance: its tools become fns, its
prompts become /commands, and its resources can be browsed.

## What you can ask

- "Add the GitHub MCP server and show me what it offers." (an admin: adding a server asks an admin first)
- "Is the docs server connected?"
- "Refresh the tools of the analytics server."

## What it needs

- An admin adds each server, on its config page or from the chat, with its address (or command) and how it signs in. Servers that need a person's own
  account ask each person to sign in.

## Events

What a trigger can react to (Admin › Events turns each on or off):

- For admins: a server connecting, going down, coming back or needing its sign-in fixed; a server saying its tools
  changed, and the hub's copy of them updated.
- A tool call that failed (for whoever can see the run), and a server's question asked of you during a call.
- Your own sign-in to a server, and one that failed.

## Limits

- An admin chooses whether each server is trusted, whether its tools ask first, and how many of its tools are offered.
- What a server's tools can do is up to that server.
