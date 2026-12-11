/**
 * Days on a calendar: a month (a week per row, each day numbered by a `custom` series) or a year (`calendar`
 * coordinate), shaded by a measure (`heatmap`), a month of dots sized by it (`scatter`), or marked (`scatter`) when
 * there is none. It shows one period at a time, the latest first; moving to another sets the
 * widget's from/to args to that period.
 */
import type { CustomSeriesRenderItem } from 'echarts';
import { bound, chartValue, labelOf, needed, numberOf, tooltip, type ChartBuilder, type ChartPeriod } from '../chart-data.ts';

/**
 * A value's calendar day, `YYYY-MM-DD`, or `undefined` when it is not a date: a date as written; an instant (a
 * timestamp, or a number of ms) on the viewer's calendar, in `zone` (the browser's when absent), so an event at 9 pm in
 * Los Angeles shades that day, not the next one (UTC's).
 */
export function dayOf(value: unknown, zone: string = Intl.DateTimeFormat().resolvedOptions().timeZone): string | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') { return undefined; }
  if (typeof value === 'string' && value.length === 10) { return Number.isNaN(Date.parse(`${value}T00:00:00Z`)) ? undefined : value; }
  const ms = typeof value === 'number' ? value : Date.parse(value);
  if (Number.isNaN(ms)) { return undefined; }
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString().slice(0, 10);
  }
}

/** The period `shift` steps back from the latest day: a month (`YYYY-MM`) or a year. */
export function periodOf(latest: string, year: boolean, shift: number): { readonly range: string; readonly from: string; readonly to: string; readonly label: string } {
  const y = Number(latest.slice(0, 4)); const m = Number(latest.slice(5, 7)) - 1;
  if (year) {
    const shown = y - shift;
    return { range: String(shown), from: `${String(shown)}-01-01`, to: `${String(shown)}-12-31`, label: String(shown) };
  }
  const first = new Date(Date.UTC(y, m - shift, 1));
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0));
  const from = first.toISOString().slice(0, 10);
  return { range: from.slice(0, 7), from, to: last.toISOString().slice(0, 10), label: first.toLocaleDateString(undefined, { month: 'long', year: 'numeric', timeZone: 'UTC' }) };
}

