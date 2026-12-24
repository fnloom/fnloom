### Resources

A system can **serve resources**: things with a URI that the hub lists, indexes, searches, shows and hands to the LLM
(files, pages, records). The implementation's optional `resources` is a `ResourceProvider`:

- `roots()`: the roots it serves (`{ uri, name, description, index: 'all' | 'on-read' | 'none', ignore, watch }`).
- `list(uri, cursor?)`: a page of stats under a URI (`{ items, cursor? }`; `cursor` absent on the last page).
- `stat(uri)`: what is known without reading (`ResourceStat`: name, type, mime, `format` for picking a sectioner
  and a viewer, size, modified time, and a `version` that changes whenever the content does), or `undefined`.
- `read(uri, want)`: `want` lists `text`, `links` and `bytes`; small text goes inline (`{ inline }`), large text and
  bytes by `ContentRef`.
- `watch(uris, onChange)`, optional: report changes until the returned function is called.

URIs are absolute (`notes://all/n1`, `file:///…`) and belong to the system whose root contains them. Every reader
goes through the hub (`ctx.resources.text(uri)` from any system), which routes each URI to the system that serves it.
Build readers on `@aeye/resources` where they fit; the fs system serves folders this way. Get its registry from
`createDocumentRegistry()` (`@fnloom/sdk/server/documents`), which reads Excel workbooks (`.xlsx`) and PDFs safely, under
limits, and throws a `DocumentError` saying why when it can't. Read files that come from outside your system in a process
of their own: pass `createDocumentRegistry(undefined, { apart: files })`, where `files` is a `FileProcess`
(`@fnloom/sdk/server/file-process`) whose entry is your `server/main.ts`, and have that entry call `serveDocumentJob`
when `fileRole()` says it was started for a file (`systems/web/server/main.ts` does this). Close `files` when the system
stops.

A file a fn keeps with the hub (`hub/resource_import`, a file it sends) is the run's person's, seen by them and the admins
until they share it. `ctx.resources` reads a `hub://resources/…` URI as the run's person: one they may not see reads as
missing. Keep a file made for a stored record under `<your system>/<record id>/` (`path`): people who see a record everyone
sees also see the files its value holds (a field, a link or an embed, not a mention in prose) and those kept under its id, and a shared copy that names its original in a
`sharedFrom` field also gives the files made of the original as it was shared.

Serve resources for things that live outside the hub (files, pages, an external store); records of a stored type
need none, since the hub already keeps and searches them (**Stored types and the data system**). The fs system is the
reference provider (`systems/fs/server/resources.ts`).

### Embedders

An **embedder** is a model provider's embedding model (**Model providers**): a model with `capabilities:
['embedding']` (text) or `['imageEmbedding']` (images) and its vectors' `dimensions`, whose vectors come from the aeye
provider's `embed`. There is no `embedders` section: a contract or implementation that still has one is refused when
it is built or served. The ollama system (`systems/ollama`, whose offered embedding models such as EmbeddingGemma are
embedders) is the reference. An admin chooses which embedders the
index uses (Admin › Models › Roles › Search meaning), and instances serving the same model pool into one embedder
(**Model providers**).

### Sectioners

A **sectioner** is a way of cutting resources into sections for search and context, offered to people as a choice for
matching resources. Declare it with `sectioner({ description, match })`, where `match` picks resources by `format`,
`mime`, a `glob` over the URI, or a `form` (`table` for any spreadsheet's tables). Implement it as
`async (text, stat) => sections`. Section keys must come from structure (a heading path, a symbol name), never from
position, so they survive edits: make them with `sectionKeys(paths)`, which joins each outline path with ` > ` and
numbers repeats (` ~2`) the same way the hub's own sectioners do.

**Context source kinds.** A system can bring a kind of *context source*: files the hub imports into a context group and
keeps in step (the Context page's Sources tab). Declare it in the contract's `sources`, by kind, with a
`SourceKindDecl`: `label`, `about`, the `schedules` it supports (`manual`, `periodic`, `live`), `connect` when its
sources sign in, and `location`, the fields the add-source wizard asks for in order. A field marked `pick` is chosen
from values the system gives (`choices`, one level of a tree at a time, `more: true` on a value with more inside);
`multiple` lets the person choose several (the location keeps them one per line, `locationValues` reads them).
`perInstance: true` is for a system with many instances (fs on several machines): the hub asks which instance first
(`location.instance`, among those the person may use), sends every call for the source to that instance, and expects
each pick value to start with one of that instance's root names, so a person only picks under roots they may see.
`startRules` gives the file rules a new source starts with (types, `exclude` patterns like `**/node_modules/**`).
Implement each kind in `sources` with `list` (a page of at most 1000 files from the source's top; `next` while there
are more, a `cursor` on the last page, `incremental` when only changes are listed), `read` (one file's bytes; refuse
one over `maxBytes`), `choices`, and for `live` a `watch` that calls `ctx.changed()`. fs's own kind, `fs`, is the
worked example: `systems/fs/server/sources.ts`.
