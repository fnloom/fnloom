# Embedder

The EmbeddingGemma service as the hub's embedder: it turns text into vectors so search by meaning works across
context, resources and records.

## What it does for you

- "Find the notes about the migration plan", even when they never say "migration".
- Search by meaning in Context, Resources and Data.

## What it needs

- The address of a running EmbeddingGemma service (`FNLOOM_EMBEDDER_URL`, or on its config page).
- An admin picks it as the model search finds meaning with: Admin › Models › Roles › Search meaning.

## Limits

- It has no fns of its own: the hub uses it for search.
- Embedding happens when things are added or changed, so a large first import takes a while.
