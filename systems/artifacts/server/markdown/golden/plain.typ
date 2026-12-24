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

Text before any heading, the ratio a:b is 3:2 at 10:30, see note:x and C:\\temp, :smile: and std::vector.

#heading(level: 1)[Launch plan]

Words with #emph[em], #strong[strong], #strike[gone], #raw("code"), #link("https://example.com/a:b?c=d")[a link], #link("https://example.com")[https:\/\/example.com], #link("http://www.example.com")[www.example.com] and #link("mailto:ann@example.com")[ann\@example.com].
A hard break#linebreak()there, {braces} and \[brackets\]{.class} and :sup\[2\] and a trailing {word}.

#heading(level: 2)[Goals {a, b}]

#list(tight: true, [one
#list(tight: true, [nested #strong[deep]])], [☐ todo], [☑ done: 4:5])

#enum(tight: true, start: 3, [three], [four

a second paragraph])

#quote(block: true)[quoted text

#list(tight: true, [in a quote])]

::name is not a directive

:: nor is this ::

#heading(level: 2)[Goals {a, b}]

#table(
  columns: 3,
  align: (left, center, right,),
  fill: (_, y) => if y == 0 { luma(240) },
  table.header([Left], [Mid], [Right]),
  [a:b], [#raw("c")], [#strong[3]],
  [only], [], []
)

#raw(block: true, lang: "ts", "const x: string = \"y\"; // ::: note")

#raw(block: true, "indented ::: note")

$ 1/2 : sqrt(x) $

Inline $x^2 : y$ and a note#footnote[The note: with #strong[bold].] and #link("https://example.com")[ref] and #box(image("/f/a.png", height: 1.2em, alt: "inline")) here.

#align(center, layout(size => image("/f/a.png", width: calc.min(100pt, size.width), alt: "Alone")))

#block(stroke: 0.5pt + luma(180), inset: 8pt, width: 100%)[#text(fill: luma(90))[Missing: not drawn]]{not attributes}

#block(width: 100%, breakable: false)[#align(center, layout(size => image("/f/d.svg", width: calc.min(300pt, size.width), alt: "Diagram")))
#align(center)[#text(size: 0.85em, fill: luma(90))[Drawn]]]

#block(stroke: 0.5pt + luma(180), inset: 8pt, width: 100%)[#text(fill: luma(90))[no widgets]]

#heading(level: 3)[Skipped]

#line(length: 100%, stroke: 0.5pt + luma(180))
