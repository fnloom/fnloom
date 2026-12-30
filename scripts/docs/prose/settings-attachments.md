### Settings

A **setting** is a typed control an admin (or, if allowed, the person or a fn) sets per actor: a user, a group, an
agent, a system or a hub MCP. `setting({ description, type, appliesTo, merge, editableBy? })`:

- `type`: the value's gin type (the admin's form is drawn from it).
- `appliesTo`: the actor kinds it can be set on (`user`, `group`, `agent`, `system`, `mcp`).
- `merge`: how a user's value combines with their groups': `user-wins`, `union`, `intersect` or `most-restrictive`.
- `editableBy`: besides admins, `self` (the person for themselves) and `fns` (fns may set it).

A run reads the effective value for its person with `await ctx.setting(notes.settings.editing)`, typed, or `undefined`
when nothing is set; always handle `undefined` with a safe default.

<!-- include: scripts/docs/example/shared/index.ts#setting -->

### Attachments

An **attachment** is data a fn adds to the assistant message its run belongs to, drawn by the system's renderer for
it (a diff, a chart, a card). Declare it with `attachment({ description, data })`; a run attaches with
`ctx.attach(notes.attachments.note, data, title)`, and the data is checked against the type (wrong data doesn't
compile). Without a renderer the chat shows the data as a plain card. To attach a link instead (a resource, a URL, a
stored file or another run), use `ctx.link({ resource })`, `{ url, title }`, `{ file, title }` or `{ run, title }`.

To **send the person a file** without the model reading it (a build, a PDF, an export of any size), share it with
the hub and link it: `ctx.link({ file: await ctx.files.share(path), title: 'report.pdf' })`, or, for bytes made in
memory, `ctx.link({ file: await ctx.files.upload(bytes, 'application/pdf'), title: 'report.pdf' })`. The hub keeps it as a
resource of the person's and the chat shows it as a download; the model reads only its name, type, size and uri.
Return those details as the fn's result, never the bytes. fs's `fs/send_file` does this for a file under its roots.
