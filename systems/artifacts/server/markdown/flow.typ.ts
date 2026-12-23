/**
 * The Typst functions that let text run beside a picture and fill columns evenly, which Typst has no functions for.
 * Adapted from the `wrap-it` package 0.1.1 by Nathan Jessurun (public domain, the Unlicense; see the system's NOTICE):
 * the same idea (measure the text as it grows, split it where it no longer fits), with the split found by halving,
 * only text, paragraphs, lists and text styles ever split (anything else moves whole), and columns added. It is
 * written into the documents that use it, so nothing is fetched and nothing is read from a disk.
 */
export const FLOW_TYPST = `#let flow-split(body, fits) = {
  if fits(body) { return (body, none) }
  let func = body.func()
  // the most of n pieces that fit, given a test of the first k
  let most(n, test) = {
    let low = 0
    let high = n
    while low < high {
      let mid = calc.ceil((low + high) / 2)
      if test(mid) { low = mid } else { high = mid - 1 }
    }
    low
  }
  if func == text {
    let words = body.text.split(" ")
    let count = most(words.len() - 1, k => fits(text(words.slice(0, k).join(" "))))
    if count == 0 { return (none, body) }
    return ([#text(words.slice(0, count).join(" "))#context linebreak(justify: par.justify)], text(words.slice(count).join(" ")))
  }
  if func == [].func() {
    let children = body.children
    let count = most(children.len() - 1, k => fits(children.slice(0, k).join()))
    let before = children.slice(0, count)
    let (head, tail) = flow-split(children.at(count), c => fits((..before, c).join()))
    let after = children.slice(count + 1)
    if tail != none { after.insert(0, tail) }
    // a split between two paragraphs keeps the space between them with what comes after
    while head == none and before.len() > 0 and before.last() in ([ ], parbreak()) { after.insert(0, before.pop()) }
    if head != none { before.push(head) }
    return (if before.len() == 0 { none } else { before.join() }, after.join())
  }
  if func in (list, enum) {
    let fields = body.fields()
    let items = fields.remove("children")
    let count = most(items.len() - 1, k => fits(func(..fields, ..items.slice(0, k))))
    if count == 0 { return (none, body) }
    let head = func(..fields, ..items.slice(0, count))
    if func == enum { fields.insert("start", fields.at("start", default: 1) + count) }
    return (head, func(..fields, ..items.slice(count)))
  }
  let rebuild = if func == text(red)[x].func() { c => func(c, body.styles) } else if func in (strong, emph, strike, underline, highlight, smallcaps) {
    let fields = body.fields()
    let _ = fields.remove("body")
    c => func(..fields, c)
  }
  if rebuild == none { return (none, body) }
  let (head, tail) = flow-split(body.at("body", default: body.at("child", default: none)), c => fits(rebuild(c)))
  if head == none { return (none, body) }
  (rebuild(head), if tail == none { none } else { rebuild(tail) })
}
#let flow-beside(side, width, picture, body) = layout(size => {
  let w = calc.min(width(size.width), size.width * 0.8)
  let gap = 1.2em.to-absolute()
  let fixed = block(width: w, picture)
  let high = measure(fixed).height + 0.25em.to-absolute()
  let (head, tail) = flow-split(body, c => measure(block(width: size.width - w - gap, c)).height <= high)
  let cells = if side == left { (fixed, head) } else { (head, fixed) }
  [#box(width: 100%, grid(columns: if side == left { (w, 1fr) } else { (1fr, w) }, column-gutter: gap, ..cells))#tail]
})
#let flow-columns(count, gap, body) = layout(size => {
  let space = gap.to-absolute()
  let w = (size.width - space * (count - 1)) / count
  let tall(c) = measure(block(width: w, c)).height
  let goal = tall(body) / count
  // longer than a page: fill each page's columns in turn
  if goal > size.height * 0.95 { return columns(count, gutter: gap, body) }
  let parts = ()
  for _ in range(60) {
    parts = ()
    let rest = body
    for _ in range(count - 1) {
      if rest == none { break }
      let (head, tail) = flow-split(rest, c => tall(c) <= goal + 0.1pt)
      parts.push(head)
      rest = tail
    }
    parts.push(rest)
    if rest == none or tall(rest) <= goal + 0.1pt { break }
    goal = goal * 1.04 + 2pt
  }
  grid(columns: (1fr,) * count, column-gutter: space, ..parts.map(part => if part == none { [] } else { part }))
})
`;
