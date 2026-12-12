/**
 * Links between things, a row per edge: a force graph and a circle (`graph`), a flow (`sankey`, which needs links
 * without a cycle, left to right or top to bottom), a chord diagram (`chord`), an adjacency matrix (`heatmap`, from by
 * to) and an arc diagram (`graph` with the nodes in a row). Nodes are the distinct from and to values, sized by their
 * links.
 *
 * The graph, circle and arcs also draw what the optional channels say (`nodeLooks`, `edgeLook`): each row's From node
 * takes its words (`name`), a colour by category (`color`, a state: done reads green, blocked red, cancelled grey),
 * a size by a number (`size`, an estimate; by area) and a red ring (`flag`, overdue); each edge is styled by its kind
 * (`kind`: parent, blocks, related, duplicate, or any other), with a key under the chart. A row with no To adds its
 * From node alone.
 */
import type { GraphSeriesOption, SankeySeriesOption } from 'echarts/charts';
import { z } from 'zod';
import type { VisualPalette } from '@fnloom/sdk';
import { bound, chartValue, labelOf, needed, numberOf, tooltip, type ChartBuilder, type ChartInput, type ChartKeyItem } from '../chart-data.ts';
import { flagOf } from './gantt.ts';

/** What the arc diagram's tooltip reads of a hovered node or link. */
const Hovered = z.object({ name: z.string().optional(), dataType: z.string().optional(), data: z.object({ source: z.string(), target: z.string(), value: z.unknown() }).partial().optional() });

