/**
 * The app's slide view: a deck's look and brand read from its front matter, each slide laid out (title, columns,
 * callouts, panels, table looks, backdrop and split pictures, sized pictures, its own background and text), and the
 * slides drawn with them.
 */
import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import { h } from 'vue';
import DeckSlides from './DeckSlides.vue';
import { deckSlides } from './library.ts';

const DECK = `---
theme: ocean
accent: "#f59e0b"
font: rounded
footer: ACME
logo: hub://resources/logo.png
logoAt: bottom-left
---

<!-- layout: title-image -->
# Launch

![Hills](hub://resources/hills.png)

---

<!-- layout: comparison -->
<!-- background: #ffffff -->
<!-- color: #111111 -->
# Before and after

## Before
- Slow

<!-- column -->

## After
- Fast

---

# Notes

> [!warning] Careful
> Two are late.

<!-- box: soft -->
Panel text
<!-- /box -->

<!-- table: accent-header -->
| A | B |
|--|--|
| 1 | 2 |

![w:300 Small](hub://resources/s.png)

![bg left:30%](hub://resources/side.png)

---

<!-- dim: 0.5 -->
# Big

![bg](hub://resources/city.png)
`;

describe('the slide view', () => {
  it('reads the look, brand and each slide\'s layout', () => {
    const deck = deckSlides(DECK);
    expect(deck.look).toMatchObject({ accent: '#f59e0b', font: { name: 'Nunito' }, fill: { kind: 'gradient' } });
    expect(deck.brand).toEqual({ footer: 'ACME', logo: 'hub://resources/logo.png', logoAt: 'bottom-left', numbers: true, skipTitle: true });
    const [cover, compare, notes, big] = deck.slides.map((slide) => slide.view);
    expect(cover).toMatchObject({ title: 'Launch', split: { markdown: '![Hills](hub://resources/hills.png)', side: 'right', share: 0.45 } });
    expect(compare?.columns).toHaveLength(2);
    expect(compare).toMatchObject({ fill: { kind: 'solid', color: '#ffffff' }, color: '#111111', look: { text: '#111111' } });
    expect(notes?.columns[0]?.map((block) => block.kind)).toEqual(['callout', 'box', 'table', 'picture']);
    expect(notes?.columns[0]?.[0]).toMatchObject({ kind: 'callout', label: 'Careful', markdown: 'Two are late.' });
    expect(notes?.columns[0]?.[3]).toMatchObject({ kind: 'picture', width: 300, markdown: '![Small](hub://resources/s.png)' });
    expect(notes?.split).toMatchObject({ side: 'left', share: 0.3 });
    expect(big).toMatchObject({ dim: 0.5, backdrop: { markdown: '![](hub://resources/city.png)' }, look: { text: '#ffffff' } });
  });

  it('draws slides with their pictures, panels, callouts, tables and brand', () => {
    const view = mount(DeckSlides, {
      props: { source: DECK },
      slots: { default: (props: { markdown: string }) => h('div', { class: 'md' }, props.markdown) },
    });
    // what is drawn on a slide reads the slide's colours, not the page's
    const faces = view.findAll('.face').map((one) => one.attributes('style') ?? '');
    expect(faces.every((one) => /--surface: #[0-9a-f]{6}/i.test(one))).toBe(true);
    expect(view.findAll('[data-testid=deck-split]')).toHaveLength(2);
    expect(view.findAll('[data-testid=deck-backdrop]')).toHaveLength(1);
    expect(view.find('[data-testid=deck-callout]').text()).toContain('Careful');
    expect(view.find('[data-testid=deck-box]').exists()).toBe(true);
    expect(view.find('[data-testid=deck-table]').classes()).toContain('table-accent-header');
    // the brand skips the title slide
    expect(view.findAll('[data-testid=deck-logo]')).toHaveLength(3);
    expect(view.findAll('.footer').map((one) => one.text())).toEqual(['ACME', 'ACME', 'ACME']);
  });
});
