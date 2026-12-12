/**
 * Things from a start to an end, each a bar across its range (`custom` series): a gantt chart, a timeline (items
 * packed into as few lanes as fit without overlapping, each bar labelled inside), and durations (`bar`: each row as
 * long as it lasts, longest first). The time axis zooms on a wide screen; a zoom sets the widget's from/to args.
 *
 * The gantt draws a project plan from its optional channels (layout maths in `gantt.ts`): dependency arrows from a
 * bar's end to its dependent's start (`id`, `dependsOn`), the critical path in a strong colour (`critical`), how far
 * each bar is done (`progress`), due markers, red when late (`due`), rows under their group's heading (`group`),
 * milestones (a row that starts and ends together) as diamonds, and a today line. Its row labels are a column the
 * page draws beside it (`side`), so on a phone the chart scrolls sideways under a label column that stays put.
 */
import type { CustomSeriesRenderItem, CustomSeriesRenderItemReturn } from 'echarts';
import type { Json } from '@fnloom/core';
import { bound, chartValue, labelOf, needed, numberOf, plotGrid, tooltip, zoom, type BoundColumn, type ChartBuilder, type ChartInput, type ChartSideRow, type ChartValue } from '../chart-data.ts';
import type { ChartOption } from '../echarts-setup.ts';
import { arrowHead, arrowPath, flagOf, fractions, ganttArrows, ganttLanes, groupSpan, idsOf, isLate, isMilestone, type GanttItem, type GanttLane, type Point } from './gantt.ts';
import { timeAxis, timeExtent, utcDay } from './time.ts';

/** How long a span is, in the unit that reads best for the longest one: days, hours or minutes. */
export function durationUnit(longest: number): { readonly label: string; readonly ms: number } {
  if (longest >= 2 * 86_400_000) { return { label: 'days', ms: 86_400_000 }; }
  if (longest >= 2 * 3_600_000) { return { label: 'hours', ms: 3_600_000 }; }
  return { label: 'minutes', ms: 60_000 };
}

/** A value as milliseconds, or `null` when it is not a time. */
function msOf(value: ChartValue): number | null {
  const ms = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : Number.NaN;
  return Number.isNaN(ms) ? null : ms;
}

/** A cell of a time column as milliseconds (a day as its UTC midnight), or `null`. */
function timeAt(value: Json | undefined, day: boolean): number | null {
  return msOf(utcDay(chartValue(value), day));
}

/**
 * The lane each item takes when packed: in start order, an item goes in the first lane whose last item has ended by
 * its start, else a new lane. Items without both times take lane 0. Returns one lane per item, in the items' order.
 */
export function packLanes(items: readonly { readonly start: number | null; readonly end: number | null }[]): number[] {
  const lanes = items.map(() => 0);
  const ends: number[] = [];
  const order = items.map((_, i) => i).sort((a, b) => (items[a]?.start ?? 0) - (items[b]?.start ?? 0));
  for (const at of order) {
    const from = items[at]?.start ?? null; const to = items[at]?.end ?? null;
    if (from === null || to === null) { continue; }
    const free = ends.findIndex((end) => end <= from);
    const lane = free < 0 ? ends.length : free;
    ends[lane] = Math.max(to, from);
    lanes[at] = lane;
  }
  return lanes;
}

/** A packed timeline's bar from the start's point to the end's on its lane, with its label inside in `ink`. */
function packedBar(ink: string): CustomSeriesRenderItem {
  return (_params, api) => {
    const lane = api.value(0); const start = api.coord([api.value(1), lane]); const end = api.coord([api.value(2), lane]);
    const size = api.size?.([0, 1]);
    const height = (Array.isArray(size) ? size[1] ?? 16 : 16) * 0.6;
    const [x0 = 0, y0 = 0] = start; const [x1 = 0] = end;
    const width = Math.max(2, x1 - x0);
    const fill = api.visual('color');
    const text = String(api.value(3));
    return {
      type: 'rect', shape: { x: x0, y: y0 - height / 2, width, height, r: 3 }, style: fill === undefined ? {} : { fill },
      // the label rides inside the bar and is cut at its end, so neighbouring bars never collide
      textContent: { type: 'text' as const, style: { text, fill: ink, fontSize: 11, width: Math.max(0, width - 8), overflow: 'truncate' as const } }, textConfig: { position: 'insideLeft' as const },
    };
  };
}

