#set page(paper: "a4", margin: (x: 2.2cm, y: 2.4cm), numbering: "1")
#set text(font: "Libertinus Serif", size: 11pt, lang: "en")
#set par(justify: true, leading: 0.65em)
#set heading(numbering: none)
#show heading: set text(font: "Inter", weight: "semibold")
#show raw: set text(font: "DejaVu Sans Mono", size: 0.9em)
#show raw.where(block: true): block.with(fill: luma(246), inset: 8pt, radius: 3pt, width: 100%)
#show link: set text(fill: rgb("#1d4ed8"))
#set table(stroke: 0.5pt + luma(190), inset: 6pt)
#show table.cell.where(y: 0): set text(weight: "semibold")
#show quote.where(block: true): block.with(stroke: (left: 2pt + luma(200)), inset: (left: 10pt, y: 4pt))
#set document(title: "Q3: \"review\" & more", author: "Ann")

#align(center)[#text(font: "Inter", size: 20pt, weight: "bold")[Q3: \"review\" & more]]
#align(center)[#text(fill: luma(90))[Ann · 2026\-12\-22]]
#v(1em)

#heading(level: 1)[First]

A paragraph.

#heading(level: 1)[Second]

#enum(tight: true, start: 1, [one], [two])
