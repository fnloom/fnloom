/**
 * The widgets system's contract (widget pass, after product's widget plan; build-8-widgets-design.md is binding; moved
 * out of `@fnloom/core` on 2026-11-29, as `systems/claude/shared/session.ts` was by item 9). A widget is a saved view of
 * a read fn that returns a `ResultTable`: the visuals it switches between with their styles and bindings, a plan per
 * source argument (a chip, pinned or hidden), presets, the range args a chart drives, the paging args its buffered
 * pager drives, a drill and the row actions it narrows.
 *
 * This system owns the kind (`WIDGET_KIND`), saved widgets (fns of that kind, kept with `hub/fns_save`), the authoring fn
 * (`widgets/make_widget`, which proposes; the person presses Save, which runs `widgets/save_widget`) and runs: a run
 * calls its source as a child run, checks the bindings against the real columns and returns a `WidgetResult`, a
 * `ShownResult` (core's: what any result view draws) with the widget's chips and presets. The hub keeps only its
 * `native` and `llm` kinds, the visual registry, row actions, table reads, the export route and the one-time migration
 * of build 8's `hub/widget` fns (`widgets-v1.ts` in core, which names this kind).
 */
import {
  FnNameValue, Json, LocalName, OfferedVisual, PagingArgs, QualifiedName, RangeArgs, RowAction, RowDrill, ShownPager, ShownResult, GinTypeDef, PreviewProposal,
  rowsLine, type ResultTable, type VisualBinding,
} from '@fnloom/core';
import { z } from 'zod';
import { ChartGround, ChartOptions } from './chart-options.ts';

export { WIDGET_KIND, WIDGETS_SYSTEM } from '@fnloom/core';

/**
 * One visual a widget offers (core's `OfferedVisual`), its `options` a chart's look (`ChartOptions`: colours, legend,
 * value axis, value labels). Widgets saved before the options have none and draw as they did.
 */
export const WidgetVisual = OfferedVisual.extend({ options: ChartOptions.optional() });
export type WidgetVisual = z.infer<typeof WidgetVisual>;
/** The source's range args a chart drives. */
export const WidgetRange = RangeArgs;
export type WidgetRange = RangeArgs;
/** The source's paging args, which the buffered pager drives instead of showing them as chips. */
export const WidgetPaging = PagingArgs;
export type WidgetPaging = PagingArgs;
/** What clicking a bar, slice, point or row runs. */
export const WidgetDrill = RowDrill;
export type WidgetDrill = RowDrill;
/** How the buffered pager asks for more. */
export const WidgetPager = ShownPager;
export type WidgetPager = ShownPager;
/** One action a widget keeps, relabels or confirms. */
export const WidgetAction = RowAction;
export type WidgetAction = RowAction;

// ─── Argument values ──────────────────────────────────────────────────────────

/**
 * The fixed list of relative dates a date chip offers, stored in the date grammar's own text (product's `today-7d`,
 * `startOf(month)`) so the full grammar can follow without migrating saved widgets. `day` ones fill a date arg,
 * `instant` ones a datetime arg. The chip resolves one to a plain value when it applies it.
 */
export const RELATIVE_DATE_EXPRS = [
  'today', 'today-1d', 'today+1d', 'today-7d', 'today-30d', 'today+7d', 'startOf(week)', 'endOf(week)', 'startOf(month)', 'endOf(month)',
  'startOf(month,today-1mo)', 'startOf(quarter)', 'startOf(year)', 'now', 'now-1h', 'now-24h',
] as const;
export const RelativeDate = z.enum(RELATIVE_DATE_EXPRS);
export type RelativeDate = z.infer<typeof RelativeDate>;

