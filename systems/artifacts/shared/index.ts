/**
 * The artifacts system's contract (`shared/`). An artifact is a document,
 * diagram, sheet, deck or HTML page that a model and a person write together in a form we own (Markdown, Mermaid, JSON
 * cells, Markdown slides, HTML), kept as one record of the person's (`artifacts/Artifact`), checked on every change,
 * drawn as pictures for the model to look at, and exported as hub resources the person downloads (PDF, Word, HTML, SVG,
 * PNG, XLSX, CSV, PowerPoint). A person may share a copy into the shared library (`artifacts/SharedArtifact`).
 *
 * - **Shared fns**: create, read, list, search, edit, rewrite, check, render, export, import, versions, diff, revert,
 *   remove, share, unshare, copy. Every write returns the artifact's check.
 * - **Document ops**: an outline and section reads, replaces, inserts and moves by section key (the heading path).
 * - **Diagram ops**: an outline of a diagram's nodes and edges.
 * - **Sheet ops** by A1 range on IronCalc: outline, read a grid, set, clear, fill, rows, columns, format, sheets, names,
 *   sort, charts (drawn by widgets), check with assertions, and a range as a table for charts.
 * - **Deck ops** by slide id: outline, read, replace, insert, move, remove, notes, style.
 * - **Page ops** by CSS selector: outline, read and edit elements; pages are shown in a sandboxed frame.
 * - **Embeds**: Mermaid and widget fences in documents; widgets draw live in the app (`widgets/draw`) and are frozen
 *   into exports as pictures. Diagrams are drawn by the web system's browser when it is there (`web/render`), else by
 *   a pure renderer for the common types.
 * - **Templates**: an artifact with slots ({{client}}, {{#each items}}) and a guide, found by `templates`, set by
 *   `template_set` and made into new artifacts by `from_template` (`slots.ts`, `slot-fill.ts`).
 * - **The client**: a card in the chat for every write, and the Artifacts page (`/s/artifacts/library`): the list, and
 *   one artifact's source editor beside its live preview, with versions and downloads.
 */
import { agents, context, fn, g, hub, imageAction, system, type } from '@fnloom/sdk';
import { CHART_LEGENDS, MAX_CHART_COLOURS, widgets } from '@fnloom/system-widgets';
import { web } from '@fnloom/system-web';
import { images } from '@fnloom/system-images';
import { GinObjTypeDef, ResultTable } from '@fnloom/core';
import { ginAs } from '@fnloom/sdk';
import { SHEET_CHARTS } from './sheet.ts';
import { BORDER_SIDES, BORDER_STYLES, CELL_FONTS, COMPARE_OPS, ICON_SETS, TABLE_LOOKS } from './sheet-style.ts';
import {
  ArtifactShape, ArtifactView, Before, BuiltKind, Check, Exported, ExpectArg, Format, IdArg, Kind, RenderedImage, SharedShape, SlotInfo, TEMPLATE_USES, TemplateInfo, Written,
} from './types.ts';

import { ArtifactsConfig, CONFIG_ACTIONS } from './config.ts';
import { artifactsEvents } from './events.ts';

export * from './config.ts';
export * from './types.ts';
export * from './embeds.ts';
export * from './sheet.ts';
export * from './sheet-style.ts';
export * from './sheet-look.ts';
export * from './sandbox.ts';

/** A chart series' colour. */
const ChartColourArg = g.text({ pattern: '^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$' });
/** The sheet a range is on, when the range doesn't name it. */
const SheetArg = g.field(g.optional(g.text({ minLength: 1, maxLength: 31 })), { docs: 'The sheet, when the range doesn\'t name it (default the first).' });
/** What a cell holds as typed. */
const CellValue = g.or([g.num(), g.bool(), g.text()]);
/** A colour. */
const ColourArg = g.text({ pattern: '^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$' });
/** What a sheet write returns: the artifact, its check, how many cells changed and a note. */
const SheetWritten = g.obj({ artifact: ArtifactView, check: Check, changed: g.num({ min: 0, whole: true }), note: g.optional(g.text()) });
/** A rule's look on the cells it matches. */
const RuleStyleArg = g.field(g.obj({ fill: g.optional(ColourArg), color: g.optional(ColourArg), bold: g.optional(g.bool()) }), { docs: 'What a matching cell gets: fill, text color (#rrggbb), bold.' });
/** A conditional formatting rule. */
const SheetRuleArg = g.or([
  g.obj({ kind: g.literal('scale'), colors: g.field(g.list(ColourArg, { minLength: 2, maxLength: 3 }), { docs: 'Low to high: 2 colours, or 3 with a middle one.' }) }),
  g.obj({ kind: g.literal('bar'), color: g.optional(ColourArg) }),
  g.obj({ kind: g.literal('icons'), set: g.enum(ICON_SETS) }),
  g.obj({ kind: g.literal('compare'), op: g.enum(COMPARE_OPS), value: g.or([g.num(), g.text({ maxLength: 200 })]), value2: g.field(g.optional(g.or([g.num(), g.text({ maxLength: 200 })])), { docs: 'between: the upper end.' }), style: RuleStyleArg }),
  g.obj({ kind: g.literal('text'), contains: g.text({ minLength: 1, maxLength: 200 }), style: RuleStyleArg }),
  g.obj({ kind: g.enum(['top', 'bottom']), count: g.num({ min: 1, max: 1000, whole: true }), percent: g.optional(g.bool()), style: RuleStyleArg }),
  g.obj({ kind: g.enum(['duplicates', 'blanks', 'errors', 'above-average', 'below-average']), style: RuleStyleArg }),
  g.obj({ kind: g.literal('formula'), formula: g.field(g.text({ minLength: 2, maxLength: 1000 }), { docs: 'True for a cell to match, written for the range\'s first cell: =$C2>1000.' }), style: RuleStyleArg }),
]);
/** One sheet in an outline. */
const SheetOutlineShape = g.obj({
  name: g.text(), used: g.text(), cells: g.num({ min: 0, whole: true }), formulas: g.num({ min: 0, whole: true }), errors: g.num({ min: 0, whole: true }),
  header: g.list(g.text()), charts: g.list(g.obj({ title: g.text(), type: g.text(), range: g.text() })),
  frozen: g.optional(g.obj({ rows: g.optional(g.num({ min: 0, whole: true })), cols: g.optional(g.num({ min: 0, whole: true })) })),
  looks: g.field(g.optional(g.text()), { docs: 'What else the sheet has: merged cells, hidden rows and columns, rules, tables, validations, notes, links, protection.' }),
});
/** A range as a table (what widgets draw). */
const SheetTable = ginAs(ResultTable);
/** A slide, by id. */
const SlideArg = g.field(g.text({ minLength: 1, maxLength: 60 }), { docs: 'The slide\'s id, from artifacts/deck_outline.' });
/** A slide's layout. */
const LayoutArg = g.field(g.optional(g.enum(['title', 'content', 'two-column', 'section', 'image', 'quote', 'blank', 'three-column', 'comparison', 'big-number', 'agenda', 'title-image'])), { docs: 'title, content (default), two-column, three-column, comparison, section, image, title-image, quote, big-number, agenda or blank.' });
/** A slide's own look, set on deck_replace_slide and deck_insert_slide (null removes what the slide had). */
const SlideLookArgs = {
  background: g.field(g.optional(g.nullable(g.text({ minLength: 1, maxLength: 500 }))), { docs: 'The slide\'s own background: a colour (#0f172a), a gradient (gradient:#0f172a,#1e3a8a) or a picture\'s resource uri (hub://…). null removes it.' }),
  dim: g.field(g.optional(g.nullable(g.num({ min: 0, max: 0.9 }))), { docs: 'Darkens a picture background, 0 to 0.9 (0.4 is a good start). null removes it.' }),
  color: g.field(g.optional(g.nullable(g.text({ minLength: 4, maxLength: 7 }))), { docs: 'The slide\'s text colour, #rrggbb. null removes it.' }),
  align: g.field(g.optional(g.nullable(g.enum(['left', 'center']))), { docs: 'left or center. null removes it.' }),
};
/** A CSS selector. */
const SelectorArg = g.field(g.text({ minLength: 1, maxLength: 500 }), { docs: 'A CSS selector (#id, .class, tag, main h2, [data-x="y"]).' });
/** How a share or unshare is undone: the shared copy as it was (null when the share made it). */
const SharedBefore = g.obj({ id: g.text(), value: g.nullable(SharedShape) });
/** The library a list or search looks in. */
const LibraryArg = g.field(g.optional(g.enum(['mine', 'shared'])), { docs: 'mine (default: the person\'s own) or shared (copies people shared with everyone).' });

/** The Artifacts page's segment (`/s/artifacts/library`, one artifact at `/s/artifacts/library/<id>`). */
export const LIBRARY_PAGE = 'library';

/** A person's artifact, as the hub keeps it. */
export const Artifact = type({
  description: 'A document (Markdown), diagram (Mermaid), sheet (JSON cells), deck (Markdown slides) or HTML page a person keeps in their artifacts library, made and edited in chats: its title, kind, source, tags, the chat and run that made it, and its last check.',
  shape: ArtifactShape,
  display: { label: 'Artifact', plural: 'Artifacts', icon: 'file', color: '#6366f1', title: 'title', subtitle: 'kind' },
  // each artifact is its owner's; the hub searches the title, the one-line about and the text without markup
  // the artifact.* events say what a change means, so no record events
  records: { shape: 'table', owner: 'person', search: { text: ['title', 'about', 'text'], embed: true }, events: false },
});

/** A copy of an artifact a person shared with everyone: the shared library. */
export const SharedArtifact = type({
  description: 'A copy of an artifact a person shared into the shared library, which everyone who uses artifacts sees: the artifact as it was when shared (or shared again), who shared it and which of their artifacts it came from.',
  shape: SharedShape,
  display: { label: 'Shared artifact', plural: 'Shared artifacts', icon: 'users', color: '#0ea5e9', title: 'title', subtitle: 'kind' },
  // everyone's; a copy, so the sharer's own artifact stays theirs (decision artifacts-sharing)
  records: { shape: 'table', owner: 'shared', search: { text: ['title', 'about', 'text'], embed: true }, events: false },
});

// ── Templates: the named types a slot may have beside gin's own ──

/** Markdown put in as it is written. */
export const Markdown = type({
  description: 'Markdown over many lines: a template slot of this type is put in as markup, not as plain text. Its input is a growing text area.',
  shape: g.text(),
  display: { label: 'Markdown', icon: 'text' },
});
/** An amount of money. */
export const Money = type({
  description: 'An amount of money as a number (1200.5): a template slot of this type is written with its currency.',
  shape: g.num(),
  display: { label: 'Money', icon: 'hash' },
});
/** A picture the hub holds. */
export const Picture = type({
  description: 'A picture kept as a resource (hub://resources/…, or images:rec_… for one of the images library): a template slot of this type is drawn as the picture.',
  shape: g.text({ minLength: 1, maxLength: 1000 }),
  display: { label: 'Picture', icon: 'image' },
});

/** A template's slots, as args take them and fns give them. */
const SlotsType = ginAs(GinObjTypeDef);
/** Values for a template's slots, by name. */
const SlotValues = g.record(g.any());
/** An invoice's slots, for examples. */
const INVOICE_SLOTS = {
  name: 'obj',
  props: {
    client: { docs: 'Who it is for', type: { name: 'text' } },
    due: { docs: 'When it is due', type: { name: 'date' } },
    items: { docs: 'What is billed', type: { name: 'list', generic: { V: { name: 'obj', props: { name: { type: { name: 'text' } }, price: { type: { name: 'artifacts/Money' } } } } } } },
    note: { docs: 'A closing note', type: { name: 'optional', generic: { T: { name: 'hub/LongText' } } } },
  },
};

/** Words for a phase, the same for one run and for a group. */
const phases = (active: string, done: string, failed: string, many: string) => ({
  active: { one: active, many: `${many}…` },
  retry: { one: active, many: `${many} again…` },
  done: { one: done, many },
  failed: { one: failed, many: `${many} failed` },
});

const WRITE = { mode: 'write' as const, writes: ['artifacts/Artifact' as const] };
const READ = { mode: 'read' as const, free: true, reads: ['artifacts/Artifact' as const, 'artifacts/SharedArtifact' as const] };

const DOC_EXAMPLE = '# Launch plan\n\n## Goals\n\n- Ship the beta to 50 people by **March 1**.\n\n## Timeline\n\n```mermaid\nflowchart LR\n  A[Beta] --> B[Feedback] --> C[Launch]\n```\n';
const DIAGRAM_EXAMPLE = 'flowchart TD\n  A[Order placed] --> B{In stock?}\n  B -->|yes| C[Ship]\n  B -->|no| D[Back-order]\n';
const SHEET_EXAMPLE = '{"sheets": [{"name": "Budget", "cells": {"A1": "Item", "B1": "Cost", "A2": "Rent", "B2": 1200, "A3": "Food", "B3": 450, "A4": "Total", "B4": "=SUM(B2:B3)"}, "styles": {"A1:B1": {"bold": true}, "B2:B4": {"format": "$#,##0.00"}}}]}';
const DECK_EXAMPLE = '---\ntitle: Spring launch\ntheme: light\n---\n\n<!-- layout: title -->\n# Spring launch\n\nPlan and timeline\n\n---\n\n# Goals\n\n- Beta to 50 people by March 1\n- Weekly feedback\n\n<!-- notes: Keep this short. -->\n';
const PAGE_EXAMPLE = '<!doctype html>\n<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Tip calculator</title><style>body{font-family:sans-serif;margin:2rem}</style></head>\n<body><h1>Tip</h1><input id="bill" type="number" value="40"> <output id="tip"></output>\n<script>const bill=document.getElementById("bill");const out=document.getElementById("tip");function show(){out.textContent=(bill.value*0.18).toFixed(2);}bill.oninput=show;show();</script></body></html>\n';

