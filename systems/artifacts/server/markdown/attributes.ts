/**
 * Attribute braces as Pandoc writes them: `{#id .class key=value key="two words"}` at the end of a heading, right
 * after a picture, after a diagram's or widget's fence name, or after the `$$` that opens an equation. Strict: braces that hold anything else are text.
 */
import type { Code, Heading, Paragraph, PhrasingContent } from 'mdast';
import type { Math as MathBlock } from 'mdast-util-math';

/** What a pair of braces says. */
export interface Attributes {
  readonly id?: string;
  readonly classes: readonly string[];
  readonly values: Readonly<Record<string, string>>;
}

declare module 'mdast' {
  interface HeadingData { attributes?: Attributes }
  interface ImageData { attributes?: Attributes }
  interface CodeData { attributes?: Attributes }
}

declare module 'mdast-util-math' {
  interface MathData { attributes?: Attributes }
}

const ONE = /\s*(?:#([A-Za-z][\w:.-]*)|\.([A-Za-z][\w-]*)|([A-Za-z][\w-]*)=(?:"([^"]*)"|'([^']*)'|([^\s"'{}=]+)))(?=\s|$)/y;

/** Read what is between braces, or undefined when it isn't attributes. */
export function readAttributes(inside: string): Attributes | undefined {
  const text = inside.trim();
  if (text === '') { return undefined; }
  let id: string | undefined;
  const classes: string[] = [];
  const values: Record<string, string> = {};
  ONE.lastIndex = 0;
  while (ONE.lastIndex < text.length) {
    const match = ONE.exec(text);
    if (match === null) { return undefined; }
    if (match[1] !== undefined) { id = match[1]; } else if (match[2] !== undefined) { classes.push(match[2]); } else if (match[3] !== undefined) { values[match[3]] = match[4] ?? match[5] ?? match[6] ?? ''; }
  }
  return { ...(id === undefined ? {} : { id }), classes, values };
}

/** Attributes at the end of a heading's text (`## Results {#results}`), taken out of it. */
export function liftHeading(node: Heading, source: string): void {
  const last = node.children.at(-1);
  if (last?.type !== 'text') { return; }
  const match = /(?:^|\s)\{([^{}\n]*)\}\s*$/.exec(last.value);
  const attributes = match === null ? undefined : readAttributes(match[1] ?? '');
  if (match === null || attributes === undefined) { return; }
  // the braces must stand in the source as they read: \{#x\} is text
  const written = source.slice(node.position?.start.offset ?? 0, node.position?.end.offset ?? 0).replace(/\s+#+\s*$/, '').trimEnd();
  if (!written.endsWith(`{${match[1] ?? ''}}`) || written.endsWith(`\\{${match[1] ?? ''}}`)) { return; }
  const rest = last.value.slice(0, match.index).trimEnd();
  if (rest === '') { node.children.pop(); } else { last.value = rest; }
  node.data = { ...node.data, attributes };
}

/** Attributes right after pictures (`![a](u){width=60%}`), taken out of the text after them. */
export function liftImages(children: PhrasingContent[], source: string): void {
  for (let index = 0; index < children.length; index += 1) {
    const image = children[index];
    const next = children[index + 1];
    if (image?.type !== 'image' || next?.type !== 'text' || source[image.position?.end.offset ?? -1] !== '{') { continue; }
    const match = /^\{([^{}\n]*)\}/.exec(next.value);
    const attributes = match === null ? undefined : readAttributes(match[1] ?? '');
    if (match === null || attributes === undefined) { continue; }
    next.value = next.value.slice(match[0].length);
    if (next.value === '') { children.splice(index + 1, 1); }
    image.data = { ...image.data, attributes };
  }
}

/** Attributes on a diagram's or widget's fence (```` ```mermaid {width=60%} ````). */
export function liftFence(node: Code): void {
  const match = /^(mermaid|widget)\s*(?:\{([^{}]*)\})?$/.exec(`${node.lang ?? ''} ${node.meta ?? ''}`.trim());
  const attributes = match === null ? undefined : readAttributes(match[2] ?? '');
  if (attributes === undefined) { return; }
  // the braces may stand right after the name, which is then only the name
  node.lang = match?.[1] ?? null;
  node.data = { ...node.data, attributes };
}

/** Attributes on an equation's opening line (`$$ {#eq-loss}`). */
export function liftMath(node: MathBlock): void {
  const match = /^\{([^{}]*)\}$/.exec(node.meta?.trim() ?? '');
  const attributes = match === null ? undefined : readAttributes(match[1] ?? '');
  if (attributes === undefined) { return; }
  node.meta = null;
  node.data = { ...node.data, attributes };
}

/** An equation with an id written on one line (`$$E = mc^2$$ {#eq-energy}`), which Markdown reads as a line of text: a block like any other. */
export function mathLineOf(node: Paragraph, source: string): MathBlock | undefined {
  const [math, after, ...more] = node.children;
  if (math?.type !== 'inlineMath' || after?.type !== 'text' || more.length > 0 || !source.startsWith('$$', math.position?.start.offset ?? -1)) { return undefined; }
  const match = /^\s*\{([^{}]*)\}\s*$/.exec(after.value);
  const attributes = match === null ? undefined : readAttributes(match[1] ?? '');
  return attributes?.id === undefined ? undefined : { type: 'math', value: math.value.trim(), data: { attributes }, ...(node.position === undefined ? {} : { position: node.position }) };
}