/** Each relative date's words, and whether it fills a date (`day`) or a datetime (`instant`) argument. */
export const RELATIVE_DATES: Readonly<Record<RelativeDate, { readonly label: string; readonly yields: 'day' | 'instant' }>> = {
  'today': { label: 'Today', yields: 'day' },
  'today-1d': { label: 'Yesterday', yields: 'day' },
  'today+1d': { label: 'Tomorrow', yields: 'day' },
  'today-7d': { label: '7 days ago', yields: 'day' },
  'today-30d': { label: '30 days ago', yields: 'day' },
  'today+7d': { label: 'In 7 days', yields: 'day' },
  'startOf(week)': { label: 'Start of this week', yields: 'day' },
  'endOf(week)': { label: 'End of this week', yields: 'day' },
  'startOf(month)': { label: 'Start of this month', yields: 'day' },
  'endOf(month)': { label: 'End of this month', yields: 'day' },
  'startOf(month,today-1mo)': { label: 'Start of last month', yields: 'day' },
  'startOf(quarter)': { label: 'Start of this quarter', yields: 'day' },
  'startOf(year)': { label: 'Start of this year', yields: 'day' },
  'now': { label: 'Now', yields: 'instant' },
  'now-1h': { label: 'An hour ago', yields: 'instant' },
  'now-24h': { label: '24 hours ago', yields: 'instant' },
};

/** A value for a source argument: a plain value, or a relative date resolved when the widget runs. */
export const ArgValue = z.union([z.object({ literal: Json }), z.object({ relative: RelativeDate })]);
export type ArgValue = z.infer<typeof ArgValue>;

/** One choice of a chip: its words and its value. Without a value it is the "Any" row, which clears the argument. */
export const ChoiceOption = z.object({ label: z.string().min(1), value: ArgValue.optional() });
export type ChoiceOption = z.infer<typeof ChoiceOption>;

/**
 * How a widget shows one argument of its source: a chip in the chip row (labelled, limited to choices, with a default),
 * `pinned` to a value (it leaves the widget's args; no chip), or `hidden` (no chip; it takes its default, so only an
 * argument with a default may be hidden). An argument with no plan is a chip with the source's own words.
 */
export const ArgPlan = z.discriminatedUnion('show', [
  z.object({
    show: z.literal('control'),
    label: z.string().min(1).optional(),
    /** The only values offered, in order; an "Any" row only on an optional argument. */
    choices: z.array(ChoiceOption).min(1).optional(),
    /** Whether a value outside `choices` may be typed. */
    custom: z.boolean().optional(),
    default: ArgValue.optional(),
  }),
  z.object({ show: z.literal('pinned'), value: ArgValue }),
  z.object({ show: z.literal('hidden') }),
]);
export type ArgPlan = z.infer<typeof ArgPlan>;

/** A named preset that sets several arguments in one tap ("Overdue", "This week"). */
export const WidgetPreset = z.object({ label: z.string().min(1), sets: z.record(LocalName, ArgValue) });
export type WidgetPreset = z.infer<typeof WidgetPreset>;

/** A saved widget: the payload of a `widgets/widget` fn. */
export const WidgetSpec = z.object({
  title: z.string().min(1),
  /** The read fn whose result it draws; it must return a `ResultTable`. */
  source: QualifiedName,
  /** The visuals offered, the first shown first; only visuals that fit the source's columns. */
  visuals: z.array(WidgetVisual).min(1),
  /** A plan per source argument; one left out is a chip with the source's own words. */
  args: z.record(LocalName, ArgPlan),
  presets: z.array(WidgetPreset),
  range: WidgetRange.optional(),
  paging: WidgetPaging.optional(),
  /** The actions offered on each row; absent offers every derived one, `[]` none. */
  actions: z.array(WidgetAction).optional(),
  drill: WidgetDrill.optional(),
  /** Re-run on its own while shown, when the source declares a live source (`FnDecl.live`). */
  live: z.literal(true).optional(),
});
export type WidgetSpec = z.infer<typeof WidgetSpec>;

// ─── Results ──────────────────────────────────────────────────────────────────

/** A chip in the chip row: the argument, its words and type, what it offers and what it is set to. */
export const WidgetShownControl = z.object({
  arg: LocalName,
  label: z.string().min(1),
  /**
   * The argument's gin type, for the chip's popover editor. Not named `type`: next to `value` that would make the
   * control read as a gin value envelope (`{type, value}`) inside a typed list.
   */
  argType: GinTypeDef,
  /** Whether it may be cleared (the "Any" row). */
  optional: z.boolean(),
  /**
   * Whether the widget fills it with its own default when it is left out: clearing it ("Any") then sends `null`, which
   * the widget reads as "explicitly unset" (absent when not given).
   */
  defaulted: z.boolean().optional(),
  choices: z.array(ChoiceOption).min(1).optional(),
  custom: z.boolean(),
  /** Whether the popover offers `RELATIVE_DATES` (a date or datetime argument). */
  relative: z.boolean(),
  value: ArgValue.optional(),
});
export type WidgetShownControl = z.infer<typeof WidgetShownControl>;