/** The artifacts system's contract. */
export const artifacts = system('artifacts', {
  description: 'Documents, diagrams, spreadsheets, slide decks and small HTML pages the person keeps in their artifacts library, checked on every change, rendered to images and exported as PDF, Word, Excel, PowerPoint, CSV, HTML, SVG or PNG.',
  about: [
    'Artifacts: documents (Markdown), diagrams (Mermaid), sheets (spreadsheets with formulas), decks (slides written as Markdown) and pages (small self-contained HTML pages and apps) that you and the person write together and keep in their artifacts library, linked to the chat that made them.',
    'Make one with artifacts/create and change it with artifacts/edit (exact find and replace), the ops of its kind (doc_*, sheet_*, deck_*, page_*) or artifacts/rewrite. Every change returns a check; fix any error it lists.',
    'artifacts/render draws a page, slide or sheet as a picture to look at with hub/resource_send (after big layout changes); artifacts/export makes the file the person downloads (PDF, Word, XLSX, CSV, PowerPoint, HTML, SVG, PNG). artifacts/share puts a copy in the shared library for everyone.',
    'Reach for it when the person wants a document, report, plan, diagram, spreadsheet, budget, presentation or small web page or tool to keep, edit, share or download, rather than an answer in the chat. Load the context item artifacts/guide before the first one.',
  ].join(' '),
  groups: [
    { name: 'artifacts', title: 'Artifacts', description: 'Make, read, find, change, check, render, export and share the person\'s artifacts.' },
    { name: 'documents', title: 'Documents', description: 'Read and change a Markdown document by its sections.' },
    { name: 'diagrams', title: 'Diagrams', description: 'Read a Mermaid diagram\'s nodes and edges.' },
    { name: 'sheets', title: 'Sheets', description: 'Read and change a spreadsheet by A1 range: cells, formulas, rows, columns, formats, borders, merged cells, conditional formatting, table looks, dropdowns, notes, links, protection, sheets, names, sorting and charts.' },
    { name: 'decks', title: 'Decks', description: 'Read and change a slide deck by slide id: slides, layouts, notes, each slide\'s own background, and the deck\'s look and brand (footer, numbers, logo).' },
    { name: 'pages', title: 'Pages', description: 'Read and change an HTML page by CSS selector.' },
    { name: 'templates', title: 'Templates', description: 'Find templates, make artifacts from them, and make an artifact a template with slots.' },
  ],
  // every picture the app shows offers to put it in a document (the client's `imageActions`)
  contributes: [imageAction({ name: 'put_in_document', label: 'Put in a document', icon: 'file', description: 'Ask the agent to put the picture in one of your documents or decks.' })],
  // artifacts are hub records; outputs are kept and read as hub resources; versions come from the hub; widgets and the
  // web system's browser draw what is embedded
  grants: {
    // and it tells the hub what happens to artifacts (events)
    hub: ['data', 'fns', 'resources', 'events'],
    calls: [hub.fns.record_versions.name, hub.fns.resource_import.name, hub.fns.resource_read.name, widgets.fns.draw.name, web.fns.render.name, images.fns.read.name],
  },
  pages: [
    { segment: LIBRARY_PAGE, title: 'Artifacts', description: 'Your documents, diagrams, sheets, decks and pages, and the shared library: open one to edit it beside a live preview, see its versions, download or share it.', icon: 'file', nav: 'main', component: 'LibraryPage' },
  ],
  // its config page (client/ArtifactsConfig.vue): the renderers checked, and the machine's settings shown and changed
  configComponent: { component: 'ArtifactsConfig', mode: 'replace', actions: ['artifact_defaults', 'check_renderers'] },
})
  // nothing is needed to start: an empty config keeps the machine's settings
  .with({ types: { Artifact, SharedArtifact, Markdown, Money, Picture }, config: ArtifactsConfig, actions: CONFIG_ACTIONS, events: artifactsEvents })
  .with({
    fns: {
      create: fn({
        group: 'artifacts',
        description: 'Make a new artifact in the person\'s library: a document (Markdown), a diagram (Mermaid), a sheet (a spreadsheet), a deck (slides in Markdown) or a page (one self-contained HTML file), from its source. Returns its id and a check of the source.',
        instructions: [
          'Use it when the person wants something to keep: a document (report, plan, letter, notes, guide, write-up), a diagram (flowchart, sequence, class, state, ER, gantt, pie, mind map, timeline), a sheet (budget, tracker, table of numbers with formulas), a deck (presentation, slides) or a page (a small web page, calculator, game or tool that runs in the browser). For a quick answer they won\'t keep, just answer in the chat.',
          '`source` is the whole text: Markdown for a document; Mermaid for a diagram (no ``` fence around it); for a sheet our JSON workbook ({"sheets": [{"name": "Budget", "cells": {"A1": "Item", "B1": "Cost", "A2": "Rent", "B2": 1200, "B3": "=SUM(B2:B2)"}}]}), CSV text, or "" for an empty sheet to fill with artifacts/sheet_set; for a deck Markdown slides separated by --- lines (see artifacts/guide); for a page one HTML file with its styles and scripts inline and nothing loaded from the web.',
          'A document may hold diagrams as ```mermaid fences and widgets as ```widget fences with JSON ({"widget": "widgets/sales_by_month"} for a saved widget, or {"spec": {…}} inline); pictures only as hub resource uris (![chart](hub://resources/…)) or an image of the images library as ![caption](images:<image id>) (always its current picture), never web URLs. Maths as $…$ or $$…$$ (LaTeX). YAML front matter may set title, author, date, paper (a4 or letter) and theme (classic or modern).',
          'When the person has a kind of artifact they make again and again (they say "my", "our" or "the usual" one, or a template), look for a template first with artifacts/templates and make it with artifacts/from_template.',
          '`title` names it in the library and on exports; `about` is one line on what it is for.',
          'The result has the artifact\'s id (keep it for later changes) and a check: when the check lists errors, fix them now with artifacts/edit. The person sees a card with a preview, Open and Download in the chat; tell them it is in their Artifacts.',
        ].join(' '),
        args: g.obj({
          kind: g.field(BuiltKind, { docs: 'document, diagram, sheet, deck or page.' }),
          title: g.field(g.text({ minLength: 1, maxLength: 200 }), { docs: 'What it is called.' }),
          source: g.field(hub.types.LongText, { docs: 'The whole source: Markdown, Mermaid, a JSON workbook or CSV, Markdown slides, or HTML.' }),
          about: g.field(g.optional(g.text({ maxLength: 500 })), { docs: 'One line on what it is for.' }),
          tags: g.field(g.optional(g.list(g.text({ minLength: 1, maxLength: 40 }))), { docs: 'Short lowercase labels.' }),
        }),
        returns: Written,
        undo: Before,
        examples: [
          { args: { kind: 'document', title: 'Launch plan', source: DOC_EXAMPLE, about: 'Goals and timeline for the spring launch.' }, note: 'A document with a diagram in it.' },
          { args: { kind: 'diagram', title: 'Order flow', source: DIAGRAM_EXAMPLE }, note: 'A diagram on its own: Mermaid with no fence.' },
          { args: { kind: 'sheet', title: 'Home budget', source: SHEET_EXAMPLE }, note: 'A sheet: cells by A1 address, formulas start with =.' },
          { args: { kind: 'deck', title: 'Spring launch', source: DECK_EXAMPLE }, note: 'A deck: slides separated by --- lines.' },
          { args: { kind: 'page', title: 'Tip calculator', source: PAGE_EXAMPLE }, note: 'A page: one HTML file, everything inline.' },
        ],
        status: phases('Writing {args.title}…', 'Wrote {output.artifact.title}', 'Writing {args.title} failed', 'Writing {n} artifacts'),
        effects: WRITE,
        // the artifact's card (its preview, Open, downloads) is for the person: never folded into a group or the Dense line
        ungrouped: true,
        tags: ['artifacts', 'write'],
      }),
      read: fn({
        group: 'artifacts',
        description: 'Read an artifact\'s source text, a window of lines at a time (1-based line numbers), optionally as an earlier version.',
        instructions: 'Use it before changing an artifact, so a find in artifacts/edit is copied exactly. For a long document read its outline first (artifacts/doc_outline) and then one section (artifacts/doc_read_section). `offset` is the first line (default 1) and `limit` how many lines (default 400); `more` says there is more after `to`. `version` reads an earlier version (see artifacts/versions). The text comes as it is, without line numbers.',
        args: g.obj({
          id: IdArg,
          offset: g.field(g.optional(g.num({ min: 1, whole: true })), { docs: 'The first line to read (1-based).' }),
          limit: g.field(g.optional(g.num({ min: 1, max: 2000, whole: true })), { docs: 'How many lines.' }),
          version: g.field(g.optional(g.num({ min: 1, whole: true })), { docs: 'An earlier version to read.' }),
        }),
        returns: g.obj({ artifact: ArtifactView, source: hub.types.LongText, from: g.num({ min: 1, whole: true }), to: g.num({ min: 0, whole: true }), lines: g.num({ min: 0, whole: true }), more: g.bool(), version: g.num({ min: 1, whole: true }) }),
        deps: { versions: hub.fns.record_versions },
        examples: [{ args: { id: 'rec_01JDOC0000000000000000000' } }, { args: { id: 'rec_01JDOC0000000000000000000', offset: 401, limit: 400 }, note: 'The next window of a long one.' }],
        status: phases('Reading {args.id}…', 'Read {output.artifact.title}', 'Reading {args.id} failed', 'Reading {n} artifacts'),
        effects: READ,
        tags: ['artifacts', 'read'],
      }),
      list: fn({
        group: 'artifacts',
        description: 'The person\'s artifacts, newest change first, optionally of one kind or with one tag.',
        instructions: 'Use it to see what the person has ("my documents", "the budget sheet from last week"). To find one by what it is about, use artifacts/search. `library` shared lists the copies people shared with everyone (read and export them like any artifact; artifacts/copy makes one the person\'s own to change). An item with `template` is a template: artifacts/templates lists those with their slots. Page with `cursor`.',
        args: g.obj({
          kind: g.field(g.optional(Kind), { docs: 'Only this kind.' }),
          tag: g.field(g.optional(g.text({ minLength: 1 })), { docs: 'Only artifacts with this tag.' }),
          library: LibraryArg,
          limit: g.field(g.optional(g.num({ min: 1, max: 50, whole: true })), { docs: 'How many (default 20).' }),
          cursor: g.field(g.optional(g.text()), { docs: 'From a previous page.' }),
        }),
        returns: g.obj({ items: g.list(ArtifactView), cursor: g.optional(g.text()) }),
        examples: [{ args: {} }, { args: { kind: 'diagram', limit: 10 }, note: 'The ten newest diagrams.' }],
        status: phases('Listing artifacts…', 'Listed artifacts', 'Listing artifacts failed', 'Listing artifacts'),
        effects: READ,
        tags: ['artifacts', 'read'],
      }),
      search: fn({
        group: 'artifacts',
        description: 'Find the person\'s artifacts by words and meaning in their title, about line and text, best match first, each with the document section that matches best.',
        instructions: 'Use it when the person refers to an artifact by what it is about ("the onboarding doc", "my notes on pricing"). Each hit has the artifact and, for a document, the key of the section that matches best: read it with artifacts/doc_read_section.',
        args: g.obj({
          query: g.field(g.text({ minLength: 1 }), { docs: 'Words to look for.' }),
          kind: g.field(g.optional(Kind), { docs: 'Only this kind.' }),
          library: LibraryArg,
          limit: g.field(g.optional(g.num({ min: 1, max: 20, whole: true })), { docs: 'How many (default 8).' }),
        }),
        returns: g.obj({ hits: g.list(g.obj({ artifact: ArtifactView, section: g.optional(g.text()), snippet: g.text() })) }),
        examples: [{ args: { query: 'pricing plan' } }],
        status: phases('Searching artifacts for {args.query}…', 'Searched artifacts for {args.query}', 'Searching artifacts failed', 'Searching artifacts'),
        effects: READ,
        tags: ['artifacts', 'read'],
      }),
      edit: fn({
        group: 'artifacts',
        description: 'Change an artifact\'s source by exact find and replace, one or more edits applied in order. Returns the new version and its check.',
        instructions: [
          'Use it for small changes: a word, a line, a paragraph, a node of a diagram. Read the source first (artifacts/read or artifacts/doc_read_section) and copy each `find` exactly, with enough of the text around it to match one place only.',
          'An edit whose find matches nothing, or several places without `all: true`, is refused with which edit and why, and nothing is changed: fix that edit and send them again.',
          'For a whole section use artifacts/doc_replace_section; to change most of it, artifacts/rewrite. Pass `expect` (the version you read) so a change someone made meanwhile isn\'t lost.',
          'Check the result: fix any error it lists. Render (artifacts/render) only after big layout changes.',
        ].join(' '),
        args: g.obj({
          id: IdArg,
          edits: g.field(g.list(g.obj({
            find: g.field(g.text({ minLength: 1 }), { docs: 'The exact text to replace.' }),
            replace: g.field(g.text(), { docs: 'What goes in its place (may be empty).' }),
            all: g.field(g.optional(g.bool()), { docs: 'Replace every place it matches.' }),
          }), { minLength: 1, maxLength: 20 }), { docs: 'The edits, applied in order.' }),
          expect: ExpectArg,
        }),
        returns: g.obj({ artifact: ArtifactView, check: Check, replaced: g.list(g.num({ min: 0, whole: true })) }),
        undo: Before,
        examples: [
          { args: { id: 'rec_01JDOC0000000000000000000', edits: [{ find: 'by **March 1**', replace: 'by **March 15**' }], expect: 3 } },
          { args: { id: 'rec_01JDIA0000000000000000000', edits: [{ find: 'B -->|no| D[Back-order]', replace: 'B -->|no| D[Back-order]\n  D --> E[Notify customer]' }] }, note: 'A new node in a diagram.' },
        ],
        status: phases('Editing {args.id}…', 'Edited {output.artifact.title}', 'Editing {args.id} failed', 'Editing {n} artifacts'),
        effects: WRITE,
        ungrouped: true,
        tags: ['artifacts', 'write'],
      }),
      rewrite: fn({
        group: 'artifacts',
        description: 'Replace an artifact\'s whole source (and optionally its title, about line or tags). Returns the new version and its check.',
        instructions: 'Use it when most of the text changes, or for a small diagram. For a small change use artifacts/edit; for one section of a document, artifacts/doc_replace_section. Pass `expect` (the version you read). The old text stays as an earlier version (artifacts/versions, artifacts/revert).',
        args: g.obj({
          id: IdArg,
          source: g.field(hub.types.LongText, { docs: 'The whole new source.' }),
          title: g.field(g.optional(g.text({ minLength: 1, maxLength: 200 })), { docs: 'A new title.' }),
          about: g.field(g.optional(g.text({ maxLength: 500 })), { docs: 'A new about line.' }),
          tags: g.field(g.optional(g.list(g.text({ minLength: 1, maxLength: 40 }))), { docs: 'New tags (replacing the old).' }),
          expect: ExpectArg,
        }),
        returns: Written,
        undo: Before,
        examples: [{ args: { id: 'rec_01JDIA0000000000000000000', source: DIAGRAM_EXAMPLE, expect: 2 } }],
        status: phases('Rewriting {args.id}…', 'Rewrote {output.artifact.title}', 'Rewriting {args.id} failed', 'Rewriting {n} artifacts'),
        effects: WRITE,
        ungrouped: true,
        tags: ['artifacts', 'write'],
      }),
      check: fn({
        group: 'artifacts',
        description: 'Check an artifact\'s source: Mermaid parse errors with their line, widget and picture embeds, maths, front matter and headings. Every write already returns this.',
        instructions: 'Use it to see what is wrong with an artifact you didn\'t just change. Errors come first, each with its line; fix them with artifacts/edit.',
        args: g.obj({ id: IdArg }),
        returns: Check,
        examples: [{ args: { id: 'rec_01JDOC0000000000000000000' } }],
        status: phases('Checking {args.id}…', 'Checked {args.id}', 'Checking {args.id} failed', 'Checking artifacts'),
        effects: READ,
        tags: ['artifacts', 'read'],
      }),
      render: fn({
        group: 'artifacts',
        description: 'Draw one page of an artifact as a picture (PNG, kept as a hub resource) so you can look at its layout with hub/resource_send.',
        instructions: [
          'Use it after big layout changes (a new table, diagram or widget, a long rewrite) or when the person asks how it looks; not after every small edit, since each picture costs prompt room. Look only once the check is clean.',
          'A document is drawn as its PDF pages (`page` picks one, default 1; `pages` in the result says how many there are); a deck one slide at a time (`page` is the slide number); a diagram as one picture; a sheet as a picture of a range (`range`, default the whole used range of `sheet` with its charts); a page as the browser shows it (this needs the web system). `width` is in pixels (default 1024).',
          'Then call hub/resource_send with the picture\'s uri to see it, and fix what looks wrong (overflowing tables, diagrams too small to read, a heading alone at the bottom of a page).',
        ].join(' '),
        args: g.obj({
          id: IdArg,
          page: g.field(g.optional(g.num({ min: 1, whole: true })), { docs: 'The page or slide to draw (1-based).' }),
          width: g.field(g.optional(g.num({ min: 400, max: 1600, whole: true })), { docs: 'The picture\'s width in pixels.' }),
          range: g.field(g.optional(g.text({ minLength: 1 })), { docs: 'A sheet: the A1 range to draw.' }),
          sheet: SheetArg,
        }),
        returns: g.obj({ images: g.list(RenderedImage), pages: g.num({ min: 1, whole: true }), check: Check, note: g.optional(g.text()) }),
        deps: { importResource: hub.fns.resource_import, drawWidget: widgets.fns.draw, renderPage: web.fns.render, readImage: images.fns.read },
        examples: [{ args: { id: 'rec_01JDOC0000000000000000000', page: 2 } }],
        status: phases('Rendering {args.id}…', 'Rendered {args.id}', 'Rendering {args.id} failed', 'Rendering artifacts'),
        effects: { mode: 'read', reads: ['artifacts/Artifact'], keeps: ['resources'] },
        // heavy (drawing, rendering) and needs nothing of this instance (artifacts are hub records, files hub resources):
        // on the system's worker replicas when it has some
        routing: { to: 'replicas' },
        tags: ['artifacts', 'read'],
      }),
      export: fn({
        group: 'artifacts',
        description: 'Make a file of an artifact for the person to download: a document as PDF, Word (docx), HTML, Markdown or a PNG of one page; a diagram as SVG, PNG, PDF or Mermaid (mmd); a sheet as Excel (xlsx), CSV, JSON or a PNG of a range; a deck as PDF, PowerPoint (pptx), HTML, Markdown or a PNG of one slide; a page as HTML, or PDF or PNG (drawn by the web system). Kept as a hub resource with a download link.',
        instructions: [
          'Use it when the person wants the file ("send me a PDF", "a Word version", "an image of the diagram"). The result is a hub resource: tell the person its name; the card in the chat has a Download button, and the Artifacts page too.',
          'Widgets in a document are drawn with their data as it is now, and frozen into the file. Exporting the same version again gives the same file without making it again.',
          'Only when the person asks for the file in a folder on their machine, save the resource there with fs/save_resource (its uri and the path).',
        ].join(' '),
        args: g.obj({
          id: IdArg,
          format: g.field(Format, { docs: 'document: pdf, docx, html, md, png; diagram: svg, png, pdf, mmd; sheet: xlsx, csv, json, png; deck: pdf, pptx, html, md, png; page: html, pdf, png.' }),
          page: g.field(g.optional(g.num({ min: 1, whole: true })), { docs: 'For a document or deck as png: the page or slide (default 1).' }),
          range: g.field(g.optional(g.text({ minLength: 1 })), { docs: 'A sheet as png: the range to draw.' }),
          sheet: g.field(g.optional(g.text({ minLength: 1, maxLength: 31 })), { docs: 'A sheet as csv or png: which sheet (default the first).' }),
          charts: g.field(g.optional(g.enum(['native', 'picture'])), { docs: 'A deck as pptx: charts over sheet ranges as editable PowerPoint charts (native, the default) or as pictures.' }),
        }),
        returns: Exported,
        deps: { importResource: hub.fns.resource_import, drawWidget: widgets.fns.draw, renderPage: web.fns.render, readImage: images.fns.read },
        examples: [{ args: { id: 'rec_01JDOC0000000000000000000', format: 'pdf' } }, { args: { id: 'rec_01JDIA0000000000000000000', format: 'svg' } }, { args: { id: 'rec_01JSHE0000000000000000000', format: 'xlsx' } }, { args: { id: 'rec_01JDEC0000000000000000000', format: 'pptx' } }],
        status: phases('Exporting {args.id} as {args.format}…', 'Exported {output.name}', 'Exporting {args.id} failed', 'Exporting artifacts'),
        effects: { mode: 'read', reads: ['artifacts/Artifact'], keeps: ['resources'] },
        // heavy (drawing, rendering) and needs nothing of this instance (artifacts are hub records, files hub resources):
        // on the system's worker replicas when it has some
        routing: { to: 'replicas' },
        tags: ['artifacts', 'read'],
      }),
      import: fn({
        group: 'artifacts',
        description: 'Make an artifact from a file: a Word document, PDF or Markdown file becomes a document; a Mermaid file (.mmd) a diagram; an Excel file (.xlsx) or CSV a sheet; an HTML file a page (or with kind document, a document). Says what the import left out.',
        instructions: 'Use it when the person gives a file to work on as an artifact ("turn this docx into a document I can edit", "open this spreadsheet"). `uri` is a hub resource (an upload: hub://resources/uploads/…) or a file a system serves (file:///…). Word and PDF are read through the hub\'s own Markdown form of the file, so layout, comments and tracked changes are left out; an Excel file keeps its sheets, cells, formulas, number formats, widths and named ranges but not its charts or pictures (`lost` says what). Check the result and tidy what came out badly.',
        args: g.obj({
          uri: g.field(g.text({ minLength: 1 }), { docs: 'The resource to import.' }),
          kind: g.field(g.optional(BuiltKind), { docs: 'The kind to make; worked out from the file when left out.' }),
          title: g.field(g.optional(g.text({ minLength: 1, maxLength: 200 })), { docs: 'Its title; the file\'s name when left out.' }),
        }),
        returns: g.obj({ artifact: ArtifactView, check: Check, lost: g.list(g.text()) }),
        deps: { readResource: hub.fns.resource_read },
        undo: Before,
        examples: [{ args: { uri: 'hub://resources/uploads/2026-11-30/proposal.docx' } }],
        status: phases('Importing {args.uri}…', 'Imported {output.artifact.title}', 'Importing {args.uri} failed', 'Importing artifacts'),
        effects: WRITE,
        ungrouped: true,
        tags: ['artifacts', 'write'],
      }),
      versions: fn({
        group: 'artifacts',
        description: 'An artifact\'s versions, newest first: each with its number, when, who or which run made it, and its size.',
        instructions: 'Use it when the person asks what changed or wants an earlier version. Compare two with artifacts/diff, read one with artifacts/read and `version`, and go back with artifacts/revert.',
        args: g.obj({ id: IdArg, limit: g.field(g.optional(g.num({ min: 1, max: 50, whole: true })), { docs: 'How many (default 20).' }) }),
        returns: g.obj({ items: g.list(g.obj({ version: g.num({ min: 1, whole: true }), change: g.text(), at: g.timestamp(), by: g.optional(g.text()), run: g.optional(g.text()), title: g.text(), size: g.num({ min: 0, whole: true }) })) }),
        examples: [{ args: { id: 'rec_01JDOC0000000000000000000' } }],
        status: phases('Listing versions of {args.id}…', 'Listed versions of {args.id}', 'Listing versions failed', 'Listing versions'),
        deps: { versions: hub.fns.record_versions },
        effects: READ,
        tags: ['artifacts', 'read'],
      }),
      diff: fn({
        group: 'artifacts',
        description: 'What changed in an artifact\'s source between two versions, as a unified diff (lines starting - were removed, + were added).',
        instructions: 'Use it to say what changed ("what did you change?", "how is it different from yesterday?"). `to` is the current version when left out.',
        args: g.obj({
          id: IdArg,
          from: g.field(g.num({ min: 1, whole: true }), { docs: 'The older version.' }),
          to: g.field(g.optional(g.num({ min: 1, whole: true })), { docs: 'The newer version (default the current).' }),
        }),
        returns: g.obj({ diff: hub.types.LongText, added: g.num({ min: 0, whole: true }), removed: g.num({ min: 0, whole: true }) }),
        examples: [{ args: { id: 'rec_01JDOC0000000000000000000', from: 2 } }],
        status: phases('Comparing versions of {args.id}…', 'Compared versions of {args.id}', 'Comparing versions failed', 'Comparing versions'),
        deps: { versions: hub.fns.record_versions },
        effects: READ,
        tags: ['artifacts', 'read'],
      }),
      revert: fn({
        group: 'artifacts',
        description: 'Bring back an earlier version of an artifact as its newest version (nothing is lost: the version it replaces stays in its history).',
        instructions: 'Use it when the person wants an earlier version back. Find the number with artifacts/versions.',
        args: g.obj({ id: IdArg, version: g.field(g.num({ min: 1, whole: true }), { docs: 'The version to bring back.' }) }),
        returns: Written,
        undo: Before,
        examples: [{ args: { id: 'rec_01JDOC0000000000000000000', version: 2 } }],
        deps: { versions: hub.fns.record_versions },
        status: phases('Reverting {args.id} to version {args.version}…', 'Reverted {output.artifact.title}', 'Reverting {args.id} failed', 'Reverting artifacts'),
        effects: WRITE,
        ungrouped: true,
        tags: ['artifacts', 'write'],
      }),
      remove: fn({
        group: 'artifacts',
        description: 'Delete an artifact from the person\'s library (its versions stay in the hub; undo brings it back).',
        instructions: 'Use it only when the person asks to delete an artifact. Say which one you removed.',
        args: g.obj({ id: IdArg }),
        returns: g.obj({ removed: g.bool(), title: g.text() }),
        undo: Before,
        examples: [{ args: { id: 'rec_01JDOC0000000000000000000' } }],
        status: phases('Deleting {args.id}…', 'Deleted {output.title}', 'Deleting {args.id} failed', 'Deleting artifacts'),
        effects: { mode: 'delete', writes: ['artifacts/Artifact'] },
        tags: ['artifacts', 'delete'],
      }),
      share: fn({
        group: 'artifacts',
        description: 'Share a copy of one of the person\'s artifacts into the shared library, where everyone who uses artifacts can find, read, download and copy it. Sharing the same artifact again updates its shared copy.',
        instructions: 'Use it only when the person asks to share an artifact with others ("share the budget with the family"). The shared copy is separate: later changes to their own artifact are not seen until they share it again, and others change only their own copies (artifacts/copy). The result is the shared copy; artifacts/unshare takes it away.',
        args: g.obj({ id: IdArg }),
        returns: g.obj({ shared: ArtifactView, updated: g.bool() }),
        undo: SharedBefore,
        examples: [{ args: { id: 'rec_01JSHE0000000000000000000' } }],
        status: phases('Sharing {args.id}…', 'Shared {output.shared.title}', 'Sharing {args.id} failed', 'Sharing artifacts'),
        effects: { mode: 'write', writes: ['artifacts/SharedArtifact'], reads: ['artifacts/Artifact'] },
        tags: ['artifacts', 'write'],
      }),
      unshare: fn({
        group: 'artifacts',
        description: 'Take a shared copy out of the shared library (only the person who shared it can). Their own artifact is not touched.',
        instructions: '`id` is the shared copy\'s id, or the id of the person\'s own artifact it was shared from.',
        args: g.obj({ id: IdArg }),
        returns: g.obj({ removed: g.bool(), title: g.text() }),
        undo: SharedBefore,
        examples: [{ args: { id: 'rec_01JSHA0000000000000000000' } }],
        status: phases('Unsharing {args.id}…', 'Unshared {output.title}', 'Unsharing {args.id} failed', 'Unsharing artifacts'),
        effects: { mode: 'delete', writes: ['artifacts/SharedArtifact'], reads: ['artifacts/Artifact'] },
        tags: ['artifacts', 'delete'],
      }),
      copy: fn({
        group: 'artifacts',
        description: 'Make the person\'s own copy of an artifact (one from the shared library, or one of their own), which they can then change. Returns the copy and its check.',
        instructions: 'Use it when the person wants to change something from the shared library ("make me a copy of the shared budget"), or to start a new artifact from an old one. `title` names the copy (default the same title).',
        args: g.obj({ id: IdArg, title: g.field(g.optional(g.text({ minLength: 1, maxLength: 200 })), { docs: 'The copy\'s title.' }) }),
        returns: Written,
        undo: Before,
        examples: [{ args: { id: 'rec_01JSHA0000000000000000000', title: 'Our budget' } }],
        status: phases('Copying {args.id}…', 'Copied to {output.artifact.title}', 'Copying {args.id} failed', 'Copying artifacts'),
        effects: { mode: 'write', writes: ['artifacts/Artifact'], reads: ['artifacts/Artifact', 'artifacts/SharedArtifact'] },
        ungrouped: true,
        tags: ['artifacts', 'write'],
      }),
      // ── Templates ──
      templates: fn({
        group: 'templates',
        description: 'The templates the person can make artifacts from: their own and the shared library\'s, each with its kind, category, guide and slots.',
        instructions: 'Use it before making something the person may have a template for, and when they ask for one by name. Then make the artifact with artifacts/from_template. `query` finds by words and meaning; `from` is mine, shared or all (the default).',
        args: g.obj({
          kind: g.field(g.optional(Kind), { docs: 'Only this kind.' }),
          query: g.field(g.optional(g.text({ minLength: 1 })), { docs: 'Words to look for.' }),
          from: g.field(g.optional(g.enum(['mine', 'shared', 'all'])), { docs: 'Whose templates (default all).' }),
          category: g.field(g.optional(g.text({ minLength: 1 })), { docs: 'Only this category.' }),
        }),
        returns: g.obj({ items: g.list(g.obj({ artifact: ArtifactView, template: TemplateInfo })) }),
        examples: [{ args: {} }, { args: { kind: 'document', query: 'invoice' } }],
        status: phases('Looking for templates…', 'Looked for templates', 'Looking for templates failed', 'Looking for templates'),
        effects: READ,
        tags: ['artifacts', 'read'],
      }),
      template_slots: fn({
        group: 'templates',
        description: 'A template\'s slots: their gin type, each with what it is for, the paths its source uses, the ones it declares and never uses, and the {{…}} in it that are not slots.',
        instructions: 'Use it to see what values artifacts/from_template takes, or what is left to declare after changing a template\'s source. A list\'s fields are written items[].name.',
        args: g.obj({ id: IdArg }),
        returns: g.obj({ slots: g.optional(SlotsType), rows: g.list(SlotInfo), guide: g.optional(g.text()), used: g.list(g.text()), unused: g.list(g.text()), undeclared: g.list(g.text()) }),
        examples: [{ args: { id: 'rec_01JTPL0000000000000000000' } }],
        status: phases('Reading the slots of {args.id}…', 'Read the slots of {args.id}', 'Reading the slots of {args.id} failed', 'Reading slots'),
        effects: READ,
        tags: ['artifacts', 'read'],
      }),
      from_template: fn({
        group: 'templates',
        description: 'Make a new artifact from a template (the person\'s own or a shared one): its slots filled with the values given, or copied for you to write following its guide. Returns the artifact, its check, and the slots still open.',
        instructions: [
          'Look up the template with artifacts/templates. `values` has a field per slot, of the slot\'s type (artifacts/template_slots says more): dates as "2026-03-01", money and numbers as numbers, a list as a list of objects.',
          'With `fill` "values" (the default when values are given) every required slot must have one; a missing or wrong one is refused with its name. Ask the person for what you don\'t know; never make up names, dates or amounts.',
          'With `fill` "model" (the default when no values are given) the template is copied, with any values you do give put in; then follow `next` and `guide` in the result and write what `unfilled` lists with the edit fns of its kind.',
          'The template itself doesn\'t change.',
        ].join(' '),
        args: g.obj({
          template: g.field(g.text({ minLength: 1 }), { docs: 'The template\'s id (rec_…).' }),
          title: g.field(g.text({ minLength: 1, maxLength: 200 }), { docs: 'What the new artifact is called.' }),
          values: g.field(g.optional(SlotValues), { docs: 'The slots\' values, by name.' }),
          fill: g.field(g.optional(g.enum(['values', 'model'])), { docs: 'values: every slot from `values`; model: copy it and write what is open.' }),
          tags: g.field(g.optional(g.list(g.text({ minLength: 1, maxLength: 40 }))), { docs: 'Short lowercase labels (default the template\'s).' }),
        }),
        returns: g.obj({
          artifact: ArtifactView, check: Check,
          unfilled: g.field(g.list(g.text()), { docs: 'The slots still written as {{…}} in it.' }),
          guide: g.optional(g.text()),
          next: g.field(g.optional(g.text()), { docs: 'What to do now.' }),
        }),
        undo: Before,
        examples: [
          { args: { template: 'rec_01JTPL0000000000000000000', title: 'Invoice for Acme', values: { client: 'Acme', due: '2026-03-01', items: [{ name: 'Design', price: 1200 }] } } },
          { args: { template: 'rec_01JTPL0000000000000000000', title: 'March report', fill: 'model' }, note: 'Copied, then written by you from the chat and its guide.' },
        ],
        status: phases('Making {args.title} from a template…', 'Made {output.artifact.title} from a template', 'Making {args.title} failed', 'Making {n} artifacts from templates'),
        effects: { mode: 'write', writes: ['artifacts/Artifact'], reads: ['artifacts/Artifact', 'artifacts/SharedArtifact'] },
        ungrouped: true,
        tags: ['artifacts', 'write'],
      }),
      template_set: fn({
        group: 'templates',
        description: 'Make one of the person\'s artifacts a template (or change or remove its template settings): its slots, the guide on how to fill it, what it gives and its category. Returns the artifact, its check and its slots.',
        instructions: [
          'Use it when the person wants to make something again from an artifact ("save this as a template"). First write the slots into the source where values go (artifacts/edit, artifacts/sheet_set): {{client}} or {{client.name}}; {{#each items}}…{{/each}} to repeat (in a table, each tag on a line of its own around the row; in a sheet, {{#each items}} in the row\'s first cell and {{/each}} in its last, and write a sum over it as a range, =SUM(B2:B2)); {{#if discount}}…{{else}}…{{/if}}. Formatters: {{money total "EUR"}}, {{date due "D MMM YYYY"}}, {{number qty 2}}, {{upper x}}, {{lower x}}, {{list tags ", "}}, and {{json data}} in a page\'s <script>. In a repeat, {{this}} is the item and {{@number}} its place from 1.',
          'Then give `slots`, a gin object type with a field per slot and its docs (what it is for, as the person reads it in the form): {"name": "text"}, "hub/LongText" (many lines), "artifacts/Markdown" (put in as markup), "num", "artifacts/Money", "date", "timestamp", "bool", {"name": "enum", "generic": {"V": {"name": "text"}}, "options": {"values": {"low": "Low"}}}, "artifacts/Picture", "any" (JSON), {"name": "list", "generic": {"V": …}}, a nested "obj", and {"name": "optional", "generic": {"T": …}} for one that may be left out. Or set `detect` to propose slots from the {{…}} in the source (it keeps the ones you give), and correct them after.',
          'Only declared slots are filled; other {{…}} stays as it is, with a warning. `guide` says how to write what isn\'t a slot; a template with a guide and no slots is copied and written. `preview` holds sample values for its picture. `template` null makes it an ordinary artifact again. What you leave out of `template` stays as it was.',
        ].join(' '),
        args: g.obj({
          id: IdArg,
          template: g.field(g.nullable(g.obj({
            slots: g.field(g.optional(SlotsType), { docs: 'The slots, as a gin object type.' }),
            guide: g.field(g.optional(g.text({ maxLength: 2000 })), { docs: 'How to fill or extend it.' }),
            uses: g.field(g.optional(g.enum(TEMPLATE_USES)), { docs: 'What it gives: its content, only its look, or both (default).' }),
            category: g.field(g.optional(g.text({ maxLength: 40 })), { docs: 'One word: invoice, report, pitch.' }),
            preview: g.field(g.optional(SlotValues), { docs: 'Sample values for its picture.' }),
          })), { docs: 'The template settings; null when it is no longer a template.' }),
          detect: g.field(g.optional(g.bool()), { docs: 'Propose slots from the {{…}} in its source.' }),
          expect: ExpectArg,
        }),
        returns: g.obj({ artifact: ArtifactView, check: Check, slots: g.list(SlotInfo) }),
        undo: Before,
        examples: [
          { args: { id: 'rec_01JDOC0000000000000000000', template: { slots: INVOICE_SLOTS, guide: 'Keep the note to two sentences.', category: 'invoice' } } },
          { args: { id: 'rec_01JDOC0000000000000000000', template: { uses: 'both' }, detect: true }, note: 'Propose the slots from its {{…}}.' },
          { args: { id: 'rec_01JDOC0000000000000000000', template: null }, note: 'No longer a template.' },
        ],
        status: phases('Setting the template {args.id}…', 'Set the template {output.artifact.title}', 'Setting the template {args.id} failed', 'Setting templates'),
        effects: WRITE,
        ungrouped: true,
        tags: ['artifacts', 'write'],
      }),
      // ─── Documents ───
      doc_outline: fn({
        group: 'documents',
        description: 'A document\'s outline: every heading with its section key, level, words and embeds, and the total words. A cheap map of a long document.',
        instructions: 'Use it before reading or changing part of a long document. Each section\'s `key` is its heading path ("Results > Q3"); pass it to artifacts/doc_read_section, artifacts/doc_replace_section, artifacts/doc_insert or artifacts/doc_move_section. "(root)" is the text before the first heading.',
        args: g.obj({ id: IdArg }),
        returns: g.obj({
          artifact: ArtifactView,
          title: g.optional(g.text()),
          words: g.num({ min: 0, whole: true }),
          preamble: g.num({ min: 0, whole: true }),
          sections: g.list(g.obj({ key: g.text(), level: g.num({ min: 1, max: 6, whole: true }), heading: g.text(), words: g.num({ min: 0, whole: true }), embeds: g.num({ min: 0, whole: true }) })),
        }),
        examples: [{ args: { id: 'rec_01JDOC0000000000000000000' } }],
        status: phases('Outlining {args.id}…', 'Outlined {output.artifact.title}', 'Outlining {args.id} failed', 'Outlining documents'),
        effects: READ,
        tags: ['artifacts', 'read'],
      }),
      doc_read_section: fn({
        group: 'documents',
        description: 'One section of a document as Markdown (its heading and text, with its sub-sections unless `children` is false).',
        instructions: 'Use it to read part of a long document before changing it. `section` is a key from artifacts/doc_outline ("Results > Q3"), or a heading\'s text when only one heading has it, or "(root)" for the text before the first heading.',
        args: g.obj({
          id: IdArg,
          section: g.field(g.text({ minLength: 1 }), { docs: 'The section key.' }),
          children: g.field(g.optional(g.bool()), { docs: 'With its sub-sections (default true).' }),
        }),
        returns: g.obj({ section: g.text(), markdown: hub.types.LongText, words: g.num({ min: 0, whole: true }), version: g.num({ min: 1, whole: true }) }),
        examples: [{ args: { id: 'rec_01JDOC0000000000000000000', section: 'Timeline' } }],
        status: phases('Reading {args.section}…', 'Read {args.section}', 'Reading {args.section} failed', 'Reading sections'),
        effects: READ,
        tags: ['artifacts', 'read'],
      }),
      doc_replace_section: fn({
        group: 'documents',
        description: 'Replace one section of a document (with its sub-sections) by new Markdown, keeping its heading unless told not to. Returns the new version and its check.',
        instructions: 'Use it to rewrite a section ("redo the timeline"). `markdown` is the section\'s new text without its heading when `keepHeading` is true (the default), or with a heading of your own when false. Sub-sections are replaced too, so include any you keep. An empty `markdown` with keepHeading false removes the section.',
        args: g.obj({
          id: IdArg,
          section: g.field(g.text({ minLength: 1 }), { docs: 'The section key.' }),
          markdown: g.field(hub.types.LongText, { docs: 'The new text.' }),
          keepHeading: g.field(g.optional(g.bool()), { docs: 'Keep the heading (default true).' }),
          expect: ExpectArg,
        }),
        returns: Written,
        undo: Before,
        examples: [
          { args: { id: 'rec_01JDOC0000000000000000000', section: 'Goals', markdown: '- Ship the beta to 80 people by **March 15**.\n- Collect feedback weekly.' } },
          { args: { id: 'rec_01JDOC0000000000000000000', section: 'Old notes', markdown: '', keepHeading: false }, note: 'Remove a section.' },
        ],
        status: phases('Rewriting {args.section}…', 'Rewrote {args.section}', 'Rewriting {args.section} failed', 'Rewriting sections'),
        effects: WRITE,
        ungrouped: true,
        tags: ['artifacts', 'write'],
      }),
      doc_insert: fn({
        group: 'documents',
        description: 'Insert Markdown into a document: at its start, at its end, or after a section (and its sub-sections). Returns the new version and its check.',
        instructions: 'Use it to add a section or a paragraph. `after` is "start", "end" or a section key from artifacts/doc_outline. Give the new section its own heading at the right level.',
        args: g.obj({
          id: IdArg,
          after: g.field(g.text({ minLength: 1 }), { docs: 'start, end, or a section key.' }),
          markdown: g.field(hub.types.LongText, { docs: 'What to insert.' }),
          expect: ExpectArg,
        }),
        returns: Written,
        undo: Before,
        examples: [{ args: { id: 'rec_01JDOC0000000000000000000', after: 'Goals', markdown: '## Risks\n\n- The supplier may be late.' } }],
        status: phases('Adding to {args.id}…', 'Added to {output.artifact.title}', 'Adding to {args.id} failed', 'Adding to documents'),
        effects: WRITE,
        ungrouped: true,
        tags: ['artifacts', 'write'],
      }),
      doc_move_section: fn({
        group: 'documents',
        description: 'Move a section of a document (with its sub-sections) to the start, the end, or after another section. Returns the new version and its check.',
        instructions: 'Use it to reorder a document. `section` is the key of the section to move; `after` is "start", "end" or another section\'s key (not one inside the section moved).',
        args: g.obj({
          id: IdArg,
          section: g.field(g.text({ minLength: 1 }), { docs: 'The section to move.' }),
          after: g.field(g.text({ minLength: 1 }), { docs: 'start, end, or the section it goes after.' }),
          expect: ExpectArg,
        }),
        returns: Written,
        undo: Before,
        examples: [{ args: { id: 'rec_01JDOC0000000000000000000', section: 'Timeline', after: 'start' } }],
        status: phases('Moving {args.section}…', 'Moved {args.section}', 'Moving {args.section} failed', 'Moving sections'),
        effects: WRITE,
        ungrouped: true,
        tags: ['artifacts', 'write'],
      }),
      // ─── Diagrams ───
      diagram_outline: fn({
        group: 'diagrams',
        description: 'A diagram\'s type and parts: for flowchart and state diagrams its nodes (id, label, shape), edges (from, to, label) and groups; for other types its type and size.',
        instructions: 'Use it to understand a big diagram before changing it. Node ids are the names in the Mermaid source (A in A[Start]): change a node or edge with artifacts/edit.',
        args: g.obj({ id: IdArg }),
        returns: g.obj({
          artifact: ArtifactView,
          type: g.text(),
          lines: g.num({ min: 0, whole: true }),
          nodes: g.list(g.obj({ id: g.text(), label: g.text(), shape: g.text() })),
          edges: g.list(g.obj({ from: g.text(), to: g.text(), label: g.optional(g.text()) })),
          groups: g.list(g.obj({ id: g.text(), label: g.text(), nodes: g.list(g.text()) })),
          note: g.optional(g.text()),
        }),
        examples: [{ args: { id: 'rec_01JDIA0000000000000000000' } }],
        status: phases('Outlining {args.id}…', 'Outlined {output.artifact.title}', 'Outlining {args.id} failed', 'Outlining diagrams'),
        effects: READ,
        tags: ['artifacts', 'read'],
      }),
      // ─── Sheets ───
      sheet_outline: fn({
        group: 'sheets',
        description: 'A sheet artifact\'s workbook at a glance: each sheet\'s name, used range (A1:F40), first row (its headers), how many cells, formulas and errors it has, its charts and frozen panes, and the named ranges.',
        instructions: 'Use it first on a workbook you didn\'t just make, before reading or changing it: it says which sheets and ranges there are, so artifacts/sheet_read reads only what you need. Ranges are A1 ranges; a sheet other than the first is named before them (Budget!A1:D20).',
        args: g.obj({ id: IdArg }),
        returns: g.obj({ artifact: ArtifactView, sheets: g.list(SheetOutlineShape), names: g.list(g.obj({ name: g.text(), ref: g.text() })) }),
        examples: [{ args: { id: 'rec_01JSHE0000000000000000000' } }],
        status: phases('Outlining {args.id}…', 'Outlined {output.artifact.title}', 'Outlining {args.id} failed', 'Outlining sheets'),
        effects: READ,
        tags: ['artifacts', 'read'],
      }),
      sheet_read: fn({
        group: 'sheets',
        description: 'Read a range of a sheet artifact as a grid: a Markdown table with column letters across and row numbers down, each cell as it shows (values, formatted), as typed (formulas), or both ("=SUM(B2:B9) → $1,650.00").',
        instructions: [
          'Use it to see a sheet before changing it, and after a change to check the numbers. `range` is an A1 range (B2:F20, C:C, 3:5), with the sheet named when it isn\'t the first (Budget!A1:F20); left out, the sheet\'s whole used range (`sheet` picks the sheet, default the first).',
          '`show` is values (default: what each cell shows), formulas (what was typed) or both (formulas with their results). Errors show as #DIV/0!, #NAME? and so on; `errors` counts them.',
          'At most 200 rows and 3000 cells come back; `more` says what was left out, so read it with a smaller range.',
        ].join(' '),
        args: g.obj({
          id: IdArg,
          range: g.field(g.optional(g.text({ minLength: 1 })), { docs: 'An A1 range; the used range when left out.' }),
          sheet: SheetArg,
          show: g.field(g.optional(g.enum(['values', 'formulas', 'both'])), { docs: 'values (default), formulas or both.' }),
        }),
        returns: g.obj({ artifact: ArtifactView, sheet: g.text(), range: g.text(), grid: hub.types.LongText, errors: g.num({ min: 0, whole: true }), more: g.optional(g.text()) }),
        examples: [{ args: { id: 'rec_01JSHE0000000000000000000' } }, { args: { id: 'rec_01JSHE0000000000000000000', range: 'Budget!A1:D12', show: 'both' }, note: 'Formulas with their results.' }],
        status: phases('Reading {args.id}…', 'Read {output.sheet}!{output.range}', 'Reading {args.id} failed', 'Reading sheets'),
        effects: READ,
        tags: ['artifacts', 'read'],
      }),
      sheet_set: fn({
        group: 'sheets',
        description: 'Write a block of cells in a sheet artifact: rows of values from a starting cell, each a number, true/false, text, or a formula starting with =. Recalculates and returns the check, which lists every cell that now shows an error.',
        instructions: [
          'Use it to put data and formulas into a sheet. `range` is the first cell (A1) or a range exactly the size of `values`; name the sheet when it isn\'t the first (Budget!A1). `values` is a list of rows: [["Item", "Cost"], ["Rent", 1200], ["Total", "=SUM(B2:B3)"]].',
          'Numbers go in as numbers (1200, not "1,200" or "$1200"); format how they show with artifacts/sheet_format. Text that looks like a number or starts with = but must stay text starts with \' ("\'00123"). null or "" clears a cell. Formulas use commas between arguments and English function names (SUM, AVERAGE, IF, VLOOKUP, XLOOKUP, SUMIFS, PMT, TEXT, DATE…).',
          'To copy one formula down or across a range, write it once and use artifacts/sheet_fill instead of writing every cell. Read the check: fix each error it lists (the cell, its formula and what the error means).',
        ].join(' '),
        args: g.obj({
          id: IdArg,
          range: g.field(g.text({ minLength: 1 }), { docs: 'The first cell, or a range the size of values.' }),
          values: g.field(g.list(g.list(g.nullable(CellValue)), { minLength: 1 }), { docs: 'Rows of cells: numbers, true/false, text, =formulas; null clears.' }),
          sheet: SheetArg,
          expect: ExpectArg,
        }),
        returns: SheetWritten,
        undo: Before,
        examples: [
          { args: { id: 'rec_01JSHE0000000000000000000', range: 'A1', values: [['Item', 'Cost'], ['Rent', 1200], ['Food', 450], ['Total', '=SUM(B2:B3)']] } },
          { args: { id: 'rec_01JSHE0000000000000000000', range: 'Budget!D2', values: [['=B2/B$4']] }, note: 'One formula; fill it down with sheet_fill.' },
        ],
        status: phases('Writing cells in {args.id}…', 'Wrote cells in {output.artifact.title}', 'Writing cells failed', 'Writing cells'),
        effects: WRITE,
        ungrouped: true,
        tags: ['artifacts', 'write'],
      }),
      sheet_clear: fn({
        group: 'sheets',
        description: 'Clear a range of a sheet artifact: its cells, and with formats true, the formats wholly inside it.',
        instructions: 'Use it to empty a block of cells ("clear the old numbers"). To remove rows or columns so the rest moves up or left, use artifacts/sheet_rows or artifacts/sheet_cols instead.',
        args: g.obj({ id: IdArg, range: g.field(g.text({ minLength: 1 }), { docs: 'An A1 range.' }), formats: g.field(g.optional(g.bool()), { docs: 'Also clear the formats inside it.' }), sheet: SheetArg, expect: ExpectArg }),
        returns: SheetWritten,
        undo: Before,
        examples: [{ args: { id: 'rec_01JSHE0000000000000000000', range: 'B2:D20' } }],
        status: phases('Clearing cells in {args.id}…', 'Cleared {args.range}', 'Clearing cells failed', 'Clearing cells'),
        effects: WRITE,
        ungrouped: true,
        tags: ['artifacts', 'write'],
      }),
      sheet_fill: fn({
        group: 'sheets',
        description: 'Fill a range of a sheet artifact from a block of cells, the way dragging a spreadsheet\'s fill handle does: the block repeats over the range and each formula\'s relative references move with it ($ parts stay).',
        instructions: 'Use it to copy a formula down a column or across a row ("=B2*C2" in D2 filled to D2:D20 gives "=B3*C3" in D3 and so on), so references are always right. `from` is the block (D2), `to` the whole range to fill including it (D2:D20), on the same sheet.',
        args: g.obj({ id: IdArg, from: g.field(g.text({ minLength: 1 }), { docs: 'The block to copy (D2 or B2:C2).' }), to: g.field(g.text({ minLength: 1 }), { docs: 'The range to fill (D2:D20).' }), sheet: SheetArg, expect: ExpectArg }),
        returns: SheetWritten,
        undo: Before,
        examples: [{ args: { id: 'rec_01JSHE0000000000000000000', from: 'D2', to: 'D2:D13' } }],
        status: phases('Filling {args.to}…', 'Filled {args.to}', 'Filling {args.to} failed', 'Filling cells'),
        effects: WRITE,
        ungrouped: true,
        tags: ['artifacts', 'write'],
      }),
      sheet_rows: fn({
        group: 'sheets',
        description: 'Insert or delete whole rows of a sheet artifact; every formula, format, chart and named range that refers to the rows below moves with them (a SUM over a range grows or shrinks).',
        instructions: 'Use it to add a row in the middle of a table (insert at its row number: the rows from there move down) or remove rows (the rows below move up). References to deleted cells become #REF!, and the check lists them. `count` defaults to 1.',
        args: g.obj({ id: IdArg, action: g.enum(['insert', 'delete']), at: g.field(g.num({ min: 1, whole: true }), { docs: 'The row number to insert before or delete from.' }), count: g.field(g.optional(g.num({ min: 1, max: 10000, whole: true })), { docs: 'How many rows (default 1).' }), sheet: SheetArg, expect: ExpectArg }),
        returns: SheetWritten,
        undo: Before,
        examples: [{ args: { id: 'rec_01JSHE0000000000000000000', action: 'insert', at: 5, count: 2 } }],
        status: phases('Changing rows of {args.id}…', 'Changed rows of {output.artifact.title}', 'Changing rows failed', 'Changing rows'),
        effects: WRITE,
        ungrouped: true,
        tags: ['artifacts', 'write'],
      }),
      sheet_cols: fn({
        group: 'sheets',
        description: 'Insert or delete whole columns of a sheet artifact; every formula, format, width, chart and named range that refers to the columns to the right moves with them.',
        instructions: 'Use it to add a column inside a table (insert at its letter: the columns from there move right) or remove columns. `at` is a column letter (C); `count` defaults to 1.',
        args: g.obj({ id: IdArg, action: g.enum(['insert', 'delete']), at: g.field(g.text({ minLength: 1, maxLength: 3 }), { docs: 'The column letter to insert before or delete from.' }), count: g.field(g.optional(g.num({ min: 1, max: 1000, whole: true })), { docs: 'How many columns (default 1).' }), sheet: SheetArg, expect: ExpectArg }),
        returns: SheetWritten,
        undo: Before,
        examples: [{ args: { id: 'rec_01JSHE0000000000000000000', action: 'insert', at: 'C' } }],
        status: phases('Changing columns of {args.id}…', 'Changed columns of {output.artifact.title}', 'Changing columns failed', 'Changing columns'),
        effects: WRITE,
        ungrouped: true,
        tags: ['artifacts', 'write'],
      }),
      sheet_format: fn({
        group: 'sheets',
        description: 'Format a range of a sheet artifact: a number format (a preset or Excel\'s codes), bold, italic, underline, strikethrough, font size and font, text and fill colours, alignment (across and up-down), wrapping, indent and borders; and column widths and row heights.',
        instructions: [
          'Use it after the numbers are in: currency and percent formats, a bold header row, a total row with a fill and a line above it. Fields left out keep what the range had; `reset` true drops the formats inside the range first. Colours are #rrggbb.',
          '`format` is a preset (currency $1,234.50, percent 12.5%, date 2026-01-31, thousands 1,234, accounting) or Excel\'s code ("0.00", "#,##0", "mmm d, yyyy").',
          '`border` draws lines on the range: `sides` all (every cell boxed), outer (around the range), inner (between its cells), top, bottom, left, right, or none (takes the range\'s lines away); `style` thin (default), medium, thick, double, dotted or dashed; `color`. A second call on the same range with other sides adds to the lines it has (outer thick, then inner thin).',
          '`width` (pixels, about 7 per character) sets the width of every column the range covers; `height` (pixels, 20 is one line) the height of every row it covers. For a whole table look in one call, use artifacts/sheet_table_style; for colours that follow the values, artifacts/sheet_rule.',
        ].join(' '),
        args: g.obj({
          id: IdArg,
          range: g.field(g.text({ minLength: 1 }), { docs: 'An A1 range (B2:B20, A1:F1, C:C).' }),
          format: g.field(g.optional(g.text({ minLength: 1, maxLength: 100 })), { docs: 'currency, percent, date, thousands, accounting, or a number format code.' }),
          bold: g.optional(g.bool()), italic: g.optional(g.bool()), underline: g.optional(g.bool()), strike: g.optional(g.bool()),
          size: g.field(g.optional(g.num({ min: 6, max: 48 })), { docs: 'Font size in points (11 is normal).' }),
          font: g.field(g.optional(g.enum(CELL_FONTS)), { docs: 'sans, serif or mono.' }),
          color: g.field(g.optional(ColourArg), { docs: 'Text colour, #rrggbb.' }),
          fill: g.field(g.optional(ColourArg), { docs: 'Fill colour, #rrggbb.' }),
          align: g.optional(g.enum(['left', 'center', 'right'])),
          valign: g.field(g.optional(g.enum(['top', 'middle', 'bottom'])), { docs: 'Up-down alignment in a tall row or merged cell.' }),
          wrap: g.optional(g.bool()),
          indent: g.field(g.optional(g.num({ min: 0, max: 10, whole: true })), { docs: 'Indent levels from the left.' }),
          border: g.field(g.optional(g.obj({ sides: g.enum(BORDER_SIDES), style: g.optional(g.enum(BORDER_STYLES)), color: g.optional(ColourArg) })), { docs: 'Lines: sides all, outer, inner, top, bottom, left, right or none; style; color.' }),
          height: g.field(g.optional(g.num({ min: 4, max: 1000, whole: true })), { docs: 'The height of the range\'s rows in pixels.' }),
          reset: g.field(g.optional(g.bool()), { docs: 'Drop the formats inside the range first.' }),
          width: g.field(g.optional(g.num({ min: 10, max: 1000, whole: true })), { docs: 'The width of the range\'s columns in pixels.' }),
          sheet: SheetArg,
          expect: ExpectArg,
        }),
        returns: SheetWritten,
        undo: Before,
        examples: [
          { args: { id: 'rec_01JSHE0000000000000000000', range: 'B2:B20', format: '$#,##0.00' } },
          { args: { id: 'rec_01JSHE0000000000000000000', range: 'A1:D1', bold: true, fill: '#eef2ff' }, note: 'A header row.' },
          { args: { id: 'rec_01JSHE0000000000000000000', range: 'A:A', width: 180 }, note: 'A wider first column.' },
          { args: { id: 'rec_01JSHE0000000000000000000', range: 'B2:D13', format: 'currency', border: { sides: 'outer', style: 'medium' } }, note: 'Money with a box around it.' },
          { args: { id: 'rec_01JSHE0000000000000000000', range: 'A14:D14', bold: true, border: { sides: 'top', style: 'double' } }, note: 'A totals row.' },
        ],
        status: phases('Formatting {args.range}…', 'Formatted {args.range}', 'Formatting {args.range} failed', 'Formatting cells'),
        effects: WRITE,
        ungrouped: true,
        tags: ['artifacts', 'write'],
      }),
      sheet_sheets: fn({
        group: 'sheets',
        description: 'Add, rename or remove a sheet in a sheet artifact\'s workbook, or freeze its top rows and left columns. Renaming rewrites every reference to the sheet.',
        instructions: '`action` add (with `name`, and `after` another sheet to place it), rename (`name` the sheet, `to` its new name), remove (`name`; formulas that read it become #REF! and the check lists them; a workbook keeps one sheet at least) or freeze (`name`, `rows` and `cols` to keep in view; 0 unfreezes).',
        args: g.obj({
          id: IdArg,
          action: g.enum(['add', 'rename', 'remove', 'freeze']),
          name: g.field(g.optional(g.text({ minLength: 1, maxLength: 31 })), { docs: 'The sheet (the first when left out for freeze).' }),
          to: g.field(g.optional(g.text({ minLength: 1, maxLength: 31 })), { docs: 'rename: the new name.' }),
          after: g.field(g.optional(g.text({ minLength: 1 })), { docs: 'add: the sheet it goes after.' }),
          rows: g.field(g.optional(g.num({ min: 0, max: 100, whole: true })), { docs: 'freeze: rows kept in view.' }),
          cols: g.field(g.optional(g.num({ min: 0, max: 50, whole: true })), { docs: 'freeze: columns kept in view.' }),
          expect: ExpectArg,
        }),
        returns: SheetWritten,
        undo: Before,
        examples: [
          { args: { id: 'rec_01JSHE0000000000000000000', action: 'add', name: 'Summary' } },
          { args: { id: 'rec_01JSHE0000000000000000000', action: 'freeze', name: 'Budget', rows: 1 }, note: 'Keep the header row in view.' },
        ],
        status: phases('Changing sheets of {args.id}…', 'Changed sheets of {output.artifact.title}', 'Changing sheets failed', 'Changing sheets'),
        effects: WRITE,
        ungrouped: true,
        tags: ['artifacts', 'write'],
      }),
      sheet_name: fn({
        group: 'sheets',
        description: 'Define a named range in a sheet artifact (a name formulas use instead of an address, like =Total*1.2), or remove one with ref null.',
        instructions: 'Use it for numbers formulas use in many places (a tax rate, a total). `ref` is a cell or range with its sheet (Budget!B12 or Budget!A2:A20); it is kept absolute ($B$12).',
        args: g.obj({ id: IdArg, name: g.field(g.text({ minLength: 1, maxLength: 255 }), { docs: 'The name: letters, digits, _ and ., not like a cell.' }), ref: g.field(g.nullable(g.text({ minLength: 1 })), { docs: 'What it refers to; null removes it.' }), expect: ExpectArg }),
        returns: SheetWritten,
        undo: Before,
        examples: [{ args: { id: 'rec_01JSHE0000000000000000000', name: 'TaxRate', ref: 'Settings!B2' } }],
        status: phases('Naming {args.name}…', 'Named {args.name}', 'Naming {args.name} failed', 'Naming ranges'),
        effects: WRITE,
        ungrouped: true,
        tags: ['artifacts', 'write'],
      }),
      sheet_sort: fn({
        group: 'sheets',
        description: 'Sort the rows of a range of a sheet artifact by one or more columns (by what the cells show, so formulas sort by their results), keeping its header row; formulas move with their rows.',
        instructions: '`range` is the table (A1:D20); `by` the columns in order of importance as letters, each ascending unless `descending` is true; `header` (default true) keeps the first row in place. Empty cells go last.',
        args: g.obj({
          id: IdArg,
          range: g.field(g.text({ minLength: 1 }), { docs: 'The block to sort.' }),
          by: g.field(g.list(g.obj({ column: g.text({ minLength: 1, maxLength: 3 }), descending: g.optional(g.bool()) }), { minLength: 1, maxLength: 5 }), { docs: 'The columns to sort by, by letter.' }),
          header: g.field(g.optional(g.bool()), { docs: 'The first row is a header (default true).' }),
          sheet: SheetArg,
          expect: ExpectArg,
        }),
        returns: SheetWritten,
        undo: Before,
        examples: [{ args: { id: 'rec_01JSHE0000000000000000000', range: 'A1:D20', by: [{ column: 'C', descending: true }] } }],
        status: phases('Sorting {args.range}…', 'Sorted {args.range}', 'Sorting {args.range} failed', 'Sorting ranges'),
        effects: WRITE,
        ungrouped: true,
        tags: ['artifacts', 'write'],
      }),
      sheet_chart: fn({
        group: 'sheets',
        description: 'Add a chart to a sheet artifact (or replace the one with the same title, or remove it): bars (side by side, stacked, 100%, sideways, with values), lines, areas, pie, doughnut, waterfall, pareto, bars with a line, or radar over a range, in chosen colours, with its legend, value axis and value labels set, drawn live by the widgets system.',
        instructions: [
          '`range` is a table with its header row: the first column holds the categories (months, items), the other columns the numbers (Budget!A1:C13). The chart shows under the sheet in the app and in a picture of the sheet (artifacts/render), and can go into a document or deck as a ```widget fence: {"sheet": "<this id>", "range": "Budget!A1:C13", "chart": "bar", "title": "Spending"} (the fence takes colors, legend, axis and labels too).',
          'Types: bar (default), stacked, percent (stacked to 100%), horizontal, stacked-horizontal, labels (bars with their values written on), line, smooth (a curved line), area, pie, doughnut (both take the first number column), waterfall (each value a step up or down from a running total, then the total; the first number column), pareto (bars largest first with the running share as a line; the first number column, no negatives), mixed (the first number column as bars, the others as lines on a second axis; needs two or more number columns), radar (needs 3 to 16 categories).',
          'Look: `colors` are the series\' colours in order as #rrggbb (a pie\'s slices; a waterfall\'s rises then falls); `legend` is top, bottom, right or none; `axis` sets the value axis\'s title, number format (a sheet number format such as #,##0, $#,##0.00 or 0%, or {value} kg), min and max; `labels` true writes each value on its bar, point or slice, false writes none. Leave out what the person didn\'t ask for: the chart picks good defaults. Changing a chart means calling this again with its title and every setting it should keep.',
          'Charts are not written into XLSX files. `remove` true takes the chart with this title away.',
        ].join(' '),
        args: g.obj({
          id: IdArg,
          title: g.field(g.text({ minLength: 1, maxLength: 120 }), { docs: 'The chart\'s title (also how it is found again).' }),
          range: g.field(g.optional(g.text({ minLength: 1 })), { docs: 'The table it draws, header row first.' }),
          type: g.field(g.optional(g.enum(SHEET_CHARTS)), { docs: 'The chart type: bar (default), stacked, percent, horizontal, stacked-horizontal, labels, line, smooth, area, pie, doughnut, waterfall, pareto, mixed or radar.' }),
          colors: g.field(g.optional(g.list(ChartColourArg, { minLength: 1, maxLength: MAX_CHART_COLOURS })), { docs: 'The series\' colours in order, #rrggbb (a pie\'s slices).' }),
          legend: g.field(g.optional(g.enum(CHART_LEGENDS)), { docs: 'Where the legend goes: top, bottom, right, or none to hide it.' }),
          axis: g.field(g.optional(g.obj({
            title: g.field(g.optional(g.text({ minLength: 1, maxLength: 80 })), { docs: 'The value axis\'s title ("Spend ($)").' }),
            format: g.field(g.optional(g.text({ minLength: 1, maxLength: 40 })), { docs: 'How its numbers (and value labels) are written: a sheet number format (#,##0 · $#,##0.00 · 0.0%) or a template ({value} kg).' }),
            min: g.field(g.optional(g.num()), { docs: 'Where the axis starts.' }),
            max: g.field(g.optional(g.num()), { docs: 'Where the axis ends.' }),
          })), { docs: 'The value axis: title, number format, min and max.' }),
          labels: g.field(g.optional(g.bool()), { docs: 'true writes each value on its mark; false writes none.' }),
          remove: g.field(g.optional(g.bool()), { docs: 'Remove the chart with this title.' }),
          sheet: SheetArg,
          expect: ExpectArg,
        }),
        returns: SheetWritten,
        undo: Before,
        examples: [
          { args: { id: 'rec_01JSHE0000000000000000000', title: 'Spending by month', range: 'Budget!A1:C13', type: 'bar' } },
          { args: { id: 'rec_01JSHE0000000000000000000', title: 'Budget against actual', range: 'Budget!A1:C13', type: 'stacked', colors: ['#2f6fdf', '#f2a33a'], legend: 'top', axis: { title: 'Spend', format: '$#,##0' }, labels: true } },
        ],
        status: phases('Charting {args.title}…', 'Charted {args.title}', 'Charting {args.title} failed', 'Charting ranges'),
        effects: WRITE,
        ungrouped: true,
        tags: ['artifacts', 'write'],
      }),
      sheet_check: fn({
        group: 'sheets',
        description: 'Recalculate a sheet artifact and check it: every cell that shows an error (with its formula and what the error means), circular references, broken named ranges and charts; and your own assertions about cells (equals, between, not an error).',
        instructions: 'Every sheet write already returns the check; use this with `assertions` to test the workbook the way you would test code: the total equals the sum you expect, a rate is between 0 and 1, a lookup is not an error. Each assertion comes back ok or with why not.',
        args: g.obj({
          id: IdArg,
          assertions: g.field(g.optional(g.list(g.obj({
            cell: g.field(g.text({ minLength: 1 }), { docs: 'The cell (Budget!B12).' }),
            equals: g.optional(CellValue),
            between: g.optional(g.list(g.num(), { minLength: 2, maxLength: 2 })),
            notError: g.optional(g.bool()),
          }), { maxLength: 50 })), { docs: 'What you expect of cells.' }),
        }),
        returns: g.obj({ check: Check, assertions: g.list(g.obj({ cell: g.text(), ok: g.bool(), value: g.text(), message: g.optional(g.text()) })) }),
        examples: [{ args: { id: 'rec_01JSHE0000000000000000000', assertions: [{ cell: 'Budget!B14', equals: 2350 }, { cell: 'Budget!C14', between: [0, 1] }] } }],
        status: phases('Checking {args.id}…', 'Checked {args.id}', 'Checking {args.id} failed', 'Checking sheets'),
        effects: READ,
        tags: ['artifacts', 'read'],
      }),
      sheet_table: fn({
        group: 'sheets',
        description: 'A range of a sheet artifact as a table of rows (its first row names the columns, number columns hold numbers). Sheet charts read their data through it.',
        instructions: 'The widgets system calls it to draw a sheet\'s charts; to read a sheet yourself, artifacts/sheet_read is clearer.',
        args: g.obj({ id: IdArg, range: g.field(g.text({ minLength: 1 }), { docs: 'An A1 range with its sheet (Budget!A1:C13).' }), header: g.field(g.optional(g.bool()), { docs: 'The first row names the columns (default true).' }) }),
        returns: SheetTable,
        examples: [{ args: { id: 'rec_01JSHE0000000000000000000', range: 'Budget!A1:C13' } }],
        status: phases('Reading {args.range}…', 'Read {args.range}', 'Reading {args.range} failed', 'Reading ranges'),
        effects: READ,
        tags: ['artifacts', 'read'],
      }),
      sheet_layout: fn({
        group: 'sheets',
        description: 'Lay out a sheet of a sheet artifact: merge and unmerge cells, hide and show rows and columns, gridlines on or off, the tab\'s colour, frozen panes, and protection (every cell locked in the XLSX but the editable ranges).',
        instructions: [
          'Use it for a title over a table (merge A1:F1, then center it with artifacts/sheet_format), to tuck away helper columns (hide C:D), for a clean report look (gridlines false), to colour a tab, to keep headers in view (freeze {rows: 1}), or to make a form whose inputs are the only cells that can change.',
          'A merged range shows its first cell\'s value across the whole range: the other cells must be empty (a write into them is a check error). `hide` and `show` take whole columns (C:D) or rows (5:7). `tab` null takes the colour away; freeze 0 unfreezes.',
          '`protect` true locks every cell of the sheet in the XLSX but the `editable` ranges (blocks like B2:B20); no password, so it guards against slips. protect false takes it away. Protection shows only in the XLSX.',
        ].join(' '),
        args: g.obj({
          id: IdArg,
          merge: g.field(g.optional(g.list(g.text({ minLength: 1 }), { maxLength: 100 })), { docs: 'Ranges to merge (A1:D1).' }),
          unmerge: g.field(g.optional(g.list(g.text({ minLength: 1 }), { maxLength: 100 })), { docs: 'Ranges whose merges to undo (any merge they touch).' }),
          hide: g.field(g.optional(g.list(g.text({ minLength: 1 }), { maxLength: 100 })), { docs: 'Columns (C:D) or rows (5:7) to hide.' }),
          show: g.field(g.optional(g.list(g.text({ minLength: 1 }), { maxLength: 100 })), { docs: 'Columns or rows to show again.' }),
          gridlines: g.field(g.optional(g.bool()), { docs: 'false hides the gridlines.' }),
          tab: g.field(g.optional(g.nullable(ColourArg)), { docs: 'The tab\'s colour, #rrggbb; null takes it away.' }),
          freeze: g.field(g.optional(g.obj({ rows: g.optional(g.num({ min: 0, max: 100, whole: true })), cols: g.optional(g.num({ min: 0, max: 50, whole: true })) })), { docs: 'Rows and columns kept in view (0 unfreezes).' }),
          protect: g.field(g.optional(g.bool()), { docs: 'Lock the sheet in the XLSX (true), or unlock it (false).' }),
          editable: g.field(g.optional(g.list(g.text({ minLength: 1 }), { maxLength: 100 })), { docs: 'The ranges people can still change when it is protected (B2:B20).' }),
          sheet: SheetArg,
          expect: ExpectArg,
        }),
        returns: SheetWritten,
        undo: Before,
        examples: [
          { args: { id: 'rec_01JSHE0000000000000000000', merge: ['A1:F1'], freeze: { rows: 2 }, gridlines: false } },
          { args: { id: 'rec_01JSHE0000000000000000000', sheet: 'Form', protect: true, editable: ['B2:B12'], tab: '#2563eb' }, note: 'A form whose answers are the only cells that change.' },
          { args: { id: 'rec_01JSHE0000000000000000000', hide: ['E:F'] } },
        ],
        status: phases('Laying out {args.id}…', 'Laid out {output.artifact.title}', 'Laying out failed', 'Laying out sheets'),
        effects: WRITE,
        ungrouped: true,
        tags: ['artifacts', 'write'],
      }),
      sheet_rule: fn({
        group: 'sheets',
        description: 'Conditional formatting on a range of a sheet artifact: colour scales, data bars, icons, and rules that colour cells that compare to a value, contain text, are in the top or bottom, duplicates, blanks, errors, above or below average, or match a formula. Shown live in the app, in pictures and in the XLSX.',
        instructions: [
          'Use it so the numbers explain themselves: a heat map (scale), bars in the cells (bar), up/down arrows or traffic lights (icons), overdue or over-budget cells in red (compare, formula).',
          'Rules: {kind: "scale", colors: [low, high] or [low, mid, high]}; {kind: "bar", color?}; {kind: "icons", set: arrows | traffic | stars | flags}; {kind: "compare", op: > >= < <= = != between, value, value2?, style}; {kind: "text", contains, style}; {kind: "top" | "bottom", count, percent?, style}; {kind: "duplicates" | "blanks" | "errors" | "above-average" | "below-average", style}; {kind: "formula", formula: "=$C2>1000", style} (written for the range\'s first cell; $ fixes the column so the whole row colours). `style` is {fill?, color?, bold?}.',
          'A rule of the same kind on the same range replaces the one there (a compare rule: of the same op). Rules listed first win where they overlap. `remove` true takes the range\'s rules away (only those of `rule`.kind when a rule is given).',
        ].join(' '),
        args: g.obj({
          id: IdArg,
          range: g.field(g.text({ minLength: 1 }), { docs: 'The cells the rule looks at and colours (B2:B20).' }),
          rule: g.field(g.optional(SheetRuleArg), { docs: 'The rule (by kind).' }),
          remove: g.field(g.optional(g.bool()), { docs: 'Take the range\'s rules away.' }),
          sheet: SheetArg,
          expect: ExpectArg,
        }),
        returns: SheetWritten,
        undo: Before,
        examples: [
          { args: { id: 'rec_01JSHE0000000000000000000', range: 'C2:C13', rule: { kind: 'scale', colors: ['#f8696b', '#ffeb84', '#63be7b'] } } },
          { args: { id: 'rec_01JSHE0000000000000000000', range: 'D2:D13', rule: { kind: 'bar', color: '#638ec6' } } },
          { args: { id: 'rec_01JSHE0000000000000000000', range: 'B2:B13', rule: { kind: 'compare', op: '>', value: 1000, style: { fill: '#fde2e2', color: '#b91c1c' } } }, note: 'Over budget in red.' },
          { args: { id: 'rec_01JSHE0000000000000000000', range: 'A2:E40', rule: { kind: 'formula', formula: '=$E2="Done"', style: { color: '#6b7280' } } }, note: 'Grey out finished rows.' },
        ],
        status: phases('Adding a rule to {args.range}…', 'Ruled {args.range}', 'Adding a rule failed', 'Adding rules'),
        effects: WRITE,
        ungrouped: true,
        tags: ['artifacts', 'write'],
      }),
      sheet_table_style: fn({
        group: 'sheets',
        description: 'Give a range of a sheet artifact a table look in one call: plain, banded, header, ledger or accent (header row, banded or ruled rows) in a colour, with a totals row and filter buttons. Kept once and laid out again when rows are added, so it stays right.',
        instructions: [
          'Use it on any table (its first row is the header): it beats formatting rows one by one, and grows with the table when rows are inserted inside it. Looks: plain (bold header, a line under it), banded (filled header, every other row tinted), header (filled header, light grid), ledger (lines under each row), accent (coloured header text, tinted bands); none takes the look away.',
          '`color` (#rrggbb) is the table\'s colour; `totals` makes the last row bold with a line above; `filter` adds filter buttons to the header in the XLSX (one range per sheet). Formats from artifacts/sheet_format are laid over the look.',
        ].join(' '),
        args: g.obj({
          id: IdArg,
          range: g.field(g.text({ minLength: 1 }), { docs: 'The table, header row first (A1:E20).' }),
          look: g.enum(TABLE_LOOKS),
          color: g.optional(ColourArg),
          totals: g.field(g.optional(g.bool()), { docs: 'The last row is a totals row.' }),
          filter: g.field(g.optional(g.bool()), { docs: 'Filter buttons on the header row (XLSX).' }),
          sheet: SheetArg,
          expect: ExpectArg,
        }),
        returns: SheetWritten,
        undo: Before,
        examples: [
          { args: { id: 'rec_01JSHE0000000000000000000', range: 'A1:E13', look: 'banded', color: '#0f766e', totals: true, filter: true } },
        ],
        status: phases('Styling {args.range}…', 'Styled {args.range}', 'Styling {args.range} failed', 'Styling tables'),
        effects: WRITE,
        ungrouped: true,
        tags: ['artifacts', 'write'],
      }),
      sheet_validate: fn({
        group: 'sheets',
        description: 'Say what a range of a sheet artifact accepts: a dropdown list (its items, or a range that holds them), numbers between limits, or dates. The app shows a dropdown and refuses other input; the XLSX keeps it; the check lists cells that break it.',
        instructions: [
          'Use it for trackers and forms: a Status column with Open / In progress / Done, a quantity that is a whole number from 0, a date after the start date.',
          'Give one of `list` (["Open", "Done"], or a range like Lists!A2:A9 whose cells are the items), `number` ({min?, max?, whole?}) or `date` ({after?, before?} as yyyy-mm-dd). `message` is what a person sees when a value is refused. A validation on the same range replaces the one there; `remove` true takes it away.',
        ].join(' '),
        args: g.obj({
          id: IdArg,
          range: g.field(g.text({ minLength: 1 }), { docs: 'The cells it applies to (C2:C200).' }),
          list: g.field(g.optional(g.or([g.list(g.text({ minLength: 1, maxLength: 255 }), { minLength: 1, maxLength: 200 }), g.text({ minLength: 1, maxLength: 200 })])), { docs: 'The items, or a range holding them (Lists!A2:A9).' }),
          number: g.field(g.optional(g.obj({ min: g.optional(g.num()), max: g.optional(g.num()), whole: g.optional(g.bool()) })), { docs: 'Numbers between min and max; whole for whole numbers.' }),
          date: g.field(g.optional(g.obj({ after: g.optional(g.text({ minLength: 8, maxLength: 10 })), before: g.optional(g.text({ minLength: 8, maxLength: 10 })) })), { docs: 'Dates on or after / before, yyyy-mm-dd.' }),
          message: g.field(g.optional(g.text({ minLength: 1, maxLength: 255 })), { docs: 'Shown when a value is refused.' }),
          remove: g.field(g.optional(g.bool()), { docs: 'Take the range\'s validation away.' }),
          sheet: SheetArg,
          expect: ExpectArg,
        }),
        returns: SheetWritten,
        undo: Before,
        examples: [
          { args: { id: 'rec_01JSHE0000000000000000000', range: 'D2:D200', list: ['Open', 'In progress', 'Done'], message: 'Pick a status.' } },
          { args: { id: 'rec_01JSHE0000000000000000000', range: 'C2:C200', number: { min: 0, whole: true } } },
        ],
        status: phases('Validating {args.range}…', 'Validated {args.range}', 'Validating {args.range} failed', 'Validating ranges'),
        effects: WRITE,
        ungrouped: true,
        tags: ['artifacts', 'write'],
      }),
      sheet_annotate: fn({
        group: 'sheets',
        description: 'Put a note (a cell comment) or a link on a cell of a sheet artifact, or take one away with null. Notes show as a corner mark with the note on hover; links open a web or mail address or go to a place in the workbook.',
        instructions: '`note` is the text of the cell\'s comment (where a number came from, what to fill in). `link` is https://…, mailto:… or a place in the workbook (Summary!A1); the cell keeps its own text, so write the label with artifacts/sheet_set. Both go into the XLSX as comments and hyperlinks.',
        args: g.obj({
          id: IdArg,
          cell: g.field(g.text({ minLength: 2, maxLength: 40 }), { docs: 'One cell (B2, Budget!B2).' }),
          note: g.field(g.optional(g.nullable(g.text({ minLength: 1, maxLength: 2000 }))), { docs: 'The note; null removes it.' }),
          link: g.field(g.optional(g.nullable(g.text({ minLength: 1, maxLength: 2000 }))), { docs: 'The link; null removes it.' }),
          sheet: SheetArg,
          expect: ExpectArg,
        }),
        returns: SheetWritten,
        undo: Before,
        examples: [
          { args: { id: 'rec_01JSHE0000000000000000000', cell: 'B4', note: 'From the March bank statement.' } },
          { args: { id: 'rec_01JSHE0000000000000000000', cell: 'A1', link: 'Summary!A1' }, note: 'A link to another sheet.' },
        ],
        status: phases('Annotating {args.cell}…', 'Annotated {args.cell}', 'Annotating {args.cell} failed', 'Annotating cells'),
        effects: WRITE,
        ungrouped: true,
        tags: ['artifacts', 'write'],
      }),
      sheet_looks: fn({
        group: 'sheets',
        description: 'How the conditional formatting of a sheet artifact\'s sheet looks on its cells, evaluated: each cell a rule changes, with its fill, text colour, bold, icon and data bar.',
        instructions: 'The app\'s grid calls it to draw rules as they evaluate; to see a sheet yourself, artifacts/render draws it with its rules.',
        args: g.obj({ id: IdArg, sheet: SheetArg, range: g.field(g.optional(g.text({ minLength: 1 })), { docs: 'Only these cells (default the whole sheet).' }) }),
        returns: g.obj({
          sheet: g.text(),
          cells: g.list(g.obj({
            cell: g.text(), fill: g.optional(g.text()), color: g.optional(g.text()), bold: g.optional(g.bool()), italic: g.optional(g.bool()),
            icon: g.optional(g.obj({ glyph: g.text(), color: g.text() })), bar: g.optional(g.obj({ color: g.text(), value: g.num({ min: 0, max: 1 }) })),
          })),
        }),
        examples: [{ args: { id: 'rec_01JSHE0000000000000000000', sheet: 'Budget' } }],
        status: phases('Reading the looks of {args.id}…', 'Read the looks of {output.sheet}', 'Reading looks failed', 'Reading looks'),
        effects: READ,
        tags: ['artifacts', 'read'],
      }),
      // ─── Decks ───
      deck_outline: fn({
        group: 'decks',
        description: 'A deck artifact\'s slides in order: each slide\'s id, layout, title, words, whether it has speaker notes and its embeds; and the deck\'s title, theme and size.',
        instructions: 'Use it before reading or changing a deck. Slide ids are stable (they don\'t change when slides move): pass them to artifacts/deck_read_slide, artifacts/deck_replace_slide, artifacts/deck_insert_slide, artifacts/deck_move_slide, artifacts/deck_remove_slide and artifacts/deck_notes.',
        args: g.obj({ id: IdArg }),
        returns: g.obj({ artifact: ArtifactView, title: g.optional(g.text()), theme: g.text(), size: g.text(), slides: g.list(g.obj({ id: g.text(), layout: g.text(), title: g.text(), words: g.num({ min: 0, whole: true }), notes: g.bool(), embeds: g.num({ min: 0, whole: true }) })) }),
        examples: [{ args: { id: 'rec_01JDEC0000000000000000000' } }],
        status: phases('Outlining {args.id}…', 'Outlined {output.artifact.title}', 'Outlining {args.id} failed', 'Outlining decks'),
        effects: READ,
        tags: ['artifacts', 'read'],
      }),
      deck_read_slide: fn({
        group: 'decks',
        description: 'One slide of a deck artifact: its id, layout, Markdown, speaker notes and its own background, dimming, text colour and alignment when set.',
        instructions: 'Use it before changing a slide. `slide` is an id from artifacts/deck_outline.',
        args: g.obj({ id: IdArg, slide: SlideArg }),
        returns: g.obj({ slide: g.text(), layout: g.text(), markdown: hub.types.LongText, notes: g.text(), version: g.num({ min: 1, whole: true }), background: g.optional(g.text()), dim: g.optional(g.num()), color: g.optional(g.text()), align: g.optional(g.text()) }),
        examples: [{ args: { id: 'rec_01JDEC0000000000000000000', slide: 'goals' } }],
        status: phases('Reading slide {args.slide}…', 'Read slide {args.slide}', 'Reading slide {args.slide} failed', 'Reading slides'),
        effects: READ,
        tags: ['artifacts', 'read'],
      }),
      deck_replace_slide: fn({
        group: 'decks',
        description: 'Replace one slide of a deck artifact: its Markdown, and optionally its layout, speaker notes and own look (background, dim, text colour, alignment). Returns the new version and its check (which says when a slide\'s text won\'t fit).',
        instructions: '`markdown` is the slide\'s body without directives: its heading and content (bullets, a table, a ```mermaid or ```widget fence, a picture, callouts, panels). For a two-column, three-column or comparison slide put <!-- column --> where each next column starts. `background`, `dim`, `color` and `align` set the slide\'s own look (null removes one). Fields left out keep what the slide had. If the check says a slide overflows, cut words or split it.',
        args: g.obj({ id: IdArg, slide: SlideArg, markdown: g.field(g.optional(hub.types.LongText), { docs: 'The slide\'s new Markdown.' }), layout: LayoutArg, notes: g.field(g.optional(g.text()), { docs: 'Speaker notes (empty removes them).' }), ...SlideLookArgs, expect: ExpectArg }),
        returns: Written,
        undo: Before,
        examples: [{ args: { id: 'rec_01JDEC0000000000000000000', slide: 'goals', markdown: '# Goals\n\n- Ship the beta to 80 people\n- Weekly feedback calls' } }],
        status: phases('Rewriting slide {args.slide}…', 'Rewrote slide {args.slide}', 'Rewriting slide {args.slide} failed', 'Rewriting slides'),
        effects: WRITE,
        ungrouped: true,
        tags: ['artifacts', 'write'],
      }),
      deck_insert_slide: fn({
        group: 'decks',
        description: 'Add a slide to a deck artifact at the start, the end, or after a slide. Returns the new slide\'s id, the new version and its check.',
        instructions: '`after` is "start", "end" or a slide id. `markdown` is the slide\'s body (a heading and its content); `layout` picks how it is laid out (default content); `slide` optionally names its id (lowercase letters, digits and dashes).',
        args: g.obj({ id: IdArg, after: g.field(g.text({ minLength: 1 }), { docs: 'start, end, or a slide id.' }), markdown: g.field(hub.types.LongText, { docs: 'The slide\'s Markdown.' }), layout: LayoutArg, notes: g.field(g.optional(g.text()), { docs: 'Speaker notes.' }), slide: g.field(g.optional(g.text({ minLength: 1, maxLength: 60 })), { docs: 'Its id (lowercase letters, digits, dashes).' }), ...SlideLookArgs, expect: ExpectArg }),
        returns: g.obj({ artifact: ArtifactView, check: Check, slide: g.text() }),
        undo: Before,
        examples: [{ args: { id: 'rec_01JDEC0000000000000000000', after: 'goals', markdown: '# Risks\n\n- The supplier may be late', layout: 'content' } }],
        status: phases('Adding a slide to {args.id}…', 'Added slide {output.slide}', 'Adding a slide failed', 'Adding slides'),
        effects: WRITE,
        ungrouped: true,
        tags: ['artifacts', 'write'],
      }),
      deck_move_slide: fn({
        group: 'decks',
        description: 'Move a slide of a deck artifact to the start, the end, or after another slide.',
        instructions: '`slide` is the slide to move; `after` is "start", "end" or another slide\'s id.',
        args: g.obj({ id: IdArg, slide: SlideArg, after: g.field(g.text({ minLength: 1 }), { docs: 'start, end, or a slide id.' }), expect: ExpectArg }),
        returns: Written,
        undo: Before,
        examples: [{ args: { id: 'rec_01JDEC0000000000000000000', slide: 'risks', after: 'end' } }],
        status: phases('Moving slide {args.slide}…', 'Moved slide {args.slide}', 'Moving slide {args.slide} failed', 'Moving slides'),
        effects: WRITE,
        ungrouped: true,
        tags: ['artifacts', 'write'],
      }),
      deck_remove_slide: fn({
        group: 'decks',
        description: 'Remove a slide from a deck artifact (it stays in the deck\'s earlier versions).',
        instructions: 'Use it when the person wants a slide gone. `slide` is its id.',
        args: g.obj({ id: IdArg, slide: SlideArg, expect: ExpectArg }),
        returns: Written,
        undo: Before,
        examples: [{ args: { id: 'rec_01JDEC0000000000000000000', slide: 'old-plan' } }],
        status: phases('Removing slide {args.slide}…', 'Removed slide {args.slide}', 'Removing slide {args.slide} failed', 'Removing slides'),
        effects: WRITE,
        ungrouped: true,
        tags: ['artifacts', 'write'],
      }),
      deck_notes: fn({
        group: 'decks',
        description: 'Set a slide\'s speaker notes in a deck artifact (shown to the presenter, carried into PowerPoint\'s notes; empty removes them).',
        instructions: 'Use it to write what the presenter says for a slide without changing the slide itself.',
        args: g.obj({ id: IdArg, slide: SlideArg, notes: g.field(g.text(), { docs: 'The notes.' }), expect: ExpectArg }),
        returns: Written,
        undo: Before,
        examples: [{ args: { id: 'rec_01JDEC0000000000000000000', slide: 'goals', notes: 'Stress the March date.' } }],
        status: phases('Writing notes for {args.slide}…', 'Wrote notes for {args.slide}', 'Writing notes failed', 'Writing notes'),
        effects: WRITE,
        ungrouped: true,
        tags: ['artifacts', 'write'],
      }),
      deck_style: fn({
        group: 'decks',
        description: 'Change a deck artifact\'s look: its title, theme (light, dark, classic, midnight, paper, bold, ocean or forest), slide size (16:9 or 4:3), and its own colours, fonts and text size over the theme. The check warns when text or the accent reads poorly on the background.',
        instructions: [
          'Use it when the person wants another look or shape. It changes the deck\'s front matter; slides are unchanged.',
          'A theme sets colours and fonts together; `accent` (titles, links, panels), `background` (a colour, or gradient:#a,#b) and `text` change one colour of it, `font` and `headingFont` the body and title fonts (sans, serif, mono, rounded, condensed), `scale` the text size (small, normal, large). null removes a custom value so the theme\'s shows again.',
          'Pick colours with enough contrast: the check warns when text or accent is under 3:1 on the background. A slide can have its own background with artifacts/deck_replace_slide.',
        ].join(' '),
        args: g.obj({
          id: IdArg,
          title: g.field(g.optional(g.text({ minLength: 1, maxLength: 200 })), { docs: 'The deck\'s title.' }),
          theme: g.optional(g.enum(['light', 'dark', 'classic', 'midnight', 'paper', 'bold', 'ocean', 'forest'])),
          size: g.optional(g.enum(['16:9', '4:3'])),
          accent: g.field(g.optional(g.nullable(g.text({ minLength: 4, maxLength: 7 }))), { docs: 'Titles, links and accent panels: #rrggbb.' }),
          background: g.field(g.optional(g.nullable(g.text({ minLength: 4, maxLength: 40 }))), { docs: '#rrggbb, or gradient:#a,#b.' }),
          text: g.field(g.optional(g.nullable(g.text({ minLength: 4, maxLength: 7 }))), { docs: 'The text colour: #rrggbb.' }),
          font: g.field(g.optional(g.nullable(g.enum(['sans', 'serif', 'mono', 'rounded', 'condensed']))), { docs: 'The body font: sans, serif, mono, rounded or condensed.' }),
          headingFont: g.field(g.optional(g.nullable(g.enum(['sans', 'serif', 'mono', 'rounded', 'condensed']))), { docs: 'The titles\' font: sans, serif, mono, rounded or condensed.' }),
          scale: g.field(g.optional(g.nullable(g.enum(['small', 'normal', 'large']))), { docs: 'The text size.' }),
          expect: ExpectArg,
        }),
        returns: Written,
        undo: Before,
        examples: [{ args: { id: 'rec_01JDEC0000000000000000000', theme: 'dark' } }, { args: { id: 'rec_01JDEC0000000000000000000', theme: 'paper', accent: '#0f766e', headingFont: 'serif' } }],
        status: phases('Restyling {args.id}…', 'Restyled {output.artifact.title}', 'Restyling {args.id} failed', 'Restyling decks'),
        effects: WRITE,
        ungrouped: true,
        tags: ['artifacts', 'write'],
      }),
      deck_brand: fn({
        group: 'decks',
        description: 'Set what shows on every slide of a deck artifact: a footer, slide numbers on or off, and a logo in a corner (in PowerPoint, on the slide masters).',
        instructions: '`footer` is a short line at the bottom left; `numbers` shows slide numbers (on by default); `logo` is a picture\'s hub resource uri (keep a picture from the web with hub/resource_import first), placed at `logoAt` (default top-right). `skipTitle` leaves them off title slides (default true). null removes the footer or logo.',
        args: g.obj({
          id: IdArg,
          footer: g.field(g.optional(g.nullable(g.text({ minLength: 1, maxLength: 120 }))), { docs: 'The footer line; null removes it.' }),
          numbers: g.field(g.optional(g.bool()), { docs: 'Show slide numbers (default true).' }),
          logo: g.field(g.optional(g.nullable(g.text({ minLength: 1, maxLength: 500 }))), { docs: 'The logo\'s resource uri (hub://…); null removes it.' }),
          logoAt: g.optional(g.enum(['top-right', 'top-left', 'bottom-right', 'bottom-left'])),
          skipTitle: g.field(g.optional(g.bool()), { docs: 'Leave them off title slides (default true).' }),
          expect: ExpectArg,
        }),
        returns: Written,
        undo: Before,
        examples: [{ args: { id: 'rec_01JDEC0000000000000000000', footer: 'Quarterly review', logo: 'hub://resources/uploads/2026-12-01/logo.png', logoAt: 'bottom-right' } }],
        status: phases('Branding {args.id}…', 'Branded {output.artifact.title}', 'Branding {args.id} failed', 'Branding decks'),
        effects: WRITE,
        ungrouped: true,
        tags: ['artifacts', 'write'],
      }),
      // ─── Pages ───
      page_outline: fn({
        group: 'pages',
        description: 'An HTML page artifact at a glance: its title, size, scripts and styles, the outside addresses it refers to (which are blocked), and its headings, landmarks (header, nav, main, section…) and every element with an id, each with its line.',
        instructions: 'Use it before element edits on a page you didn\'t just write: the ids and tags it lists are the selectors artifacts/page_read and artifacts/page_edit take.',
        args: g.obj({ id: IdArg }),
        returns: g.obj({ artifact: ArtifactView, title: g.optional(g.text()), bytes: g.num({ min: 0, whole: true }), lines: g.num({ min: 0, whole: true }), scripts: g.num({ min: 0, whole: true }), styles: g.num({ min: 0, whole: true }), external: g.list(g.text()), elements: g.list(g.obj({ tag: g.text(), id: g.optional(g.text()), classes: g.list(g.text()), line: g.optional(g.num({ min: 1, whole: true })), text: g.text() })) }),
        examples: [{ args: { id: 'rec_01JPAG0000000000000000000' } }],
        status: phases('Outlining {args.id}…', 'Outlined {output.artifact.title}', 'Outlining {args.id} failed', 'Outlining pages'),
        effects: READ,
        tags: ['artifacts', 'read'],
      }),
      page_read: fn({
        group: 'pages',
        description: 'The HTML of the elements of a page artifact that match a CSS selector (#total, .card, main h2, button[data-op="add"]), exactly as the source has them, with their lines.',
        instructions: 'Use it to read part of a long page before changing it with artifacts/page_edit or artifacts/edit. At most `limit` matches (default 10) come back; `total` says how many matched.',
        args: g.obj({ id: IdArg, selector: SelectorArg, limit: g.field(g.optional(g.num({ min: 1, max: 50, whole: true })), { docs: 'How many matches (default 10).' }) }),
        returns: g.obj({ total: g.num({ min: 0, whole: true }), matches: g.list(g.obj({ line: g.num({ min: 1, whole: true }), html: hub.types.LongText })), version: g.num({ min: 1, whole: true }) }),
        examples: [{ args: { id: 'rec_01JPAG0000000000000000000', selector: '#controls' } }],
        status: phases('Reading {args.selector}…', 'Read {args.selector}', 'Reading {args.selector} failed', 'Reading elements'),
        effects: READ,
        tags: ['artifacts', 'read'],
      }),
      page_edit: fn({
        group: 'pages',
        description: 'Change the elements of a page artifact that match a CSS selector: replace one, set its inner HTML, add HTML before, after or inside it, remove it, or set or remove an attribute. The rest of the file stays exactly as it was. Returns the new version and its check.',
        instructions: [
          '`action`: replace (the whole element by `html`), inner (its content by `html`), append or prepend (`html` inside it, at the end or start), before or after (`html` next to it), remove, set-attr (`name` and `value`), remove-attr (`name`).',
          'A selector that matches nothing, or several elements without `all: true`, is refused with how many it matched. For text changes inside a script or style use artifacts/edit (exact find and replace).',
        ].join(' '),
        args: g.obj({
          id: IdArg,
          selector: SelectorArg,
          action: g.enum(['replace', 'inner', 'append', 'prepend', 'before', 'after', 'remove', 'set-attr', 'remove-attr']),
          html: g.field(g.optional(hub.types.LongText), { docs: 'The HTML to put in.' }),
          name: g.field(g.optional(g.text({ minLength: 1 })), { docs: 'set-attr / remove-attr: the attribute.' }),
          value: g.field(g.optional(g.text()), { docs: 'set-attr: its value.' }),
          all: g.field(g.optional(g.bool()), { docs: 'Change every match.' }),
          expect: ExpectArg,
        }),
        returns: g.obj({ artifact: ArtifactView, check: Check, changed: g.num({ min: 0, whole: true }) }),
        undo: Before,
        examples: [
          { args: { id: 'rec_01JPAG0000000000000000000', selector: '#total', action: 'inner', html: '<strong>0</strong>' } },
          { args: { id: 'rec_01JPAG0000000000000000000', selector: 'main', action: 'append', html: '<section id="history"><h2>History</h2><ol></ol></section>' } },
        ],
        status: phases('Editing {args.selector}…', 'Edited {args.selector}', 'Editing {args.selector} failed', 'Editing pages'),
        effects: WRITE,
        ungrouped: true,
        tags: ['artifacts', 'write'],
      }),
    },
  })
  .with(({ fns }) => ({
    context: {
      guide: context({
        description: 'How to make, change, check, look at, export and share documents, diagrams, sheets, decks and pages in the person\'s artifacts library.',
        content: [
          '# Artifacts',
          '',
          'An artifact is something the person keeps in their artifacts library: a document (Markdown), a diagram (Mermaid), a sheet (a spreadsheet with formulas), a deck (slides written as Markdown) or a page (one self-contained HTML file, which may be a small app). You write and change its source; the system checks it on every change, draws it as pictures, and exports files for the person to download.',
          '',
          '## Making one',
          '',
          '1. artifacts/create with `kind`, a `title` and the whole `source`. Keep the id it returns.',
          '2. Read the check in the result. Fix every error now; warnings say what won\'t carry to exports or might not fit.',
          '3. Tell the person it is in their Artifacts; the chat shows a card with a preview, Open and Download.',
          '',
          '## The Markdown a document may hold',
          '',
          '- CommonMark with tables, task lists (- [ ] / - [x]), strikethrough, footnotes ([^1]).',
          '- Maths as LaTeX: $E = mc^2$ inline, $$ … $$ on its own lines.',
          '- YAML front matter between --- lines: title, author, date, paper (a4 or letter), theme (classic or modern).',
          '- A diagram: a ```mermaid fence with Mermaid in it.',
          '- A widget (a live chart or table): a ```widget fence holding JSON: {"widget": "widgets/sales_by_month", "args": {"region": "West"}} for a saved widget, {"spec": {…a widget spec…}} written inline, or {"sheet": "<a sheet artifact\'s id>", "range": "Budget!A1:B7", "chart": "bar", "title": "Spending"} for a chart of a sheet\'s range (bar, stacked, percent, horizontal, stacked-horizontal, labels, line, smooth, area, pie, doughnut, waterfall, pareto, mixed or radar; with "colors", "legend", "axis" and "labels" as artifacts/sheet_chart takes them). It draws live in the app and is frozen into exports with the data of that moment.',
          '- Pictures only as resources: ![Team photo](hub://resources/uploads/2026-11-30/team.jpg), or an image of the person\'s images library as ![Team photo](images:rec_…), which always shows its current picture. A picture on the web must be kept first with hub/resource_import.',
          '- No raw HTML (it is left out of PDF and Word).',
          '',
          '## Diagrams',
          '',
          'A diagram\'s source is Mermaid with no fence: its first line names the type (flowchart TD, sequenceDiagram, classDiagram, stateDiagram-v2, erDiagram, gantt, pie, mindmap, timeline, journey, quadrantChart, xychart-beta). Parse errors come back with their line. Flowchart, state, sequence, class, ER and xychart diagrams always draw; the other types draw when the web system is installed, and the check says so when it isn\'t.',
          '',
          '## Sheets',
          '',
          '- Make one with an empty source ("") or a small JSON workbook, then fill it with artifacts/sheet_set: rows of values from a cell, numbers as numbers, formulas starting with = (commas between arguments, English names: SUM, AVERAGE, IF, ROUND, VLOOKUP, XLOOKUP, SUMIFS, PMT, TEXT, DATE).',
          '- Write a formula once and copy it with artifacts/sheet_fill; it moves relative references for you ($ keeps a part fixed).',
          '- Ranges are A1 ranges (B2:D20, C:C, 3:5); a sheet other than the first is named first (Budget!A1:D20).',
          '- Every sheet write recalculates and returns a check that lists each cell showing an error, with its formula and what the error means; cells that err only because they read an erring cell are listed after. Fix the first ones.',
          '- artifacts/sheet_read shows a range as a grid (values, formulas or both); artifacts/sheet_outline the whole workbook. Format with artifacts/sheet_format (number formats like "$#,##0.00" and "0%", bold headers, widths), add rows and columns with artifacts/sheet_rows and artifacts/sheet_cols (references follow), test with artifacts/sheet_check and assertions.',
          '- Make it look finished: artifacts/sheet_format for number presets (currency, percent, date), fonts, borders (outer, inner, top…), indents and row heights; artifacts/sheet_table_style for a whole table look in one call (banded rows, a totals row, filter buttons); artifacts/sheet_layout to merge a title across columns, hide helper columns, turn gridlines off, colour a tab, freeze headers and protect a form; artifacts/sheet_rule for colours that follow the values (scales, data bars, icons, over-limit cells in red).',
          '- Make it work like a form or tracker: artifacts/sheet_validate gives a column a dropdown or limits (the app refuses other input; the check lists cells that break it); artifacts/sheet_annotate puts a note or a link on a cell. Inserted or deleted rows and columns move all of these with them; a sort moves notes and links with their rows.',
          '- Charts: artifacts/sheet_chart over a range whose first column holds the categories and first row the names (bars, stacked, 100%, lines, areas, pies, waterfall, pareto, bars with a line, radar), with its colours, legend, value axis (title, number format, min, max) and value labels; it draws live under the sheet, and goes into documents and decks as a ```widget fence with "sheet".',
          '- Exports: xlsx (formulas and values, formats, borders, merges, rules, dropdowns, notes, links, filters and protection), csv (one sheet\'s values), json, png (a range as it looks, with the sheet\'s charts; dropdowns and protection have no look in a picture).',
          '',
          '## Decks',
          '',
          'A deck is Markdown slides separated by a line with only ---. Optional front matter first: title, author, date, theme (light, dark, classic, midnight, paper, bold, ocean or forest), size ("16:9" or "4:3"); the look over the theme: accent and text (#rrggbb), background (#rrggbb or gradient:#a,#b), font and headingFont (sans, serif, mono, rounded or condensed), scale (small, normal or large); and what shows on every slide: footer, numbers (true or false), logo (a resource uri), logoAt (top-right, top-left, bottom-right or bottom-left), skipTitle (leave them off title slides, default true). Set these with artifacts/deck_style and artifacts/deck_brand.',
          '',
          'In a slide, comments on their own lines set its id (<!-- slide: goals -->, given for you when missing), its layout (<!-- layout: title -->), speaker notes (<!-- notes: … -->) and its own look: <!-- background: #0f172a --> (a colour, gradient:#a,#b or a picture\'s resource uri), <!-- dim: 0.4 --> (darkens a picture background), <!-- color: #ffffff --> (its text) and <!-- align: center -->. Layouts: title, title-image (a title beside its first picture), content (the default), two-column, three-column, comparison (two columns, each headed by its first heading), section, image, quote, big-number (the first heading drawn very large, the text under it its caption), agenda (its list as numbered steps) and blank. On a two-column, three-column or comparison slide, <!-- column --> starts each next column.',
          '',
          'A slide\'s body is the same Markdown as a document: a heading, bullets, a table, a ```mermaid diagram, a ```widget chart, a picture. Slides also read: pictures placed by words in their alt text (![bg](uri) fills the slide behind its text; ![bg right:40%](uri) or ![bg left](uri) takes one side and the text goes beside it; contain or cover says how it fits; ![w:400](uri) or ![h:200](uri) sizes one in pixels; ![fit](uri) makes it as large as its room); callouts (a quote starting > [!note], > [!tip], > [!important], > [!warning] or > [!caution], with an optional title after the marker); filled panels (<!-- box: accent --> … <!-- /box -->, in accent, soft, muted or a #rrggbb colour, not nested); and a table\'s look from a comment just before it (<!-- table: striped -->, minimal, grid or accent-header).',
          '',
          'Keep slides short: about six bullets or one diagram or chart each. The check measures every slide and says which ones won\'t fit (cut words or split them) before you look, and warns when text or the accent is hard to read on its background (contrast under 3:1). Change slides by id with artifacts/deck_replace_slide, artifacts/deck_insert_slide, artifacts/deck_move_slide, artifacts/deck_remove_slide and artifacts/deck_notes, and the look with artifacts/deck_style and artifacts/deck_brand. Exports: pdf, pptx (editable PowerPoint: real text boxes and tables, the footer, numbers and logo on slide masters, charts over sheet ranges as editable PowerPoint charts, other diagrams and widgets as pictures, notes kept; it names the deck\'s fonts, so a computer without them shows a stand-in), html (one file, its fonts inside), md, png of one slide.',
          '',
          '## Pages',
          '',
          'A page is one HTML file with its styles and scripts inline. It gets no network at all, in the app and when drawn: no scripts, styles, fonts or pictures from the web (the check lists any as errors; put them inline or as data: URLs), and no fetch. It runs in a sandboxed frame, so localStorage, cookies and pop-ups don\'t work there. Change it with artifacts/page_edit by CSS selector (replace, inner, append, set-attr…) or artifacts/edit for text inside scripts and styles; artifacts/page_outline lists its ids and sections. Drawing a page (render, pdf, png) uses the web system\'s headless browser; without the web system only the html export works. Its console errors come back with the picture.',
          '',
          '## Templates',
          '',
          'A template is an artifact others are made from. Before making something the person may have one for, look with artifacts/templates, then artifacts/from_template with the slots\' values (or fill "model" to copy it and write it by its guide). To make one, write {{slots}} into an artifact\'s source where values go ({{client.name}}, {{#each items}}…{{/each}}, {{#if discount}}…{{else}}…{{/if}}, {{money total}}, {{date due "D MMM YYYY"}}), the same way in every kind, and declare them with artifacts/template_set. A template is checked and drawn filled with sample values.',
          '',
          '## Changing one',
          '',
          '- Small change (a word, a line, a node): artifacts/edit with exact find and replace, copied from artifacts/read.',
          '- A section of a document: artifacts/doc_outline for the keys, artifacts/doc_read_section to read it, then artifacts/doc_replace_section, artifacts/doc_insert or artifacts/doc_move_section.',
          '- A sheet: always the sheet_* fns, never edit or rewrite on its JSON.',
          '- Most of it: artifacts/rewrite with the whole new source.',
          '- Pass `expect` with the version you read, so a change the person made in the editor meanwhile isn\'t lost; if it is refused, read again and redo the change.',
          '',
          '## Looking at it',
          '',
          'After big layout changes (a new table, diagram, chart or slide, a long rewrite), or when the person asks how it looks, artifacts/render draws one page, slide, range or page as a picture; look at it with hub/resource_send and its uri. Don\'t render after every small edit, and fix check errors first.',
          '',
          '## Files',
          '',
          'artifacts/export makes the file, kept as a hub resource the person downloads from the chat card or the Artifacts page: a document as pdf, docx, html, md or png; a diagram as svg, png, pdf or mmd; a sheet as xlsx, csv, json or png; a deck as pdf, pptx, html, md or png; a page as html, pdf or png. Only when they ask for it in a folder, save it there with fs/save_resource.',
          '',
          '## Sharing',
          '',
          'artifacts/share puts a copy in the shared library everyone sees (only when the person asks); sharing again updates it, artifacts/unshare takes it away. Others read and export shared copies, and change only their own copies (artifacts/copy). artifacts/list and artifacts/search look in the shared library with library: shared.',
          '',
          '## History',
          '',
          'Every change is a version: artifacts/versions lists them, artifacts/diff compares two, artifacts/revert brings one back.',
        ].join('\n'),
        fns: [fns.create, fns.edit, fns.doc_outline, fns.sheet_set, fns.deck_outline, fns.page_edit, fns.render, fns.export, fns.templates, fns.from_template],
        tags: ['artifacts'],
      }),
      basics: context({
        title: 'Artifacts',
        description: 'Keeping documents, diagrams, sheets, decks and pages in the person\'s artifacts library, made and changed in chats.',
        summary: 'For a document, diagram, spreadsheet, presentation or small web page to keep, use artifacts/create and change it with the artifacts fns; exports are downloads.',
        content: [
          'An **artifact** (the artifacts system) is a document (Markdown), diagram (Mermaid), sheet (spreadsheet with formulas), deck (slides) or page (a small self-contained HTML page or app) the person keeps in their artifacts library. When they want one to keep, edit, download or share (a report, plan, flowchart, budget, tracker, presentation, calculator), make it with artifacts/create instead of only answering in the chat, and change it with the artifacts fns rather than writing it out again.',
          'Every change returns a check: fix the errors it lists. Look at it with artifacts/render and hub/resource_send only after big layout changes. artifacts/export makes the files they download (PDF, Word, Excel, CSV, PowerPoint, HTML, SVG, PNG). Load artifacts/guide before the first one.',
          'When they may have a **template** for it (an invoice, a weekly report, "our" proposal), look with artifacts/templates first and make it with artifacts/from_template.',
        ].join('\n'),
        fns: [fns.create, fns.search, fns.templates],
        tags: ['artifacts'],
        inject: { into: [agents.startingWith(hub.fns.chat)] },
      }),
    },
  }));

/** The artifacts contract's type. */
export type ArtifactsContract = typeof artifacts;
