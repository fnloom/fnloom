/**
 * Markdown a model wrote for a scanned page, as an import tree's blocks. What a page says is a stranger's words, and the
 * model that read it may have been talked into anything by them, so nothing it wrote is used as it is: only the plain
 * things a page can hold (headings, paragraphs, lists, tables, notes, maths) come through, by construction, and are
 * written again by our own writer. Pictures, HTML, widgets, directives and any link but a web or mail address don't.
 */
import type { Nodes, PhrasingContent, RootContent } from 'mdast';
import { parseDoc } from '../markdown/parse.ts';
import { attribute } from '../markdown/directives.ts';
import type { Block, Heading, Inline, ListItem, Note, RunLook, TableCell } from './tree.ts';

/** What a page says. */
export interface PageText {
  readonly blocks: Block[];
  readonly notes: Note[];
}

const SAFE_LINK = /^(?:https?:\/\/|mailto:)[^\s]+$/i;
const TONES = ['note', 'tip', 'important', 'warning', 'caution'] as const;

/** A page's Markdown as blocks; its notes are named after the page, so two pages' never meet. */
export function pageBlocks(markdown: string, page: number): PageText {
  const { tree } = parseDoc(unfenced(markdown).replaceAll('\0', ''));
  const notes: Note[] = [];
  const name = (id: string) => `p${String(page)}-${id.replace(/[^\w-]+/g, '').slice(0, 20)}`;
  const known = new Set(tree.children.flatMap((node) => (node.type === 'footnoteDefinition' ? [name(node.identifier)] : [])));
  const inlines = (nodes: readonly PhrasingContent[], look: RunLook = {}, link?: string): Inline[] => nodes.flatMap((node): Inline[] => {
    const text = (value: string, more: RunLook = {}): Inline[] => (value === '' ? [] : [{ kind: 'text', text: value.replace(/\s*\n\s*/g, ' '), look: { ...look, ...more }, ...(link === undefined ? {} : { link }) }]);
    switch (node.type) {
      case 'text': return text(node.value);
      case 'inlineCode': return text(node.value, { code: true });
      case 'strong': return inlines(node.children, { ...look, bold: true }, link);
      case 'emphasis': return inlines(node.children, { ...look, italic: true }, link);
      case 'delete': return inlines(node.children, { ...look, strike: true }, link);
      case 'link': return inlines(node.children, look, SAFE_LINK.test(node.url) ? node.url : undefined);
      case 'linkReference': return inlines(node.children, look, link);
      case 'textDirective': return inlines(node.children, look, link);
      case 'break': return [{ kind: 'break' }];
      case 'html': return /^<br\b/i.test(node.value) ? [{ kind: 'break' }] : [];
      case 'inlineMath': return [{ kind: 'math', tex: node.value }];
      case 'footnoteReference': return known.has(name(node.identifier)) ? [{ kind: 'note', note: name(node.identifier) }] : text(node.identifier, { sup: true });
      case 'image': case 'imageReference': return text(node.alt ?? '');
    }
  });
  const paragraph = (nodes: readonly PhrasingContent[], more: Pick<Extract<Block, { kind: 'paragraph' }>, 'align' | 'role'> = {}): Block[] => {
    const made = inlines(nodes);
    return made.length === 0 ? [] : [{ kind: 'paragraph', inlines: made, ...more }];
  };
  const blocks = (nodes: readonly Nodes[], more: Pick<Extract<Block, { kind: 'paragraph' }>, 'align' | 'role'> = {}): Block[] => nodes.flatMap((node): Block[] => {
    switch (node.type) {
      case 'heading': { const heading: Heading = { kind: 'heading', level: node.depth, inlines: inlines(node.children) }; return heading.inlines.length === 0 ? [] : [heading]; }
      case 'paragraph': return paragraph(node.children, more);
      case 'blockquote': return blocks(node.children, { ...more, role: 'quote' });
      case 'list': return [{
        kind: 'list', ordered: node.ordered === true, ...(node.start === null || node.start === undefined || node.start === 1 ? {} : { start: node.start }),
        items: node.children.map((item): ListItem => ({ blocks: blocks(item.children), ...(typeof item.checked === 'boolean' ? { checked: item.checked } : {}) })),
      }];
      case 'table': {
        const columns = Math.max(1, ...node.children.map((row) => row.children.length));
        const rows = node.children.map((row) => Array.from({ length: columns }, (_unused, at): TableCell => {
          const align = node.align?.[at];
          return { blocks: paragraph(row.children[at]?.children ?? []), ...(align === null || align === undefined ? {} : { align }) };
        }));
        return [{ kind: 'table', header: 1, columns, rows }];
      }
      case 'code': return [{ kind: 'code', text: node.value, ...(node.lang === null || node.lang === undefined ? {} : { language: node.lang }) }];
      case 'math': return [{ kind: 'math', tex: node.value }];
      case 'thematicBreak': return [{ kind: 'rule' }];
      case 'html': { const words = node.value.replace(/<!--[\s\S]*?(?:-->|$)|<[^>]*>?/g, ' ').replace(/\s+/g, ' ').trim(); return words === '' ? [] : [{ kind: 'paragraph', inlines: [{ kind: 'text', text: words }], ...more }]; }
      case 'footnoteDefinition': notes.push({ id: name(node.identifier), kind: 'footnote', blocks: blocks(node.children) }); return [];
      case 'containerDirective': {
        const tone = TONES.find((one) => one === node.name);
        if (tone !== undefined) { return [{ kind: 'callout', tone, blocks: blocks(node.children) }]; }
        const caption = node.name === 'table' ? attribute(node, 'caption') : undefined;
        const align = node.name === 'center' || node.name === 'right' ? { ...more, align: node.name } as const : more;
        return [...(caption === undefined ? [] : [{ kind: 'paragraph' as const, role: 'caption' as const, inlines: [{ kind: 'text' as const, text: caption }] }]), ...blocks(node.children, align)];
      }
      case 'root': case 'listItem': case 'tableRow': case 'tableCell': case 'definition': case 'yaml': case 'leafDirective': case 'textDirective':
      case 'text': case 'strong': case 'emphasis': case 'delete': case 'inlineCode': case 'inlineMath': case 'break': case 'link': case 'linkReference':
      case 'image': case 'imageReference': case 'footnoteReference': return [];
    }
  });
  const made = blocks(tree.children satisfies RootContent[]);
  return { blocks: made, notes };
}

/** An answer without the fence some models put a whole answer in. */
export function unfenced(text: string): string {
  const inside = /^\s*(`{3,}|~{3,})(?:markdown|md)?[ \t]*\n([\s\S]*?)\n\1\s*$/i.exec(text);
  return inside?.[2] ?? text;
}
