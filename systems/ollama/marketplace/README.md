# Ollama

Runs Ollama on a machine: installs and starts it, pulls and removes models, and offers the ones an admin picks to the
chat's model picker.

## What you can ask

- "Is Ollama running, and which models does it have?"
- "Pull qwen3:8b and offer it in the chat."
- "Remove the models we tried last month to free disk space."

## What it needs

- A machine with room for models (often several gigabytes each); a GPU makes them much faster.
- Nothing installed beforehand: it can download the official Ollama release into its own folder.

## Getting a model

Its config page and its Ollama page list a catalog of models to pull (from aeye, kept current daily): chat, coding,
picture and search models, each with its download size, about how much memory it needs, its context length, what it can
do, and whether it fits this machine and is already installed. One tap pulls one, after an admin approves; any other
model can still be typed by name, with a hint when the name looks like a slip (`embeddinggemma-300m` is
`embeddinggemma`).

## Limits

- Its fns are for admins: installing, starting, stopping, pulling and removing each ask an admin first. A pulled model
  shows in the model picker once an admin offers it.
- Local models answer only as well as the model and the machine allow.
