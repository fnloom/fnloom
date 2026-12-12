/**
 * The gantt's layout maths, kept apart from ECharts so it can be tested: the cells of the optional channels read as
 * ids, flags and fractions; rows put into lanes under their group's heading; dependency arrows matched up by id (or
 * label) and marked critical when both ends are; the path an arrow takes from a bar's end to its dependent's start;
 * a group's span; and whether a row is late. Nothing here knows about tasks: any rows with these channels draw.
 */
import { Json } from '@fnloom/core';

/** One row of a gantt, read from its channels (times in milliseconds). */
export interface GanttItem {
  /** Its index in the table's rows. */
  readonly row: number;
  readonly label: string;
  readonly start: number | null;
  readonly end: number | null;
  /** Its id (the `id` channel), else its label: what other rows' `dependsOn` name. */
  readonly key: string;
  readonly dependsOn: readonly string[];
  readonly critical: boolean;
  /** How far done, 0 to 1; `null` when unknown. */
  readonly progress: number | null;
  readonly due: number | null;
  /** The group it is listed under, `null` for none. */
  readonly group: string | null;
  /** The lane it shares with others of the same value (the `series` channel), `null` for a lane of its own. */
  readonly lane: string | null;
}

/** A line of the gantt: a group's heading (with the row that stands for the group, when there is one) or a lane of rows. */
export interface GanttLane {
  readonly kind: 'group' | 'row';
  readonly label: string;
  /** The items drawn in it (indexes into the items); a heading's is the row named like its group, if any. */
  readonly items: readonly number[];
  /** Whether it sits under a group's heading (its label is indented). */
  readonly nested: boolean;
}

/** A dependency arrow: from the item depended on to the item that waits for it (indexes into the items). */
export interface GanttArrow {
  readonly from: number;
  readonly to: number;
  readonly critical: boolean;
}

/** The ids in a cell: a JSON array of them, or text separated by commas, semicolons or whitespace-padded commas. */
export function idsOf(value: Json | undefined): string[] {
  if (value === undefined || value === null) { return []; }
  if (Array.isArray(value)) { return value.flatMap((one) => (one === null || typeof one === 'object' ? [] : [String(one)])); }
  if (typeof value === 'number') { return [String(value)]; }
  if (typeof value !== 'string') { return []; }
  const text = value.trim();
  if (text.startsWith('[')) {
    try {
      const parsed = Json.safeParse(JSON.parse(text));
      if (parsed.success) { return idsOf(parsed.data); }
    } catch { /* not JSON: read it as a list */ }
  }
  return text.split(/[,;]/).map((one) => one.trim()).filter((one) => one !== '');
}

/** Whether a cell says yes: `true`, a non-zero number, or text such as yes, true, y, 1, critical. */
export function flagOf(value: Json | undefined): boolean {
  if (typeof value === 'boolean') { return value; }
  if (typeof value === 'number') { return value !== 0; }
  if (typeof value === 'string') { return /^(yes|y|true|t|1|on|critical|late|overdue)$/i.test(value.trim()); }
  return false;
}

/**
 * Progress values as fractions: read as 0 to 1, unless any is above 1, when all are read as percentages. Each is kept
 * between 0 and 1; a missing value stays `null`.
 */
export function fractions(values: readonly (number | null)[]): (number | null)[] {
  const percent = values.some((value) => value !== null && value > 1);
  return values.map((value) => (value === null ? null : Math.min(1, Math.max(0, percent ? value / 100 : value))));
}

/** Whether a row is late: it ends after its due date, or its due date has passed and it is not done. */
export function isLate(item: Pick<GanttItem, 'end' | 'due' | 'progress'>, now: number): boolean {
  if (item.due === null) { return false; }
  if (item.end !== null && item.end > item.due) { return true; }
  return item.due < now && item.progress !== null && item.progress < 1;
}

/** Whether a row is a milestone: it starts and ends at the same moment (or has only one of the two). */
export function isMilestone(item: Pick<GanttItem, 'start' | 'end'>): boolean {
  return item.start === null || item.end === null || item.start === item.end;
}

/**
 * The gantt's lanes, top to bottom: rows with no group first, then each group (in the order it first appears) under a
 * heading. A row whose key or label names a group, and which has no group itself, heads that group (its bar becomes
 * the heading's). Rows sharing a lane value share a lane within their group; others get a lane each. Returns the
 * lanes and the lane of each item.
 */