/** Durations: a horizontal bar per row, as long as its end minus its start, longest first. */
function durations(input: ChartInput, items: readonly { readonly label: string; readonly start: number | null; readonly end: number | null }[], day: boolean): ReturnType<ChartBuilder> {
  const spans = items.map((item, row) => ({ row, label: item.label, ms: item.start === null || item.end === null ? null : Math.max(0, item.end - item.start) }))
    .filter((span) => span.ms !== null).sort((a, b) => (b.ms ?? 0) - (a.ms ?? 0));
  const unit = day ? { label: 'days', ms: 86_400_000 } : durationUnit(spans[0]?.ms ?? 0);
  return {
    option: {
      tooltip: tooltip('item'), grid: plotGrid(8),
      xAxis: { type: 'value', name: unit.label, nameLocation: 'middle', nameGap: 26 },
      yAxis: { type: 'category', inverse: true, data: spans.map((span) => span.label), axisLabel: { hideOverlap: true, width: input.phone ? 80 : 160, overflow: 'truncate' } },
      series: [{ type: 'bar', barMaxWidth: 20, itemStyle: { borderRadius: 3 }, data: spans.map((span) => Math.round(((span.ms ?? 0) / unit.ms) * 10) / 10), label: { show: !input.phone, position: 'right', color: input.palette.muted, fontSize: 11 } }],
    },
    rowOf: (click) => (click.dataIndex === undefined ? undefined : spans[click.dataIndex]?.row),
    points: spans.length,
    height: Math.max(200, Math.min(640, spans.length * 28 + 60)),
  };
}

/** The today line, when today is between `min` and `max`. */
function todayLine(input: ChartInput, now: number, min: number | undefined, max: number | undefined): Record<string, unknown> {
  if (min === undefined || max === undefined || now < min || now > max) { return {}; }
  return {
    markLine: {
      silent: true, symbol: 'none', animation: false, data: [{ xAxis: now }],
      lineStyle: { color: input.palette.series[1] ?? input.palette.text, type: 'dashed', width: 1.5 },
      label: { formatter: 'Today', position: 'end', color: input.palette.series[1] ?? input.palette.text, fontSize: 11 },
    },
  };
}

/** The packed timeline: items in as few lanes as fit, labelled inside. */
function packedTimeline(input: ChartInput, start: BoundColumn, end: BoundColumn, label: BoundColumn, day: boolean, now: number): ReturnType<ChartBuilder> {
  const rows = input.table.rows;
  const lanes = packLanes(rows.map((row) => ({ start: timeAt(row[start.index], day), end: timeAt(row[end.index], day) })));
  const count = Math.max(0, ...lanes) + 1;
  const source = rows.map((row, at) => [lanes[at] ?? 0, timeAt(row[start.index], day), timeAt(row[end.index], day), labelOf(chartValue(row[label.index]))]);
  const extent = timeExtent(source.flatMap((row) => [row[1] ?? null, row[2] ?? null]));
  return {
    option: {
      useUTC: day, tooltip: tooltip('item'), grid: plotGrid(input.phone ? 8 : 40), dataZoom: zoom(input.phone, { xAxisIndex: [0] }),
      xAxis: timeAxis(day, extent),
      yAxis: { type: 'category' as const, data: Array.from({ length: count }, (_, i) => String(i + 1)), inverse: true, show: false },
      series: [{
        type: 'custom' as const, renderItem: packedBar(input.palette.surface), data: source, encode: { x: [1, 2], y: 0, tooltip: [3, 1, 2] },
        dimensions: [{ name: 'lane', type: 'number' as const }, { name: 'start', displayName: start.label, type: 'time' as const }, { name: 'end', displayName: end.label, type: 'time' as const }, { name: 'label', displayName: label.label, type: 'ordinal' as const }],
        ...todayLine(input, now, extent?.min, extent?.max),
      }],
    },
    rowOf: (click) => click.dataIndex,
    range: { kind: 'time', values: [], day },
    points: source.length,
    height: Math.max(200, Math.min(640, count * 36 + 80)),
  };
}

