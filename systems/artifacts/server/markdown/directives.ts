/**
 * The directives a document reads beside Markdown, on micromark's directive extension: containers (`:::note` … `:::`),
 * leaves on a line (`::pagebreak`) and inline ones (`:mark[text]`). Prose is full of colons, so a leaf or an inline
 * directive is one only by a known name (an inline one also needs its [text]); anything else is parsed as if there
 * were no directives. Callouts written as quotes (`> [!note]`) become the same node as `:::note`.
 */
import type { Blockquote, Paragraph, PhrasingContent, Root, RootContent } from 'mdast';
import type { ContainerDirective, LeafDirective, TextDirective } from 'mdast-util-directive';
import { directive } from 'micromark-extension-directive';
import type { Construct, Extension, State } from 'micromark-util-types';
import { CALLOUTS, CALLOUT_MARK, calloutKind, type CalloutKind } from '../../shared/deck-look.ts';
import { liftFence, liftHeading, liftImages } from './attributes.ts';

/** Inline directives: `:kbd[Ctrl+S]`. */
export const INLINE_NAMES: readonly string[] = ['span', 'ref', 'cite', 'kbd', 'mark'];
/** Leaf directives, on a line of their own: `::pagebreak`. */
export const LEAF_NAMES: readonly string[] = ['pagebreak', 'toc', 'space', 'colbreak', 'bibliography'];
/** Container directives: `:::landscape` … `:::`. */
export const CONTAINER_NAMES: readonly string[] = [...CALLOUTS, 'landscape', 'table', 'center', 'right', 'left', 'justify', 'block', 'columns', 'box'];
/** Names the format has that no exporter draws yet: their content shows plainly, and the check says so. */
export const PLANNED_NAMES: ReadonlySet<string> = new Set(['bibliography', 'ref', 'cite']);

/** A construct that holds only when `allow` accepts it, else is not there at all (its text is parsed as before). */
function only(construct: Construct, name: string, allow: (name: string, seen: ReadonlySet<string>) => boolean): Construct {
  return {
    ...construct,
    tokenize(effects, ok, nok) {
      const done: State = (code) => {
        const seen = new Set<string>();
        for (let index = this.events.length - 1; index >= 0; index -= 1) {
          const token = this.events[index]?.[1];
          if (token === undefined) { break; }
          if (token.type === name) { return allow(this.sliceSerialize(token), seen) ? ok(code) : nok(code); }
          seen.add(token.type);
        }
        return nok(code);
      };
      return construct.tokenize.call(this, effects, done, nok);
    },
  };
}

/** The constructs an extension has for a colon. */
function constructs(part: Extension['text']): Construct[] {
  const found = part?.[58];
  return found === undefined ? [] : Array.isArray(found) ? found : [found];
}

/** The directive syntax, for known leaf and inline names. */
export function knownDirectives(): Extension {
  const all = directive();
  const [container, leaf] = constructs(all.flow);
  const [inline] = constructs(all.text);
  if (container === undefined || leaf === undefined || inline === undefined) { return all; }
  return {
    flow: { 58: [container, only(leaf, 'directiveLeafName', (name) => LEAF_NAMES.includes(name))] },
    text: { 58: only(inline, 'directiveTextName', (name, seen) => INLINE_NAMES.includes(name) && seen.has('directiveTextLabel')) },
  };
}

/** A directive's attribute, trimmed; undefined when it has none or it is empty. */
export function attribute(node: ContainerDirective | LeafDirective | TextDirective, name: string): string | undefined {
  const value = node.attributes?.[name]?.trim();
  return value === undefined || value === '' ? undefined : value;
}

/** A directive's classes. */
export function classesOf(node: ContainerDirective | LeafDirective | TextDirective): string[] {
  return (node.attributes?.['class'] ?? '').split(/\s+/).filter((one) => one !== '');
}

/** A container's label (`:::note[Label]`) and the content without it. */
export function labelled(node: ContainerDirective): { label: PhrasingContent[]; content: RootContent[] } {
  const first = node.children[0];
  return first?.type === 'paragraph' && first.data?.directiveLabel === true ? { label: first.children, content: node.children.slice(1) } : { label: [], content: node.children };
}

/** A container's callout kind, when it is a callout. */
export function calloutName(node: ContainerDirective): CalloutKind | undefined {
  return CALLOUTS.find((kind) => kind === node.name);
}

/** A blockquote read as a callout (`> [!tip] A title`): its kind, title and body with the marker taken out. */
export function calloutOf(node: Blockquote): { callout: CalloutKind; title: string; nodes: Blockquote['children'] } | undefined {
  const first = node.children[0];
  if (first?.type !== 'paragraph') { return undefined; }
  const lead = first.children[0];
  if (lead?.type !== 'text') { return undefined; }
  const mark = CALLOUT_MARK.exec(lead.value);
  if (mark === null) { return undefined; }
  const rest = lead.value.slice(mark[0].length);
  const children: PhrasingContent[] = [...(rest === '' ? [] : [{ ...lead, value: rest }]), ...first.children.slice(1)];
  // a break right after the marker line is the line's end, not content
  while (children[0]?.type === 'break') { children.shift(); }
  const paragraph: Paragraph = { ...first, children };
  return { callout: calloutKind(mark[1]), title: (mark[2] ?? '').trim(), nodes: [...(children.length === 0 ? [] : [paragraph]), ...node.children.slice(1)] };
}

/** A label paragraph of plain text. */
function labelOf(title: string): Paragraph {
  return { type: 'paragraph', data: { directiveLabel: true }, children: [{ type: 'text', value: title }] };
}

/** Whether a node is a parent the walk below goes into. */
type Parented = Root | Extract<RootContent, { children: unknown[] }>;

/** A block's callout form: a quote that starts with a marker as its container, a callout or box with its `title` as its label. */
function asCallout(node: RootContent): ContainerDirective | undefined {
  if (node.type === 'blockquote') {
    const callout = calloutOf(node);
    if (callout === undefined) { return undefined; }
    return { type: 'containerDirective', name: callout.callout, attributes: {}, children: [...(callout.title === '' ? [] : [labelOf(callout.title)]), ...callout.nodes], ...(node.position === undefined ? {} : { position: node.position }) };
  }
  if (node.type === 'containerDirective' && (calloutName(node) !== undefined || node.name === 'box')) {
    const title = attribute(node, 'title');
    if (title !== undefined && labelled(node).label.length === 0) { return { ...node, children: [labelOf(title), ...node.children] }; }
  }
  return undefined;
}

/** Finish a parsed tree in place: attribute braces lifted off headings, pictures and fences, callouts as one kind of node. */
export function finishTree(node: Parented, source: string): void {
  const children: RootContent[] = node.children;
  for (const [index, child] of children.entries()) {
    const callout = asCallout(child);
    if (callout !== undefined) { children[index] = callout; }
    const now = callout ?? child;
    if (now.type === 'heading') { liftHeading(now, source); }
    if (now.type === 'code') { liftFence(now); }
    if (now.type === 'paragraph' || now.type === 'heading') { liftImages(now.children, source); }
    if ('children' in now) { finishTree(now, source); }
  }
}
