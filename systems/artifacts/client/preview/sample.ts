/**
 * The decks the preview draws: a tour of every styling feature (layouts, backgrounds, pictures, panels, callouts,
 * table looks, the brand), and a short deck in each theme. Pictures are files the preview serves.
 */
import { DECK_THEMES } from '../../shared/deck-look.ts';

/** A tour of every styling feature in a theme, with front matter lines added. */
export function tour(theme: string, extra = ''): string {
  return `---
title: Styling tour
theme: ${theme}
footer: ACME · Quarterly review
logo: /pictures/logo.svg
logoAt: bottom-right
${extra}---

<!-- slide: cover -->
<!-- layout: title-image -->
# Spring launch

Quarterly review, March 2026

![Hills at dawn](/pictures/hills.svg)

---

<!-- slide: number -->
<!-- layout: big-number -->
# 42%

of new customers came from referrals

---

<!-- slide: three -->
<!-- layout: three-column -->
# Three pillars

### Speed
- Faster builds
- Fewer steps

<!-- column -->

### Quality
- Fewer bugs
- Clear reviews

<!-- column -->

### Reach
- Two new regions
- Partner deals

---

<!-- slide: compare -->
<!-- layout: comparison -->
# Before and after

## Before
- Manual reports
- Weekly sync

<!-- column -->

## After
- Live dashboards
- Async updates

---

<!-- slide: agenda -->
<!-- layout: agenda -->
# Agenda

- Where we are
- What changed
- What comes next
- Questions

---

<!-- slide: callouts -->
# Notes and panels

> [!note]
> Numbers are as of March 1.

> [!tip] Pro tip
> Share the deck as HTML for phones.

> [!warning]
> Two suppliers are late.

<!-- box: accent -->
**Goal:** 50 beta customers by May.
<!-- /box -->

---

<!-- slide: tables -->
<!-- layout: two-column -->
# Table looks

<!-- table: striped -->
| Month | Sales |
|:--|--:|
| Jan | 10 |
| Feb | 14 |
| Mar | 18 |

<!-- column -->

<!-- table: accent-header -->
| Region | Share |
|:--|--:|
| North | 40% |
| South | 35% |
| West | 25% |

---

<!-- slide: split -->
# The view from here

- Clear skies ahead
- Room to grow
- New markets

![bg right:40%](/pictures/hills.svg)

---

<!-- slide: backdrop -->
<!-- layout: section -->
<!-- dim: 0.45 -->
# Part two: the city

![bg](/pictures/city.svg)

---

<!-- slide: gradient -->
<!-- background: gradient:#0f766e,#1e3a8a -->
<!-- color: #ffffff -->
<!-- align: center -->
# A slide of its own

Its own gradient, white text, centred.

---

<!-- slide: sized -->
# Pictures sized

![w:300 Hills](/pictures/hills.svg)
`;
}

/** A short deck in each theme: a title slide and a content slide with a callout and a table. */
export const THEME_DECKS: ReadonlyArray<{ theme: string; source: string }> = DECK_THEMES.map((theme) => ({
  theme,
  source: `---\ntheme: ${theme}\nfooter: ${theme}\n---\n\n<!-- layout: title -->\n# The ${theme} theme\n\nA look for every deck\n\n---\n\n# What it holds\n\n- Bullets in the body font\n- Links like [this one](https://example.com)\n\n> [!tip]\n> Callouts take the theme's shades.\n\n<!-- table: accent-header -->\n| Part | Share |\n|:--|--:|\n| One | 60% |\n| Two | 40% |\n`,
}));
