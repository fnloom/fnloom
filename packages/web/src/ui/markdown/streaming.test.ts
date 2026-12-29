/**
 * Markdown that streams in redraws only its last blocks: the settled ones above (a closed code block, a list) are the
 * same parsed objects (`MarkdownParser`) drawn by components of their own (`MarkdownBlock`), so they aren't drawn again.
 */
import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import type { ComponentPublicInstance } from 'vue';
import UiMarkdown from './UiMarkdown.vue';

const updates = new Map<string, number>();
const counted = {
  updated(this: ComponentPublicInstance) {
    const name = this.$options.name ?? (this.$options as { __name?: string }).__name ?? 'anonymous';
    updates.set(name, (updates.get(name) ?? 0) + 1);
  },
};

describe('markdown streaming in', () => {
  it('redraws the block that grows, not the settled ones before it', async () => {
    const start = '# Plan\n\n```ts\nconst a = 1;\n```\n\n- one\n- two\n\nThe last paragraph';
    const view = mount(UiMarkdown, { props: { source: start }, global: { mixins: [counted] } });
    updates.clear();
    let source = start;
    for (const word of [' keeps', ' growing', ' word', ' by', ' word.']) {
      source += word;
      await view.setProps({ source });
    }
    expect(view.text()).toContain('The last paragraph keeps growing word by word.');
    expect(updates.get('UiCodeBlock') ?? 0).toBe(0);
    // the growing paragraph, and at most the block before it while its end is still being decided
    expect(updates.get('MarkdownBlock') ?? 0).toBeLessThanOrEqual(10);
    expect(view.findAll('pre')).toHaveLength(1);
    expect(view.findAll('li')).toHaveLength(2);
  });
});
