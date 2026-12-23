/**
 * An mdast tree as fnloom Markdown: `mdast-util-to-markdown` does the escaping, so words that look like Markdown stay
 * words, with rules of ours on top for what only our documents read (attribute braces, `:mark[…]`, `\newpage`). What
 * the format says beside the tree (`{width=50%}`, a merged cell's `<`) is written as it is with `raw`.
 */
import type { Html, Root, RootContent } from 'mdast';
import { directiveToMarkdown } from 'mdast-util-directive';
import { gfmToMarkdown } from 'mdast-util-gfm';
import { mathToMarkdown } from 'mdast-util-math';
import { toMarkdown, type Unsafe } from 'mdast-util-to-markdown';
import { INLINE_NAMES } from '../markdown/directives.ts';

/** Text written as it is, never escaped: only for syntax this system writes itself, never for a file's words. */
export function raw(value: string): Html {
  return { type: 'html', value };
}

const UNSAFE: Unsafe[] = [
  // an inline directive is one only by a known name, right before its bracket (which may start the next node: a link)
  { character: ':', after: `(?:${INLINE_NAMES.join('|')})(?:\\[|$)`, inConstruct: 'phrasing' },
  // braces right after a picture, or at the end of a heading, would be its attributes
  { character: '{', before: '[)}]', inConstruct: 'phrasing' },
  { character: '{', after: '[^{}]*\\}\\s*$', inConstruct: 'headingAtx' },
  // LaTeX's page break is read as ours
  { atBreak: true, character: '\\', after: '(?:newpage|pagebreak)' },
];

/** The directives' own rules, without the one that escapes every colon before a letter: only known names are read. */
function directives() {
  const { unsafe, ...rest } = directiveToMarkdown();
  return { ...rest, unsafe: (unsafe ?? []).filter((one) => !(one.character === ':' && one.before === '[^:]')) };
}

/** Blocks as Markdown. */
export function markdownOf(children: RootContent[]): string {
  const root: Root = { type: 'root', children };
  return toMarkdown(root, {
    bullet: '-', bulletOther: '*', emphasis: '*', strong: '*', rule: '-', fence: '`', fences: true, listItemIndent: 'one', incrementListMarker: true,
    extensions: [gfmToMarkdown({ tablePipeAlign: false }), mathToMarkdown(), directives()], unsafe: UNSAFE,
  });
}