/** The gantt's measurements: a lane's height, the axis above the rows, the label column, a pixel per unit of time. */
export const GANTT = {
  row: { desktop: 28, phone: 32, least: 18 },
  /** The tallest the rows grow before each lane gets shorter (down to `row.least`). */
  rowsHeight: 1100,
  top: 32,
  bottom: { desktop: 48, phone: 24 },
  side: { desktop: 188, phone: 112 },
  /** The fewest pixels a day (or the span's unit) gets before the chart scrolls sideways. */
  perUnit: { desktop: 14, phone: 20 },
  /** The widest the chart is drawn, however long the span. */
  maxWidth: 6000,
  gap: 8,
  head: 6,
} as const;

/** The items of a gantt, read from the table's rows through the bound channels. */
export function ganttItems(input: Pick<ChartInput, 'table' | 'facts' | 'bind'>): { items: GanttItem[]; day: boolean } {
  const start = needed(input, 'start'); const end = needed(input, 'end'); const label = needed(input, 'label');
  const id = bound(input, 'id'); const deps = bound(input, 'dependsOn'); const critical = bound(input, 'critical');
  const progress = bound(input, 'progress'); const due = bound(input, 'due'); const group = bound(input, 'group'); const lane = bound(input, 'series');
  const day = start.facts?.day === true && end.facts?.day === true;
  const dueDay = due?.facts?.day === true;
  const rows = input.table.rows;
  const done = fractions(rows.map((row) => (progress === undefined ? null : numberOf(row[progress.index]))));
  const text = (value: Json | undefined): string | null => { const shown = chartValue(value); return shown === null ? null : String(shown); };
  const items = rows.map((row, at): GanttItem => {
    const name = labelOf(chartValue(row[label.index]));
    return {
      row: at, label: name, start: timeAt(row[start.index], day), end: timeAt(row[end.index], day),
      key: id === undefined ? name : text(row[id.index]) ?? name,
      dependsOn: deps === undefined ? [] : idsOf(row[deps.index]),
      critical: critical === undefined ? false : flagOf(row[critical.index]),
      progress: done[at] ?? null,
      due: due === undefined ? null : timeAt(row[due.index], dueDay),
      group: group === undefined ? null : text(row[group.index]),
      lane: lane === undefined ? null : text(row[lane.index]),
    };
  });
  return { items, day };
}

/** Each group heading's lane, the items of the rows under it, and whether a row heads it (draws its own bar). */
export function groupHeadings(lanes: readonly GanttLane[]): { lane: number; members: number[]; head: boolean }[] {
  const headings: { lane: number; members: number[]; head: boolean }[] = [];
  lanes.forEach((lane, at) => {
    if (lane.kind === 'group') { headings.push({ lane: at, members: [], head: lane.items.length > 0 }); return; }
    const last = headings.at(-1);
    if (lane.nested && last !== undefined) { last.members.push(...lane.items); }
  });
  return headings;
}

