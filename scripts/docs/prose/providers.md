A system can bring **model providers**: models whose calls run in the system (a GPU box, a private API, a gateway the
hub can't reach). Declare each in the contract with `provider({ description, models })`: every model's id, abilities
(aeye capability names such as `chat`, `tools`, `vision`, `embedding`), context window, prices in USD per million
tokens, and whether it reads a prompt cache. The implementation gives a function that makes the aeye `Provider` for the
current config (made again when the config changes).

```ts
// shared/
.with({ providers: { local: provider({ description: 'Models on our GPU box.', models: [
  { id: 'small', capabilities: ['chat', 'tools', 'streaming'], contextWindow: 32_768, pricing: { input: 0, output: 0 }, caching: false },
] }) } })
// server/
serve(contract, { providers: { local: (ctx) => new OpenAIProvider({ apiKey: ctx.config.key, baseURL: ctx.config.url }) } }, options);
```

While the system is connected the hub registers each provider as `<system>/<provider>` (here `gpu/local`), so its models
can be picked like any other; chat calls stream over the link and embeddings are answered by the provider's `embed`. A
call for a model the contract doesn't declare is refused. The hub prices and records every call from the declared
prices, as it does for its own providers.

This is also how a system brings an **embedder**: a model with `capabilities: ['embedding']` (or `imageEmbedding` for
pictures; `crossModalEmbedding` when text and pictures share one space), its vectors' `dimensions` and the most
characters it reads (`maxInput`) is an embedder the hub's index can use, named `<system>/<model id>`. The old
`embedders` section and `embedder()` builder are gone: a contract or implementation that still has `embedders` is
refused when built or served, with a message pointing here.

An embedding model can also carry, as data the hub applies (never worked out from its name): `prefixes` (`{ document,
query }`, the text the hub puts before each stored document and each search query; leave them out when the service adds
its own), `space` (two models naming the same space with the same dimensions can be an
admin's document and query pair), `version` (the exact build, such as Ollama's digest), and how it takes work
(`maxBatch` inputs and `maxBatchTokens` estimated tokens per call, `concurrency` calls at once). Which embedders the
index uses is an admin's choice (Admin › Models › Roles › Search meaning), not the system's. Instances of one system
that declare the same model id with the same dimensions, prefixes, abilities and version are **one pooled embedder**
(`<system>/<model id>`): the hub spreads batches over them by measured throughput, keeps each request's results in
order, puts searches ahead of indexing and backs off an instance that fails. One that differs is offered on its own as
`<system>/<model id>@<instance>`.

**Runtime providers.** When an admin chooses the models while the system runs (the models a local server has and an
admin offers), declare the provider with `models: 'runtime'` (at most one per contract) and set its models, whole, once
`serve` returned and whenever they change: `await running.models(contract.providers.server, models)`, each model as
`provider()` checks one. Each instance sends it named after itself (`<system>/<instance>`, here `local/desk`), so a
fleet has one provider per instance and the hub routes each one's calls there; its implementation is still the one
function under `providers`. Free models move without another review once the system went live; a price waits for an
admin. The Ollama system is one (`systems/ollama`).

```ts
// shared/
.with({ providers: { server: provider({ description: 'The models an admin offers here.', models: 'runtime' }) } })
// server/main.ts
const running = await serve(contract, impl, options);
await running.models(contract.providers.server, [{ id: 'small:latest', capabilities: ['chat'], contextWindow: 8_192, pricing: { input: 0, output: 0 }, caching: false }]);
```
