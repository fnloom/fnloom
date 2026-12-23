/**
 * Drawing Mermaid without a browser, and reading a diagram's parts. beautiful-mermaid (pure TypeScript, ELK layout)
 * draws flowchart, state, sequence, class, ER and xychart diagrams; its SVG leans on CSS variables, `color-mix()` and a
 * web-font `@import`, none of which resvg or Typst read, so `flattenSvg` turns them into plain colours, drops the
 * import and sets Inter. Other types need the web system's browser (`web/render`).
 */
import { parseMermaid, renderMermaidSVG } from 'beautiful-mermaid';
import { SANS } from '../render/fonts.ts';

/** The colours diagrams are drawn in (a light page). */
export const DIAGRAM_COLORS = { bg: '#ffffff', fg: '#27272a', accent: '#2563eb' } as const;

/** The diagram types beautiful-mermaid draws, by the first word of the diagram. */
const PURE_TYPES: ReadonlyMap<string, string> = new Map([
  ['graph', 'flowchart'], ['flowchart', 'flowchart'], ['statediagram', 'state'], ['statediagram-v2', 'state'],
  ['sequencediagram', 'sequence'], ['classdiagram', 'class'], ['erdiagram', 'ER'], ['xychart-beta', 'xychart'], ['xychart', 'xychart'],
]);

/** The diagram's first word (its type), after front matter, directives and comments. */
export function diagramKeyword(source: string): string {
  let inFront = false;
  const lines = source.split('\n');
  for (const [index, raw] of lines.entries()) {
    const line = raw.trim();
    if (index === 0 && line === '---') { inFront = true; continue; }
    if (inFront) { if (line === '---') { inFront = false; } continue; }
    if (line === '' || line.startsWith('%%')) { continue; }
    return (line.split(/[\s;]/)[0] ?? '').toLowerCase();
  }
  return '';
}

/** Whether the pure renderer draws this diagram. */
export function drawsWithoutBrowser(source: string): boolean {
  return PURE_TYPES.has(diagramKeyword(source));
}

/** The types the pure renderer draws, for messages. */
export const PURE_TYPE_NAMES = 'flowchart, state, sequence, class, ER and xychart';

/** A hex colour as RGB. */
function rgb(hex: string): [number, number, number] {
  const value = hex.replace('#', '');
  const full = value.length === 3 ? value.replace(/./g, (char) => char + char) : value;
  const part = (at: number) => Number.parseInt(full.slice(at, at + 2), 16);
  return [part(0), part(2), part(4)];
}

/** RGB as a hex colour. */
function hex(parts: readonly number[]): string {
  return `#${parts.map((part) => Math.max(0, Math.min(255, Math.round(part))).toString(16).padStart(2, '0')).join('')}`;
}

/** `color-mix(in srgb, a p%, b)`. */
function mix(a: string, percent: number, b: string): string {
  const [x, y] = [rgb(a), rgb(b)];
  return hex(x.map((part, index) => part * (percent / 100) + (y[index] ?? 0) * (1 - percent / 100)));
}

/** Split a CSS function's arguments at top-level commas. */
function splitArgs(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === '(') { depth += 1; } else if (char === ')') { depth -= 1; } else if (char === ',' && depth === 0) {
      parts.push(text.slice(start, index).trim());
      start = index + 1;
    }
  }
  parts.push(text.slice(start).trim());
  return parts;
}

/** The text inside the parentheses that open at `open`, and where they close. */
function inside(text: string, open: number): { body: string; end: number } {
  let depth = 0;
  for (let index = open; index < text.length; index += 1) {
    if (text[index] === '(') { depth += 1; } else if (text[index] === ')') {
      depth -= 1;
      if (depth === 0) { return { body: text.slice(open + 1, index), end: index + 1 }; }
    }
  }
  return { body: text.slice(open + 1), end: text.length };
}

/** A CSS value with its `var()` and `color-mix()` worked out, given the variables. */
export function resolveValue(value: string, vars: ReadonlyMap<string, string>, depth = 0): string {
  if (depth > 12) { return value; }
  let out = '';
  let index = 0;
  while (index < value.length) {
    const rest = value.slice(index);
    if (rest.startsWith('var(')) {
      const { body, end } = inside(value, index + 3);
      const [name = '', fallback] = splitArgs(body);
      const known = vars.get(name.trim());
      out += resolveValue(known ?? fallback ?? '', vars, depth + 1);
      index += end - index;
      continue;
    }
    if (rest.startsWith('color-mix(')) {
      const { body, end } = inside(value, index + 9);
      const [, first = '', second = ''] = splitArgs(body);
      const [colour = '', percentText = '100%'] = resolveValue(first, vars, depth + 1).split(/\s+/);
      const other = resolveValue(second, vars, depth + 1).split(/\s+/)[0] ?? '#ffffff';
      out += /^#[0-9a-f]{3,6}$/i.test(colour) && /^#[0-9a-f]{3,6}$/i.test(other) ? mix(colour, Number.parseFloat(percentText), other) : colour;
      index += end - index;
      continue;
    }
    out += value.charAt(index);
    index += 1;
  }
  return out.trim();
}

/** Every `--name: value` declaration in some CSS. */
function declarations(css: string): Array<[string, string]> {
  const found: Array<[string, string]> = [];
  const declaration = /(--[\w-]+)\s*:\s*([^;]+);?/g;
  for (let match = declaration.exec(css); match !== null; match = declaration.exec(css)) {
    found.push([match[1] ?? '', (match[2] ?? '').trim()]);
  }
  return found;
}

/**
 * An SVG whose colours are CSS variables and `color-mix()` made plain: each `var(…)` in attributes and styles replaced
 * by its colour, the web-font import dropped, and every text set in Inter.
 */