export function ganttLanes(items: readonly GanttItem[]): { lanes: GanttLane[]; laneOf: number[] } {
  const groups = [...new Set(items.flatMap((item) => (item.group === null ? [] : [item.group])))];
  const heads = new Map<string, number>();
  for (const group of groups) {
    const head = items.findIndex((item) => item.group === null && (item.key === group || item.label === group));
    if (head >= 0) { heads.set(group, head); }
  }
  const heading = new Set(heads.values());
  const lanes: GanttLane[] = [];
  const laneOf = items.map(() => 0);
  const place = (members: readonly number[], nested: boolean): void => {
    const shared = new Map<string, number>();
    for (const at of members) {
      const item = items[at];
      if (item === undefined) { continue; }
      const existing = item.lane === null ? undefined : shared.get(item.lane);
      if (existing !== undefined) {
        const lane = lanes[existing];
        if (lane !== undefined) { lanes[existing] = { ...lane, items: [...lane.items, at] }; }
        laneOf[at] = existing;
        continue;
      }
      if (item.lane !== null) { shared.set(item.lane, lanes.length); }
      laneOf[at] = lanes.length;
      lanes.push({ kind: 'row', label: item.lane ?? item.label, items: [at], nested });
    }
  };
  place(items.flatMap((item, at) => (item.group === null && !heading.has(at) ? [at] : [])), false);
  for (const group of groups) {
    const head = heads.get(group);
    if (head !== undefined) { laneOf[head] = lanes.length; }
    lanes.push({ kind: 'group', label: head === undefined ? group : items[head]?.label ?? group, items: head === undefined ? [] : [head], nested: false });
    place(items.flatMap((item, at) => (item.group === group ? [at] : [])), true);
  }
  return { lanes, laneOf };
}

/**
 * The dependency arrows: for each item, one from every item its `dependsOn` names (by key) to it. Names no item has,
 * and an item naming itself, draw nothing. An arrow is critical when both its ends are.
 */
export function ganttArrows(items: readonly GanttItem[]): GanttArrow[] {
  const byKey = new Map<string, number>();
  items.forEach((item, at) => { if (!byKey.has(item.key)) { byKey.set(item.key, at); } });
  return items.flatMap((item, to) => [...new Set(item.dependsOn)].flatMap((key): GanttArrow[] => {
    const from = byKey.get(key);
    if (from === undefined || from === to) { return []; }
    return [{ from, to, critical: (items[from]?.critical ?? false) && item.critical }];
  }));
}

/** A point on the chart, in pixels. */
export type Point = readonly [number, number];

/**
 * The path of an arrow from a bar's end (`from`) to its dependent's start (`to`), in right angles: out to the right by
 * `gap`, then down (or up) to the dependent's row and in to its start when there is room; when the dependent starts
 * before the bar ends (or too close), the path runs along the boundary between the two rows (`row` is a lane's height)
 * back to `gap` before the start. The last point is the arrow's tip.
 */
export function arrowPath(from: Point, to: Point, gap: number, row: number): Point[] {
  const [x0, y0] = from; const [x1, y1] = to;
  if (y0 === y1) { return [from, to]; }
  if (x1 - x0 >= 2 * gap) {
    return [from, [x0 + gap, y0], [x0 + gap, y1], to];
  }
  const between = y0 + (Math.sign(y1 - y0) * row) / 2;
  return [from, [x0 + gap, y0], [x0 + gap, between], [x1 - gap, between], [x1 - gap, y1], to];
}

/** The head of an arrow pointing right at `tip`: a triangle `size` long. */
export function arrowHead(tip: Point, size: number): Point[] {
  const [x, y] = tip;
  return [[x, y], [x - size, y - size / 2], [x - size, y + size / 2]];
}

/** The span of a group's rows (earliest start to latest end), `null` when none has times. */
export function groupSpan(items: readonly GanttItem[], members: readonly number[]): { start: number; end: number } | null {
  const times = members.flatMap((at) => { const item = items[at]; return item === undefined ? [] : [item.start, item.end].filter((t): t is number => t !== null); });
  return times.length === 0 ? null : { start: Math.min(...times), end: Math.max(...times) };
}