export const calendar: ChartBuilder = (input) => {
  const time = needed(input, 'time');
  const value = bound(input, 'value');
  const label = bound(input, 'label');
  const days = input.table.rows.map((row) => dayOf(row[time.index], input.timeZone));
  const known = days.filter((day): day is string => day !== undefined).sort();
  const latest = known.at(-1) ?? dayOf(Date.now(), input.timeZone) ?? new Date().toISOString().slice(0, 10);
  const year = input.style === 'year';
  const shown = periodOf(latest, year, input.shift);
  const rows = days.flatMap((day, at) => (day !== undefined && day >= shown.from && day <= shown.to ? [at] : []));
  const period: ChartPeriod = { label: shown.label, from: shown.from, to: shown.to, before: (known[0] ?? latest) < shown.from, after: latest > shown.to };
  const data = rows.map((at) => {
    const row = input.table.rows[at] ?? [];
    return [days[at] ?? '', value === undefined ? 1 : numberOf(row[value.index]), label === undefined ? '' : labelOf(chartValue(row[label.index]))];
  });
  const numbers = data.flatMap((d) => (typeof d[1] === 'number' ? [d[1]] : []));
  // dots: a month with a dot per day sized by the value, no shading scale
  const dots = input.style === 'dots';
  const most = Math.max(1, ...numbers);
  const least = Math.min(0, ...numbers);
  const accent = input.palette.series[0] ?? input.palette.text;
  const shaded = value !== undefined && !dots;
  // a month reads like a wall calendar: a column per weekday, a row per week, each day numbered in its corner; a year
  // stays a strip of weeks, a column per week
  const yearCells: (number | 'auto')[] = ['auto', input.phone ? 9 : 14];
  const monthCells: (number | 'auto')[] = ['auto', 'auto'];
  const calendarBox = year
    ? {
      range: shown.range, top: 28, left: input.phone ? 8 : 32, right: 8, bottom: shaded ? 44 : 8, cellSize: yearCells,
      orient: 'horizontal' as const, splitLine: { show: false }, yearLabel: { show: false }, dayLabel: { firstDay: 1, nameMap: input.phone ? 'EN' : 'en' },
      itemStyle: { color: 'transparent', borderColor: input.palette.grid, borderWidth: 1 },
    }
    : {
      range: shown.range, top: 28, left: 8, right: 8, bottom: shaded ? 44 : 8, cellSize: monthCells,
      orient: 'vertical' as const, splitLine: { show: false }, yearLabel: { show: false }, monthLabel: { show: false },
      dayLabel: { firstDay: 1, position: 'start' as const, nameMap: input.phone ? 'EN' : 'en', color: input.palette.muted, margin: 8 },
      itemStyle: { color: 'transparent', borderColor: input.palette.grid, borderWidth: 1 },
    };
  // every day of a shown month, numbered in its cell's top-left corner (silent: a click lands on the day's mark)
  const monthDays = year ? [] : Array.from({ length: Number(shown.to.slice(8, 10)) }, (_, i) => `${shown.range}-${String(i + 1).padStart(2, '0')}`);
  const dayNumbers: CustomSeriesRenderItem = (params, api) => {
    const day = monthDays[params.dataIndex] ?? '';
    const [x = 0, y = 0] = api.coord(day);
    const box = params.coordSys;
    const width = 'cellWidth' in box && typeof box.cellWidth === 'number' ? box.cellWidth : 0;
    const height = 'cellHeight' in box && typeof box.cellHeight === 'number' ? box.cellHeight : 0;
    return {
      type: 'text', silent: true, x: x - width / 2 + 4, y: y - height / 2 + 3,
      style: { text: String(Number(day.slice(8, 10))), fill: input.palette.muted, fontSize: input.phone ? 9 : 11, fontFamily: input.palette.font, align: 'left', verticalAlign: 'top' },
    };
  };
  const numbered = year ? [] : [{ type: 'custom' as const, coordinateSystem: 'calendar', data: monthDays.map((day) => [day]), renderItem: dayNumbers, silent: true, z: 5, tooltip: { show: false } }];
  return {
    option: {
      useUTC: true,
      tooltip: tooltip('item'),
      calendar: calendarBox,
      ...(shaded ? {
        visualMap: {
          type: 'continuous', dimension: 1, min: numbers.length === 0 ? 0 : least, max: numbers.length === 0 ? 1 : most, orient: 'horizontal', left: 'center', bottom: 0, seriesIndex: 0,
          itemHeight: 140, itemWidth: 10, inRange: { color: [accent], colorAlpha: [0.15, 1] },
        },
      } : {}),
      series: [
        value === undefined
          ? { type: 'scatter', coordinateSystem: 'calendar', data, symbolSize: year ? 6 : 12, itemStyle: { color: accent } }
          : dots
            ? { type: 'scatter', coordinateSystem: 'calendar', data, symbolSize: (point: readonly (number | string | null)[]) => 4 + Math.sqrt(Math.max(0, typeof point[1] === 'number' ? point[1] : 0) / most) * (input.phone ? 18 : 28), itemStyle: { color: accent, opacity: 0.85 } }
            : { type: 'heatmap', coordinateSystem: 'calendar', data },
        ...numbered,
      ],
    },
    rowOf: (click) => (click.dataIndex === undefined || (click.seriesIndex ?? 0) !== 0 ? undefined : rows[click.dataIndex]),
    period, points: data.length + monthDays.length, height: year ? (input.phone ? 150 : 200) : (input.phone ? 300 : 340),
  };
};