export function flattenSvg(svg: string): string {
  const vars = new Map<string, string>();
  const rootStyle = /<svg[^>]*\sstyle="([^"]*)"/.exec(svg)?.[1] ?? '';
  const styleBlock = /<style>([\s\S]*?)<\/style>/.exec(svg)?.[1] ?? '';
  for (const [name, value] of [...declarations(rootStyle), ...declarations(styleBlock)]) { vars.set(name, value); }
  // resolve the variables against each other first, so later lookups are plain colours
  for (const [name, value] of vars) { vars.set(name, resolveValue(value, vars)); }
  const replaceVars = (text: string) => text.replace(/(?:var|color-mix)\((?:[^()]|\([^()]*(?:\([^()]*\))*[^()]*\))*\)/g, (found) => resolveValue(found, vars));
  let out = svg.replace(/@import\s+(?:url\([^)]*\)|'[^']*'|"[^"]*")[^;\n]*;?/g, '');
  out = out.replace(/<style>([\s\S]*?)<\/style>/, (_whole, css: string) => {
    const kept = css.replace(/--[\w-]+\s*:[^;]+;/g, '').replace(/font-family:[^;]+;/g, `font-family: '${SANS}', sans-serif;`);
    return `<style>${replaceVars(kept)}</style>`;
  });
  out = out.replace(/(\s(?:fill|stroke|stop-color|color)=")([^"]*var\([^"]*)"/g, (_whole, head: string, value: string) => `${head}${resolveValue(value, vars)}"`);
  out = out.replace(/(\sstyle=")([^"]*)"/g, (_whole, head: string, value: string) => `${head}${replaceVars(value.replace(/--[\w-]+\s*:[^;]+;?/g, ''))}"`);
  out = out.replace(/<svg /, `<svg font-family="${SANS}" `);
  out = out.replace(/<text /g, `<text font-family="${SANS}" `);
  return out;
}

/** Mermaid's codes for characters (`#34;`, `#quot;`), which the pure renderer writes as they are, as `write` gives each. */
function codes(text: string, write: (code: string) => string): string {
  return text.replace(/#(\d{1,6}|quot|amp|lt|gt|nbsp);/g, (_whole, code: string) => write(code));
}

/** A label with Mermaid's codes as the characters they stand for. */
function decoded(label: string): string {
  const named: Readonly<Record<string, string>> = { quot: '"', amp: '&', lt: '<', gt: '>', nbsp: ' ' };
  return codes(label, (code) => named[code] ?? (Number(code) <= 0x10FFFF ? String.fromCodePoint(Number(code)) : ''));
}

/** A diagram drawn by the pure renderer as plain SVG. */
export function drawPure(source: string): string {
  const svg = flattenSvg(renderMermaidSVG(source, { bg: DIAGRAM_COLORS.bg, fg: DIAGRAM_COLORS.fg, accent: DIAGRAM_COLORS.accent, font: SANS }));
  // only in text: a colour in a style (#112233;) is not a code
  return svg.replace(/(<(?:text|tspan)\b[^>]*>)([^<]+)/g, (_whole, tag: string, text: string) => `${tag}${codes(text, (code) => (code === 'nbsp' ? '&#160;' : /^\d/.test(code) ? `&#${code};` : `&${code};`))}`);
}

/** A diagram's parts, for `diagram_outline`. */
export interface DiagramOutline {
  readonly type: string;
  readonly lines: number;
  readonly nodes: Array<{ id: string; label: string; shape: string }>;
  readonly edges: Array<{ from: string; to: string; label?: string }>;
  readonly groups: Array<{ id: string; label: string; nodes: string[] }>;
  /** Why only the type and size are given. */
  readonly note?: string;
}

/** The diagram's nodes, edges and groups where the pure parser reads them (flowchart and state), else its type and size. */
export function diagramOutline(source: string): DiagramOutline {
  const keyword = diagramKeyword(source);
  const type = PURE_TYPES.get(keyword) ?? keyword;
  const lines = source.split('\n').filter((line) => line.trim() !== '').length;
  if (type !== 'flowchart' && type !== 'state') {
    return { type, lines, nodes: [], edges: [], groups: [], note: 'Nodes and edges are listed for flowchart and state diagrams; read the source for the rest.' };
  }
  try {
    const graph = parseMermaid(source);
    const groups: DiagramOutline['groups'] = [];
    const walk = (subgraphs: typeof graph.subgraphs) => {
      for (const sub of subgraphs) { groups.push({ id: sub.id, label: sub.label, nodes: [...sub.nodeIds] }); walk(sub.children); }
    };
    walk(graph.subgraphs);
    return {
      type, lines,
      nodes: [...graph.nodes.values()].map((node) => ({ id: node.id, label: decoded(node.label), shape: node.shape })),
      edges: graph.edges.map((edge) => ({ from: edge.source, to: edge.target, ...(edge.label === undefined || edge.label === '' ? {} : { label: decoded(edge.label) }) })),
      groups,
    };
  } catch (error) {
    return { type, lines, nodes: [], edges: [], groups: [], note: `Its parts could not be read: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/** A diagram's words for search: its type, node labels and edge labels (or the source's text for other types). */
export function diagramText(source: string): string {
  const outline = diagramOutline(source);
  if (outline.nodes.length > 0) {
    return [outline.type, ...outline.groups.map((group) => group.label), ...outline.nodes.map((node) => node.label), ...outline.edges.map((edge) => edge.label ?? '')].filter((text) => text !== '').join('\n');
  }
  return source.replace(/[-=>|[\](){}:;%]+/g, ' ').replace(/[ \t]+/g, ' ').trim();
}
