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
  slide; a page as HTML, PDF or PNG.
- Each artifact keeps its versions. Removing one takes it out of the library; its versions stay, and undo brings it
  back. Sharing asks first, as every change does unless a rule allows it.
