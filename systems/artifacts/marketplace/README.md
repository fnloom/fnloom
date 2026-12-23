# Artifacts

Documents, diagrams, spreadsheets, slide decks and small HTML pages that the chat and a person write together. Every
change is checked, drawn as a picture, and can be exported.

## What you can ask

- "Write a one-page project brief from this thread."
- "Make the brief a formal report: a title page, contents, numbered headings and page numbers in the footer."
- "Draw the order flow as a sequence diagram."
- "Make a spreadsheet of these expenses with totals per month and a chart."
- "Make it a tracker: a Status dropdown, overdue rows in red, a banded table with filters, and lock everything but the
  inputs."
- "Turn the brief into a five-slide deck and export it as PowerPoint."
- "Give the deck a dark theme in our brand orange, our logo bottom right, and a big-number slide for the 42%."
- "Save this invoice as a template, with the client, the due date and the lines as slots."
- "Make this month's invoice for Acme from my template."

## Looking at a document

**View** shows it as its exports look, light or dark, with charts and diagrams live. **Pages** shows the real pages of its
PDF. **Source** is its Markdown.

## Templates

Any artifact can be a template: slots such as `{{client}}` and `{{#each items}}` mark what changes, in every kind. The
Templates tab shows each one filled with sample values; use it by filling in a form, or let the agent write it from the
chat and the template's guide. Shared templates are there for everyone.

Bring your company's own: upload a Word, PowerPoint or Excel file or template to keep only its look, or all of it with
its merge fields and `{{name}}` as slots. **Use a look** puts a template's look on a document, deck or sheet you already
have, without changing its words. Templates download as Office templates (.dotx, .potx, .xltx), with real merge fields
in Word.

## What it needs

- Nothing to set up. The Web system draws its Mermaid diagrams (flowcharts, sequence diagrams and more); Widgets and
  Images add charts and pictures.

## Events

What a hook can react to (Admin › Events turns each on or off): an artifact made, changed (once per chat turn in a
while, not for every small edit), found broken by its check, reverted, exported, shared or taken out of the shared
library, copied and deleted. Each is seen by whoever sees the artifact.

## Limits

- Exports, by kind: a document as PDF, Word, HTML, Markdown or a PNG of a page; a diagram as SVG, PNG, PDF or
  Mermaid; a sheet as Excel, CSV, JSON or a PNG of a range; a deck as PDF, PowerPoint, HTML, Markdown or a PNG of a
  slide; a page as HTML, PDF or PNG. Documents, decks and sheets also as Word, PowerPoint and Excel templates.
- Imports: Word, OpenDocument text, RTF, EPUB, PDF and Markdown files become documents; PowerPoint and OpenDocument
  presentations decks; Excel, OpenDocument and CSV spreadsheets sheets; HTML files pages; Mermaid files diagrams. Each
  import says what it kept, changed and left out. Files of old Office versions (.doc, .ppt, .xls) are refused.
- Each artifact keeps its versions. Removing one takes it out of the library; its versions stay, and undo brings it
  back. Sharing asks first, as every change does unless a rule allows it.
