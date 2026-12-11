# Claude Code

A fleet of Claude Code sessions on a computer of yours: start them in folders, message them, answer what they ask,
and follow their tasks. It can also bring Claude's agents, skills and MCP servers into the hub.

## What you can ask

- "Start a Claude Code session in the api project and ask it to fix the failing tests."
- "What is the session in the website folder doing now?"
- "Answer its question: yes, use the new endpoint."
- "Import my Claude skills so the chat can use them."

## What it needs

- Claude Code installed on the computer it runs on, signed in (a claude.ai plan or an `ANTHROPIC_API_KEY`).
- The folders sessions may start in, chosen on its config page, and a model and permission mode for new sessions.
- To give sessions this hub's tools: a hub MCP (Admin › Hub MCP) with "Let the Claude system give its sessions these
  tools" on, picked on its config page. The hub gives each session the MCP's address and a short-lived token of its
  own, renewed while it runs; nothing is pasted. Only the sessions of the person the MCP runs as get its tools, and
  each tool call is a hub run with its approvals.

## Limits

- It runs on each machine it is installed on (one instance per machine), where Claude Code is installed and signed
  in; its sessions work on that machine's files.
- Sessions work inside their folders with the permission mode you pick; importing asks first.
- What a session costs is what your Claude plan or key is charged.
