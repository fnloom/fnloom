/**
 * The documents the preview draws: one with a look and every kind of block, the same text with no look, a hostile one
 * that tries to run and load things, and a long one. Pictures are files the preview serves.
 */
const TEXT = 'The work went to plan for most of the period, with two changes along the way. It has **bold words**, a [link](https://example.com/report), `code`, *italic text* and ***both***, so each can be seen in place.';

const BODY = `# Overview

${TEXT}

![A picture beside the text](hub://resources/hills.svg "Beside the text"){width=35% float=right #beside} ${TEXT} ${TEXT}

A second paragraph runs on beside it. See [the tables](#tables) or [the list](/s/artifacts/library).

- One thing
- Another

1. First
2. Second

- [x] Done
- [ ] Still to do

## How it goes

\`\`\`mermaid {width=70% caption="The steps" #steps}
flowchart LR
  A[Draft] --> B[Review]
  B --> C[Done]
\`\`\`

\`\`\`widget {caption="By month"}
{"widget": "widgets/sales"}
\`\`\`

# Tables {#tables}

:::table{look=accent-header caption="Costs by area"}
| Area | First quarter | Second quarter | Third quarter | Fourth quarter | Notes |
|:--|--:|--:|--:|--:|:--|
| North | 1,200 | 1,340 | 1,100 | 1,420 | Steady |
| South | 900 | 870 | 940 | 1,010 | Two sites closed for repairs |
| West | 640 | 700 | 720 | 760 | New this year |
:::

| Item | Count |
|---|--:|
| Plain table | 12 |
| With a longer name | 7 |

# Layout

> [!tip] Worth knowing
> A callout with \`code\` and a [link](https://example.com).

:::box[In short]{tone=soft}
A soft panel with a list:

- one
- two
:::

::::box{tone=accent}
### On the accent
Light text on it, with a [link](https://example.com).

:::note
A callout inside.
:::
::::

:::columns{count=2}
${TEXT} ${TEXT}

${TEXT}
:::

> A quotation from someone.

\`\`\`js
export function total(items) {
  return items.reduce((sum, item) => sum + item.price, 0); // a long line that has to scroll sideways on a phone
}
\`\`\`

The area is $A = \\pi r^2$, and

$$\\int_0^1 x^2\\,dx = \\frac{1}{3}$$

:mark[Marked], :kbd[Ctrl+S], :span[coloured]{color="#b91c1c"} and a note[^1].

![A picture in the middle](hub://resources/city.svg "In the middle"){width=60%}

[^1]: The note's text.
`;

/** A document with a look of its own. */
export const STYLED = `---
title: Quarterly review
subtitle: Results and next steps
author: Ann Lee
date: 2026-12-22
theme: report
numbered: true
toc: {depth: 1}
header: "{title}"
footer: "Page {page} of {pages}"
---

${BODY}`;

/** Plain Markdown, as most documents are. */
export const PLAIN = `---
title: Quarterly review
author: Ann Lee
---

# Overview

${TEXT}

![A picture](hub://resources/hills.svg)

- One thing
- Another

## How it goes

\`\`\`mermaid
flowchart LR
  A[Draft] --> B[Review]
  B --> C[Done]
\`\`\`

\`\`\`widget
{"widget": "widgets/sales"}
\`\`\`

| Area | First quarter | Second quarter | Third quarter | Fourth quarter | Notes |
|:--|--:|--:|--:|--:|:--|
| North | 1,200 | 1,340 | 1,100 | 1,420 | Steady |
| South | 900 | 870 | 940 | 1,010 | Two sites closed for repairs |

> A quotation from someone.

\`\`\`js
export function total(items) {
  return items.reduce((sum, item) => sum + item.price, 0); // a long line that has to scroll sideways on a phone
}
\`\`\`

The area is $A = \\pi r^2$, and a note[^1].

[^1]: The note's text.
`;

/** A document that tries to run, load and send things: what worked would set \`window.hit\` or ask the preview for \`/hit\`. */
export const HOSTILE = `---
title: "<img src=x onerror=top.hit=1>"
theme: report
accent: "#b91c1c"
header: "</style><script>top.hit=2</script>"
---

# <script>top.hit=3</script> Heading {#x"onclick="top.hit=4}

<script>top.hit=5</script>
<img src="/hit?raw" onerror="top.hit=6">
<style>@import url(/hit?import); body { background: url(/hit?css) }</style>
<iframe src="/hit?frame"></iframe>

[Script](javascript:top.hit=7) [Data](data:text/html,<script>top.hit=8</script>) [Other](vbscript:hit) [Fine](https://example.com/fine)

![x" onload="top.hit=9](hub://resources/hills.svg){width="50%;background:url(/hit?width)"}

:span[text]{color="red;background:url(/hit?colour)"}

:::box{tone="#fff;background:url(/hit?tone)"}
In a box.
:::

\`\`\`widget
{"widget": "x</script><script>top.hit=10</script>"}
\`\`\`
`;

/** Forty chapters with a table each. */
export const LONG = `---
title: The long one
theme: report
numbered: true
toc: true
---

${Array.from({ length: 40 }, (_unused, index) => `# Chapter ${String(index + 1)}\n\n${`${TEXT} `.repeat(6)}\n\n| Area | Value |\n|---|--:|\n| North | ${String(index)} |\n| South | 12 |\n\n${`${TEXT} `.repeat(6)}\n`).join('\n')}`;
