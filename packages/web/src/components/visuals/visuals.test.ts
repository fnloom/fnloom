import { BUILT_IN_ENTRIES, columnFacts, rankVisuals, type ResultColumn, type ResultTable } from '@fnloom/core';
import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import { chartColor, LIGHT_PALETTE, readPalette } from './palette.ts';
import ValueVisual from './ValueVisual.vue';

const col = (name: string, kind: ResultColumn['kind']): ResultColumn => ({ name, kind, nullable: true });
const tableOf = (columns: ResultColumn[], rows: ResultTable['rows']): ResultTable => ({ columns, rows, offset: 0, truncated: false, sort: [] });

describe('the value cards (the app draws them; every chart is the widgets system’s)', () => {
  it('shows each bound value as a card, or the first large, and drills into its row', async () => {
    const table = tableOf([col('open', 'integer'), col('done', 'integer')], [[4, 9]]);
    const rank = rankVisuals(BUILT_IN_ENTRIES, columnFacts(table), table).find((r) => r.visual === 'value');
    const props = { table, title: 'Tasks', facts: columnFacts(table), bind: rank?.bind ?? {}, palette: LIGHT_PALETTE };
    const cards = mount(ValueVisual, { props: { ...props, style: 'cards' } });
    expect(cards.findAll('[data-testid=value-card]').map((c) => c.text())).toEqual(['Open4', 'Done9']);
    // the humanized name shows, the raw name is the hover text
    expect(cards.findAll('[data-testid=value-card] .label').map((c) => c.attributes('title'))).toEqual(['open', 'done']);
    await cards.get('[data-testid=value-card]').trigger('click');
    expect(cards.emitted('drill')).toEqual([[0]]);
    const single = mount(ValueVisual, { props: { ...props, style: 'single' } });
    expect(single.get('.big').text()).toBe('Open4');
  });
});

describe('the chart palette', () => {
  it('turns the tokens’ OKLCH colours into hex ECharts reads, keeping anything else', () => {
    expect(chartColor('oklch(0.55 0.17 268)')).toMatch(/^#[0-9a-f]{6}$/);
    expect(chartColor('oklch(1 0 0)')).toBe('#ffffff');
    expect(chartColor('oklch(0 0 0 / 0.5)')).toBe('#00000080');
    expect(chartColor('rgb(1, 2, 3)')).toBe('rgb(1, 2, 3)');
  });

  it('is read where the chart stands: a slide has its own font and its own light or dark', () => {
    const slide = document.createElement('div');
    slide.style.fontFamily = 'Georgia';
    slide.style.setProperty('color-scheme', 'dark');
    document.body.append(slide);
    expect(readPalette(document, slide)).toMatchObject({ font: 'Georgia', dark: true });
    expect(readPalette().dark).toBe(false);
    expect(slide.children).toHaveLength(0);
    slide.remove();
  });
});