/** Text for a tooltip, with HTML's special characters escaped. */
function esc(text: string): string {
  return text.replace(/[&<>"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char] ?? char);
}

/** A time as a tooltip reads it: a day as "Jan 5", an instant with its time. */
function when(ms: number, day: boolean): string {
  const date = new Date(ms);
  return day
    ? date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' })
    : date.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

/** A coordinate pair from `api.coord`. */
function pointOf(coord: readonly number[]): Point {
  return [coord[0] ?? 0, coord[1] ?? 0];
}

/** The gantt: lanes under group headings, bars with progress, milestones, due markers, arrows, the critical path and today. */
function gantt(input: ChartInput, now: number): ReturnType<ChartBuilder> {
  const { items, day } = ganttItems(input);
  const { lanes, laneOf } = ganttLanes(items);
  const arrows = ganttArrows(items);
  const late = items.map((item) => isLate(item, now));
  const phone = input.phone;
  const room = Math.max(1, lanes.length);
  const rowHeight = Math.max(GANTT.row.least, Math.min(phone ? GANTT.row.phone : GANTT.row.desktop, Math.floor(GANTT.rowsHeight / room)));
  const bottom = phone ? GANTT.bottom.phone : GANTT.bottom.desktop;
  const height = GANTT.top + room * rowHeight + bottom;
  const sideWidth = phone ? GANTT.side.phone : GANTT.side.desktop;
  const extent = timeExtent(items.flatMap((item) => [item.start, item.end, item.due]));
  const pad = day ? 86_400_000 / 2 : extent === undefined ? 0 : Math.max(60_000, (extent.max - extent.min) / 60);
  const min = extent === undefined ? undefined : extent.min - pad; const max = extent === undefined ? undefined : extent.max + pad;
  const span = min === undefined || max === undefined ? 0 : max - min;
  const unit = day ? 86_400_000 : durationUnit(span).ms;
  const minWidth = Math.min(GANTT.maxWidth, Math.ceil((span / unit) * (phone ? GANTT.perUnit.phone : GANTT.perUnit.desktop)));
  const strong = input.palette.down; const plain = input.palette.series[0] ?? input.palette.text;
  const colourOf = (at: number): string => (items[at]?.critical === true ? strong : plain);

  /** A lane's band height (its bars are a little under it). */
  const band = (api: Parameters<CustomSeriesRenderItem>[1]): number => { const size = api.size?.([0, 1]); return Array.isArray(size) ? size[1] ?? rowHeight : rowHeight; };

  // group headings: a faint band across the plot, and a bracket over the group's span when no row heads it
  const headings = groupHeadings(lanes);
  const headingItem = (params: Parameters<CustomSeriesRenderItem>[0], api: Parameters<CustomSeriesRenderItem>[1]): CustomSeriesRenderItemReturn => {
    const heading = headings[params.dataIndex];
    if (heading === undefined || min === undefined || max === undefined) { return null; }
    const h = band(api);
    const [left, y] = pointOf(api.coord([min, heading.lane])); const [right] = pointOf(api.coord([max, heading.lane]));
    const children: NonNullable<CustomSeriesRenderItemReturn>[] = [{ type: 'rect', shape: { x: left, y: y - h / 2, width: right - left, height: h }, style: { fill: input.palette.grid, opacity: 0.45 } }];
    const spanOf = groupSpan(items, heading.members);
    if (!heading.head && spanOf !== null) {
      const [x0] = pointOf(api.coord([spanOf.start, heading.lane])); const [x1] = pointOf(api.coord([spanOf.end, heading.lane]));
      const t = Math.max(3, h * 0.18);
      children.push({ type: 'polygon', shape: { points: [[x0, y - t], [x1, y - t], [x1, y + t * 1.6], [x1 - t, y + t * 0.2], [x0 + t, y + t * 0.2], [x0, y + t * 1.6]] }, style: { fill: input.palette.text, opacity: 0.75 } });
    }
    return { type: 'group', children, silent: true };
  };

  const barItem = (params: Parameters<CustomSeriesRenderItem>[0], api: Parameters<CustomSeriesRenderItem>[1]): CustomSeriesRenderItemReturn => {
    const item = items[params.dataIndex];
    if (item === undefined || (item.start === null && item.end === null)) { return null; }
    const lane = laneOf[params.dataIndex] ?? 0;
    const h = band(api) * 0.62;
    const colour = colourOf(params.dataIndex);
    const outline = late[params.dataIndex] === true ? { stroke: strong, lineWidth: 2, lineDash: [4, 2] } : {};
    if (isMilestone(item)) {
      const [x, y] = pointOf(api.coord([item.start ?? item.end ?? 0, lane]));
      const r = h * 0.62;
      return { type: 'polygon', shape: { points: [[x, y - r], [x + r, y], [x, y + r], [x - r, y]] }, style: { fill: colour, ...outline } };
    }
    const [x0, y] = pointOf(api.coord([item.start ?? 0, lane])); const [x1] = pointOf(api.coord([item.end ?? 0, lane]));
    const width = Math.max(2, x1 - x0);
    const top = y - h / 2;
    if (item.progress === null) {
      return { type: 'rect', shape: { x: x0, y: top, width, height: h, r: 3 }, style: { fill: colour, ...outline } };
    }
    return {
      type: 'group', children: [
        { type: 'rect', shape: { x: x0, y: top, width, height: h, r: 3 }, style: { fill: colour, opacity: 0.35, ...outline } },
        { type: 'rect', shape: { x: x0, y: top, width: width * item.progress, height: h, r: 3 }, style: { fill: colour } },
      ],
    };
  };

  const arrowItem = (params: Parameters<CustomSeriesRenderItem>[0], api: Parameters<CustomSeriesRenderItem>[1]): CustomSeriesRenderItemReturn => {
    const arrow = arrows[params.dataIndex];
    const from = arrow === undefined ? undefined : items[arrow.from]; const to = arrow === undefined ? undefined : items[arrow.to];
    if (arrow === undefined || from === undefined || to === undefined) { return null; }
    const fromAt = from.end ?? from.start; const toAt = to.start ?? to.end;
    if (fromAt === null || toAt === null) { return null; }
    const h = band(api);
    // a milestone's diamond is as wide as the bar is tall: the arrow leaves and meets its point
    const fromPad = isMilestone(from) ? h * 0.62 * 0.62 : 0; const toPad = isMilestone(to) ? h * 0.62 * 0.62 : 0;
    const [ax, ay] = pointOf(api.coord([fromAt, laneOf[arrow.from] ?? 0])); const [bx, by] = pointOf(api.coord([toAt, laneOf[arrow.to] ?? 0]));
    const path = arrowPath([ax + fromPad, ay], [bx - toPad, by], GANTT.gap, h);
    const colour = arrow.critical ? strong : input.palette.muted;
    const tip = path.at(-1) ?? [bx, by];
    return {
      type: 'group', silent: true, children: [
        { type: 'polyline', shape: { points: path.map(([x, y]) => [x, y]) }, style: { stroke: colour, lineWidth: arrow.critical ? 2 : 1.2, fill: 'none', opacity: arrow.critical ? 1 : 0.8 } },
        { type: 'polygon', shape: { points: arrowHead(tip, GANTT.head).map(([x, y]) => [x, y]) }, style: { fill: colour } },
      ],
    };
  };

  const dues = items.flatMap((item, at) => (item.due === null ? [] : [{ at, due: item.due }]));
  const dueItem = (params: Parameters<CustomSeriesRenderItem>[0], api: Parameters<CustomSeriesRenderItem>[1]): CustomSeriesRenderItemReturn => {
    const mark = dues[params.dataIndex];
    if (mark === undefined) { return null; }
    const h = band(api);
    const [x, y] = pointOf(api.coord([mark.due, laneOf[mark.at] ?? 0]));
    const colour = late[mark.at] === true ? strong : input.palette.muted;
    const top = y - h / 2 + 1; const t = 4;
    return {
      type: 'group', silent: true, children: [
        { type: 'line', shape: { x1: x, y1: top, x2: x, y2: y + h / 2 - 1 }, style: { stroke: colour, lineWidth: 1.5 } },
        { type: 'polygon', shape: { points: [[x - t, top], [x + t, top], [x, top + t * 1.3]] }, style: { fill: colour } },
      ],
    };
  };

  const tip = (params: unknown): string => {
    const at = typeof params === 'object' && params !== null && 'dataIndex' in params && typeof params.dataIndex === 'number' ? params.dataIndex : -1;
    const item = items[at];
    if (item === undefined) { return ''; }
    const lines = [`<b>${esc(item.label)}</b>`];
    if (item.start !== null && item.end !== null) { lines.push(isMilestone(item) ? `Milestone: ${when(item.start, day)}` : `${when(item.start, day)} → ${when(item.end, day)}`); }
    if (item.progress !== null) { lines.push(`${String(Math.round(item.progress * 100))}% done`); }
    if (item.due !== null) { lines.push(`Due ${when(item.due, day)}${late[at] === true ? ' (late)' : ''}`); }
    if (item.critical) { lines.push('On the critical path'); }
    const waits = ganttArrows(items).filter((arrow) => arrow.to === at).map((arrow) => items[arrow.from]?.label ?? '');
    if (waits.length > 0) { lines.push(`After ${esc(waits.join(', '))}`); }
    return lines.join('<br/>');
  };

  const lanesData = lanes.map((lane) => lane.label);
  const clip = true;
  const series = [
    { type: 'custom' as const, name: 'groups', renderItem: headingItem, data: headings.map((heading) => [heading.lane, min ?? 0, max ?? 0]), encode: { x: [1, 2], y: 0 }, silent: true, clip, tooltip: { show: false }, z: 1 },
    { type: 'custom' as const, name: 'arrows', renderItem: arrowItem, data: arrows.map((arrow) => [laneOf[arrow.from] ?? 0, items[arrow.from]?.end ?? null, laneOf[arrow.to] ?? 0, items[arrow.to]?.start ?? null]), encode: { x: [1, 3], y: [0, 2] }, silent: true, clip, tooltip: { show: false }, z: 2 },
    {
      type: 'custom' as const, name: 'bars', renderItem: barItem, data: items.map((item, at) => [laneOf[at] ?? 0, item.start ?? item.end, item.end ?? item.start]), encode: { x: [1, 2], y: 0 }, clip, z: 3,
      tooltip: { formatter: tip }, ...todayLine(input, now, min, max),
    },
    { type: 'custom' as const, name: 'due', renderItem: dueItem, data: dues.map((mark) => [laneOf[mark.at] ?? 0, mark.due]), encode: { x: 1, y: 0 }, silent: true, clip, tooltip: { show: false }, z: 4 },
  ];
  const grid = { left: 4, right: 16, top: GANTT.top, height: room * rowHeight, outerBoundsMode: 'none' as const };
  const xAxis = { ...timeAxis(day, extent), ...(min === undefined || max === undefined ? {} : { min, max }), position: 'top' as const, splitLine: { show: true }, axisLine: { show: false } };
  const yAxis = { type: 'category' as const, data: lanesData, inverse: true, axisLine: { show: false }, axisTick: { show: false }, splitLine: { show: false } };
  const option: ChartOption = {
    useUTC: day, tooltip: tooltip('item'), grid, xAxis,
    yAxis: { ...yAxis, axisLabel: { show: false } },
    ...(phone ? {} : { dataZoom: zoom(false, { xAxisIndex: [0] }) }),
    series,
  };
  // a picture has no page beside it: the labels are drawn on the axis, headings bold, rows under one indented
  const picture: ChartOption = {
    ...option, dataZoom: [], grid: { ...grid, left: sideWidth },
    yAxis: {
      ...yAxis,
      axisLabel: {
        show: true, margin: sideWidth - 8, align: 'left', width: sideWidth - 16, overflow: 'truncate', color: input.palette.text,
        formatter: (value: string, index: number) => (lanes[index]?.kind === 'group' ? `{h|${value}}` : lanes[index]?.nested === true ? `  ${value}` : value),
        rich: { h: { fontWeight: 'bold', color: input.palette.text } },
      },
    },
  };
  const sideRows = lanes.map((lane): ChartSideRow => ({
    text: lane.label, header: lane.kind === 'group', nested: lane.nested,
    late: lane.items.some((at) => late[at] === true), critical: lane.items.length > 0 && lane.items.every((at) => items[at]?.critical === true),
  }));
  return {
    option, picture,
    rowOf: (click) => (click.dataIndex === undefined || click.seriesIndex !== 2 ? undefined : items[click.dataIndex]?.row),
    range: { kind: 'time', values: [], day },
    points: items.length + arrows.length + dues.length + headings.length,
    height,
    side: { width: sideWidth, top: GANTT.top, rowHeight, rows: sideRows },
    minWidth,
  };
}

export const timeline: ChartBuilder = (input) => {
  const start = needed(input, 'start'); const end = needed(input, 'end'); const label = needed(input, 'label');
  const day = start.facts?.day === true && end.facts?.day === true;
  const now = input.now ?? Date.now();
  if (input.style === 'durations') {
    return durations(input, input.table.rows.map((row) => ({ label: labelOf(chartValue(row[label.index])), start: timeAt(row[start.index], day), end: timeAt(row[end.index], day) })), day);
  }
  if (input.style === 'timeline') { return packedTimeline(input, start, end, label, day, now); }
  return gantt(input, now);
};