/**
 * What a widget run returns: what the app's result view draws for any shown result (core's `ShownResult`: the rows,
 * visuals, pager, range, row actions, drill, live), with the widget's chip row (in the source's arg order) and presets,
 * which this system's client draws around it.
 */
export const WidgetResult = ShownResult.extend({
  controls: z.array(WidgetShownControl),
  presets: z.array(WidgetPreset),
});
export type WidgetResult = z.infer<typeof WidgetResult>;

// ─── Fns ──────────────────────────────────────────────────────────────────────

/**
 * `widgets/make_widget`: the source fn, what the person wants, sample args, the widget to change (absent: a new one),
 * and whether the person asked to see something (the proposal then opens with its chart drawn).
 */
export const MakeWidgetArgs = z.object({
  // fn names as the model's tools spell them, read back at the boundary (`g.fnName()`)
  source: FnNameValue,
  request: z.string().min(1),
  args: z.record(z.string(), Json).optional(),
  /** Other fns the widget may bind as row actions or its drill (any fn, as the person names them), besides the rows' types' methods. */
  fns: z.array(FnNameValue).max(10).optional(),
  widget: FnNameValue.optional(),
  show: z.boolean(),
});
export type MakeWidgetArgs = z.infer<typeof MakeWidgetArgs>;

/**
 * What `widgets/make_widget` returns: a proposal the chat draws as a preview with a Save button (core's
 * `PreviewProposal`, which the hub reads to the model as its preview). Nothing is saved.
 */
export const WidgetProposal = PreviewProposal.extend({
  spec: WidgetSpec,
  /** The source run with the plan's args, drawn as the widget will be. */
  preview: WidgetResult,
  /** The widget it changes, when it edits one. */
  replaces: FnNameValue.optional(),
  show: z.boolean(),
});
export type WidgetProposal = z.infer<typeof WidgetProposal>;

/** `widgets/save_widget` (a person's Save, never an agent's tool): keep a proposal as a widget fn. */
export const SaveWidgetArgs = z.object({ name: LocalName, description: z.string().min(1), spec: WidgetSpec, replace: QualifiedName.optional() });
export type SaveWidgetArgs = z.infer<typeof SaveWidgetArgs>;

/** A widget's summary line: "Bar chart of count by stage, 12 rows". */
export function widgetSummary(visualLabel: string, bind: VisualBinding, table: ResultTable): string {
  const names = (channel: string): string => (bind[channel] ?? []).join(', ');
  const measure = names('y') || names('value');
  const key = names('x') || names('itemName') || names('time');
  const of = measure === '' ? '' : ` of ${measure}${key === '' ? '' : ` by ${key}`}`;
  return `${visualLabel}${of}, ${rowsLine(table)}`;
}

/**
 * `widgets/draw` (people and code, not the model): run a widget once, a saved one by its fn name or a spec written
 * inline, and give its result (to draw live) or its first chart as SVG (frozen into an export, as the artifacts system
 * embeds it), with when its data was read.
 */
export const DrawWidgetArgs = z.object({
  widget: FnNameValue.optional(),
  spec: WidgetSpec.optional(),
  args: z.record(z.string(), Json).optional(),
  format: z.enum(['result', 'svg']),
  width: z.number().int().min(200).max(2400).optional(),
  height: z.number().int().min(120).max(1600).optional(),
  /** What the SVG goes on when that isn't white paper (a dark slide): it is drawn clear, in colours that read there. */
  ground: ChartGround.optional(),
});
export type DrawWidgetArgs = z.infer<typeof DrawWidgetArgs>;

/** What `widgets/draw` gives: the title, the result or the SVG (or why it can't be drawn), and when the data was read. */
export const DrawnWidget = z.object({
  title: z.string(),
  result: WidgetResult.optional(),
  svg: z.string().optional(),
  width: z.number().int().optional(),
  height: z.number().int().optional(),
  problem: z.string().optional(),
  readAt: z.number().int(),
});
export type DrawnWidget = z.infer<typeof DrawnWidget>;
