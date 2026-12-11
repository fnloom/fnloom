# Ollama

Runs Ollama on a machine: installs and starts it, pulls and removes models, and offers the ones an admin picks to the
chat's model picker.

## What you can ask

- "Is Ollama running, and which models does it have?"
- "Pull qwen3:8b and offer it in the chat."
- "Remove the models nobody uses to free disk space."

## What it needs

- A machine with room for models (often several gigabytes each); a GPU makes them much faster.
- Nothing installed beforehand: it can download the official Ollama release into its own folder.

## Limits

- Installing, starting, stopping, pulling and removing ask first.
- Local models answer only as well as the model and the machine allow.