/** Text for a tooltip, with HTML's special characters escaped. */
function esc(text: string): string {
  return text.replace(/[&<>"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char] ?? char);
}

/** A node's name, or a link's ends and weight (a node's value is its place on the hidden grid, never shown). */
function arcTip(params: unknown): string {
  const hovered = Hovered.safeParse(params);
  if (!hovered.success) { return ''; }
  const { name, dataType, data } = hovered.data;
  return dataType === 'edge' ? `${data?.source ?? ''} → ${data?.target ?? ''}${typeof data?.value === 'number' ? `: ${String(data.value)}` : ''}` : name ?? '';
}

/** One edge per row (rows without both ends are left out), with the row it came from. */
interface Edge {
  readonly source: string;
  readonly target: string;
  readonly value: number;
  readonly row: number;
}

/** Whether edges go round in a loop (a flow chart can't lay one out). */
export function hasCycle(edges: readonly Pick<Edge, 'source' | 'target'>[]): boolean {
  const next = new Map<string, string[]>();
  for (const edge of edges) { next.set(edge.source, [...(next.get(edge.source) ?? []), edge.target]); }
  const state = new Map<string, 'open' | 'done'>();
  const visit = (node: string): boolean => {
    if (state.get(node) === 'open') { return true; }
    if (state.get(node) === 'done') { return false; }
    state.set(node, 'open');
    const found = (next.get(node) ?? []).some(visit);
    state.set(node, 'done');
    return found;
  };
  return [...next.keys()].some(visit);
}

/** What the optional channels say about a node (from the rows it is the From of; the first value given wins). */
export interface NodeLook {
  readonly name: string | null;
  readonly color: string | null;
  readonly size: number | null;
  readonly flag: boolean;
}

/** Each From node's look, read from the rows through the `name`, `color`, `size` and `flag` channels. */
export function nodeLooks(input: Pick<ChartInput, 'table' | 'facts' | 'bind'>): Map<string, NodeLook> {
  const from = needed(input, 'source');
  const name = bound(input, 'name'); const color = bound(input, 'color'); const size = bound(input, 'size'); const flag = bound(input, 'flag');
  const looks = new Map<string, NodeLook>();
  for (const row of input.table.rows) {
    const source = chartValue(row[from.index]);
    if (source === null) { continue; }
    const key = labelOf(source); const had = looks.get(key);
    const text = (index: number | undefined): string | null => { if (index === undefined) { return null; } const value = chartValue(row[index]); return value === null ? null : String(value); };
    looks.set(key, {
      name: had?.name ?? text(name?.index), color: had?.color ?? text(color?.index),
      size: had?.size ?? (size === undefined ? null : numberOf(row[size.index])), flag: (had?.flag ?? false) || (flag !== undefined && flagOf(row[flag.index])),
    });
  }
  return looks;
}

/** The series colours a category that says nothing about itself takes in turn: all but the green and the red (`up`, `down`). */
const FREE_SERIES = [0, 1, 3, 4, 5, 6] as const;

/** Which of the reserved colours a category (a state) reads as, by what it says: `up` done, `down` blocked or late, `muted` cancelled. */
export function categoryTone(value: string): 'up' | 'down' | 'muted' | undefined {
  const word = value.toLowerCase().replace(/[\s_-]/g, '');
  if (/^(done|complete|completed|closed|finished|resolved|ok)$/.test(word)) { return 'up'; }
  if (/^(blocked|failed|failing|error|late|overdue)$/.test(word)) { return 'down'; }
  if (/^(cancelled|canceled|skipped|duplicate|wontdo|archived)$/.test(word)) { return 'muted'; }
  return undefined;
}

/**
 * Each category's colour (categories in order): done, complete or closed `up`; blocked, failed or late `down`;
 * cancelled, skipped or duplicate `muted`; any other the next series colour that is neither green nor red, so a
 * state that says nothing never looks done or blocked.
 */
export function categoryColours(values: readonly string[], palette: VisualPalette): string[] {
  let next = 0;
  return values.map((value) => {
    const tone = categoryTone(value);
    if (tone !== undefined) { return palette[tone]; }
    const at = FREE_SERIES[next % FREE_SERIES.length] ?? 0;
    next += 1;
    return palette.series[at % Math.max(1, palette.series.length)] ?? palette.text;
  });
}

/** A node's size from a number, by area (twice the number, about 1.4 times as wide), between `least` and `most`. */
export function sizeOf(value: number | null, largest: number, least = 10, most = 42): number {
  if (value === null || value <= 0 || largest <= 0) { return least; }
  return least + Math.sqrt(value / largest) * (most - least);
}

/** How an edge of a kind is drawn: its line, colour, whether it points, and how heavy. */
export interface EdgeLook {
  readonly line: 'solid' | 'dashed' | 'dotted';
  readonly colour: string;
  readonly arrow: boolean;
  readonly width: number;
}

/** An edge kind's look: parent a plain line, blocks (and depends) a strong arrow, related dashed, duplicate dotted, others in turn. */
export function edgeLook(kind: string | null, index: number, palette: VisualPalette): EdgeLook {
  const word = (kind ?? '').toLowerCase().replace(/[\s_-]/g, '');
  if (kind === null || word === '') { return { line: 'solid', colour: palette.muted, arrow: true, width: 1.2 }; }
  if (/^(parent|child|children|contains|partof)$/.test(word)) { return { line: 'solid', colour: palette.muted, arrow: false, width: 2 }; }
  if (/^(blocks|blockedby|dependson|depends|dependency|before|after|next)$/.test(word)) { return { line: 'solid', colour: palette.text, arrow: true, width: 1.6 }; }
  if (/^(related|relates|relatesto|seealso|about)$/.test(word)) { return { line: 'dashed', colour: palette.muted, arrow: false, width: 1.2 }; }
  if (/^(duplicate|duplicates|duplicateof|same)$/.test(word)) { return { line: 'dotted', colour: palette.muted, arrow: false, width: 1.5 }; }
  const lines = ['solid', 'dashed', 'dotted'] as const;
  return { line: lines[index % lines.length] ?? 'solid', colour: palette.series[(index + 2) % Math.max(1, palette.series.length)] ?? palette.muted, arrow: true, width: 1.4 };
}

export const network: ChartBuilder = (input) => {
  const from = needed(input, 'source'); const to = needed(input, 'target'); const weight = bound(input, 'value'); const kindOf = bound(input, 'kind');
  const kinds: string[] = [];
  const edges = input.table.rows.flatMap((row, at): (Edge & { readonly kind: string | null })[] => {
    const source = chartValue(row[from.index]); const target = chartValue(row[to.index]);
    if (source === null || target === null) { return []; }
    const kind = kindOf === undefined ? null : chartValue(row[kindOf.index]);
    if (kind !== null && !kinds.includes(String(kind))) { kinds.push(String(kind)); }
    return [{ source: labelOf(source), target: labelOf(target), value: weight === undefined ? 1 : numberOf(row[weight.index]) ?? 0, row: at, kind: kind === null ? null : String(kind) }];
  });
  const looks = nodeLooks(input);
  const degree = new Map<string, number>();
  for (const edge of edges) { for (const end of [edge.source, edge.target]) { degree.set(end, (degree.get(end) ?? 0) + 1); } }
  // a From with no To (a row of its own) is a node without links
  for (const name of looks.keys()) { if (!degree.has(name)) { degree.set(name, 0); } }
  const most = Math.max(1, ...degree.values());
  const sized = bound(input, 'size') !== undefined;
  const largest = Math.max(0, ...[...looks.values()].map((look) => look.size ?? 0));
  const coloured = bound(input, 'color') !== undefined;
  const categories = coloured ? [...new Set([...looks.values()].flatMap((look) => (look.color === null ? [] : [look.color])))] : [];
  const nodes = [...degree.entries()].map(([name, links]) => {
    const look = looks.get(name);
    const category = look?.color === null || look?.color === undefined ? -1 : categories.indexOf(look.color);
    return {
      name, value: links, symbolSize: sized ? sizeOf(look?.size ?? null, largest) : 8 + (links / most) * 24,
      ...(category >= 0 ? { category } : {}),
      // a flagged node (overdue) wears a red ring; the rest a thin one in the ground's colour, so close nodes stay apart
      itemStyle: { ...(coloured && category < 0 ? { color: input.palette.muted } : {}), ...(look?.flag === true ? { borderColor: input.palette.down, borderWidth: 3 } : { borderColor: input.palette.surface, borderWidth: 1 }) },
    };
  });
  const names = new Map([...looks.entries()].flatMap(([key, look]) => (look.name === null ? [] : [[key, look.name] as const])));
  const shown = (name: string): string => names.get(name) ?? name;
  const looksOf = kinds.map((kind, i) => edgeLook(kind, i, input.palette));
  const lookOfEdge = (kind: string | null): EdgeLook => (kind === null ? edgeLook(null, 0, input.palette) : looksOf[kinds.indexOf(kind)] ?? edgeLook(kind, 0, input.palette));
  const links = edges.map((edge) => {
    if (kindOf === undefined) { return { source: edge.source, target: edge.target, value: edge.value }; }
    const look = lookOfEdge(edge.kind);
    return { source: edge.source, target: edge.target, value: edge.value, symbol: ['none', look.arrow ? 'arrow' : 'none'], lineStyle: { type: look.line, color: look.colour, width: look.width, opacity: 0.85 } };
  });
  const plain = edges.map((edge) => ({ source: edge.source, target: edge.target, value: edge.value }));
  const key: ChartKeyItem[] = kinds.map((kind, i) => { const look = looksOf[i] ?? edgeLook(kind, i, input.palette); return { label: kind, line: look.line, colour: look.colour, arrow: look.arrow }; });
  const colours = categoryColours(categories, input.palette);
  const categoryList = categories.map((name, i) => ({ name, itemStyle: { color: colours[i] ?? input.palette.text } }));
  const nodeTip = (params: unknown): string => {
    const hovered = Hovered.safeParse(params);
    if (!hovered.success) { return ''; }
    const { name, dataType, data } = hovered.data;
    if (dataType === 'edge') {
      const edge = edges.find((one) => one.source === data?.source && one.target === data.target);
      return `${esc(shown(data?.source ?? ''))} → ${esc(shown(data?.target ?? ''))}${edge?.kind === null || edge?.kind === undefined ? '' : ` (${esc(edge.kind)})`}`;
    }
    const look = name === undefined ? undefined : looks.get(name);
    const lines = [`<b>${esc(shown(name ?? ''))}</b>`];
    if (look?.color !== null && look?.color !== undefined) { lines.push(esc(look.color)); }
    if (look?.size !== null && look?.size !== undefined) { lines.push(`${bound(input, 'size')?.label ?? 'Size'}: ${String(look.size)}`); }
    if (look?.flag === true) { lines.push(`<span style="color:${input.palette.down}">${esc(bound(input, 'flag')?.label ?? 'Flagged')}</span>`); }
    return lines.join('<br/>');
  };
  const looked = bound(input, 'name') !== undefined || coloured || sized || bound(input, 'flag') !== undefined || kindOf !== undefined;
  const extras = {
    ...(categoryList.length > 0 ? { categories: categoryList } : {}),
    ...(looked ? { tooltip: { formatter: nodeTip } } : {}),
  };
  const nodeLabel = (params: { readonly name?: string }): string => shown(params.name ?? '');
  // an edge opens its row; a node with a look of its own opens the first row it is the From of
  const firstRow = new Map<string, number>();
  input.table.rows.forEach((row, at) => { const source = chartValue(row[from.index]); if (source !== null && !firstRow.has(labelOf(source))) { firstRow.set(labelOf(source), at); } });
  const rowOf = (click: { readonly dataType?: string | undefined; readonly dataIndex?: number | undefined; readonly name?: string | undefined }): number | undefined => {
    if (click.dataType === 'edge') { return click.dataIndex === undefined ? undefined : edges[click.dataIndex]?.row; }
    return click.dataType === 'node' && looked && click.name !== undefined ? firstRow.get(click.name) : undefined;
  };
  const points = nodes.length + links.length;

  if (input.style === 'sankey' || input.style === 'vertical') {
    if (hasCycle(edges)) { return { problem: 'These links go round in a loop, so they can’t be drawn as a flow. Try Graph or Chord.' }; }
    const vertical = input.style === 'vertical';
    const flow: SankeySeriesOption = {
      type: 'sankey', data: nodes.map(({ name }) => ({ name })), links: plain, emphasis: { focus: 'adjacency' }, lineStyle: { color: 'gradient', opacity: 0.35 },
      label: { color: input.palette.text, ...(vertical ? { position: 'top' as const } : {}) },
      ...(vertical ? { orient: 'vertical' as const, left: 16, right: 16, top: 24, bottom: 24 } : { left: 8, right: input.phone ? 48 : 96, top: 8, bottom: 8 }),
    };
    return {
      option: { tooltip: tooltip('item'), series: [flow] },
      rowOf, points,
    };
  }
  if (input.style === 'chord') {
    return {
      // every node named on its arc (smaller on a phone) and coloured from the palette; links take their source's colour
      option: {
        tooltip: tooltip('item'),
        series: [{
          type: 'chord', data: nodes.map(({ name }, i) => ({ name, itemStyle: { color: input.palette.series[i % input.palette.series.length] ?? input.palette.text } })), links: plain,
          radius: input.phone ? ['52%', '58%'] : ['62%', '68%'], center: ['50%', '50%'],
          label: { show: nodes.length <= 40, position: 'outside', color: input.palette.text, fontSize: input.phone ? 10 : 12 }, lineStyle: { color: 'source', opacity: 0.4 },
        }],
      },
      rowOf, points,
    };
  }
  if (input.style === 'adjacency') {
    // a cell per from and to pair, shaded by the link's weight
    const froms = [...new Set(edges.map((edge) => edge.source))]; const tos = [...new Set(edges.map((edge) => edge.target))];
    const weights = edges.map((edge) => edge.value);
    return {
      option: {
        tooltip: tooltip('item'),
        visualMap: { type: 'continuous', min: Math.min(0, ...weights), max: Math.max(1, ...weights), calculable: false, orient: 'horizontal', left: 'center', bottom: 0, itemHeight: input.phone ? 120 : 180, itemWidth: 10, inRange: { color: [input.palette.grid, input.palette.series[0] ?? input.palette.text] } },
        grid: { left: 8, right: 8, top: 16, bottom: 48, outerBoundsMode: 'same', outerBoundsContain: 'axisLabel' },
        xAxis: { type: 'category', data: tos, name: to.label, nameLocation: 'middle', nameGap: 24, axisLabel: { hideOverlap: true, rotate: tos.length > 6 ? 30 : 0 } },
        yAxis: { type: 'category', data: froms, name: from.label, axisLabel: { hideOverlap: true } },
        series: [{ type: 'heatmap', data: edges.map((edge) => [edge.target, edge.source, edge.value]), itemStyle: { borderColor: input.palette.surface, borderWidth: 1 }, label: { show: !input.phone && edges.length <= 80, color: input.palette.text } }],
      },
      rowOf: (click) => (click.dataIndex === undefined ? undefined : edges[click.dataIndex]?.row),
      points: edges.length,
    };
  }
  if (input.style === 'arc') {
    // the nodes in a row along the bottom, each link an arc over them (wider for a heavier link)
    const most = Math.max(1, ...links.map((link) => link.value));
    // on a hidden grid (a row of nodes has no height of its own to scale into), the line along its bottom
    const busiest = Math.max(1, ...nodes.map((n) => n.value));
    const at = new Map(nodes.map((node, i) => [node.name, i]));
    const placed = nodes.map((node, i) => ({ ...node, value: [i, 0], symbolSize: sized ? node.symbolSize / 2.5 + 4 : 6 + (node.value / busiest) * 10 }));
    const arc: GraphSeriesOption = {
      type: 'graph', layout: 'none', coordinateSystem: 'cartesian2d', data: placed, links: links.map((link) => ({ ...link, lineStyle: { ...('lineStyle' in link ? link.lineStyle : {}), width: 1 + (link.value / most) * 4, curveness: (at.get(link.source) ?? 0) < (at.get(link.target) ?? 0) ? 0.5 : -0.5 } })),
      edgeSymbol: ['none', 'arrow'], edgeSymbolSize: 6,
      label: { show: nodes.length <= 40, position: 'bottom', rotate: nodes.length > 8 ? 45 : 0, color: input.palette.text, fontSize: input.phone ? 10 : 12, formatter: names.size > 0 ? nodeLabel : '{b}' },
      lineStyle: { color: 'source', opacity: 0.5 }, emphasis: { focus: 'adjacency' }, ...(categoryList.length > 0 ? { categories: categoryList } : {}),
    };
    return {
      option: {
        tooltip: { ...tooltip('item'), formatter: looked ? nodeTip : arcTip },
        grid: { left: 24, right: 24, top: 16, bottom: input.phone ? 56 : 64 },
        xAxis: { type: 'value', min: -0.5, max: Math.max(0, nodes.length - 1) + 0.5, show: false }, yAxis: { type: 'value', min: 0, max: 1, show: false },
        series: [arc],
      },
      rowOf, points, ...(key.length > 0 ? { key } : {}),
    };
  }
  const circular = input.style === 'circular';
  const graph: GraphSeriesOption = {
    type: 'graph', layout: circular ? 'circular' : 'force', roam: true, data: nodes, links, edgeSymbol: ['none', 'arrow'], edgeSymbolSize: 6,
    ...(circular ? { circular: { rotateLabel: true } } : { force: { repulsion: sized ? 220 : 120, edgeLength: sized ? [60, 150] : [40, 120], gravity: 0.1 } }),
    label: { show: nodes.length <= 40, position: 'right', color: input.palette.text, ...(names.size > 0 ? { formatter: nodeLabel } : {}) },
    lineStyle: { color: input.palette.muted, opacity: 0.5, curveness: circular ? 0.2 : 0 },
    emphasis: { focus: 'adjacency' }, ...extras, ...(looked ? { labelLayout: { hideOverlap: true } } : {}),
  };
  return {
    option: { tooltip: tooltip('item'), ...(categoryList.length > 0 ? { legend: { show: true, type: 'scroll' as const, bottom: 0, left: 'center', icon: 'circle', itemWidth: 10, itemHeight: 10, data: categories } } : {}), series: [graph] },
    rowOf, points, ...(key.length > 0 ? { key } : {}),
  };
};
