/**
 * A widget's args and chips (moved here from the SDK with the widget contract on 2026-11-29): `widgetArgs` is the
 * widget's args type, `widgetControls` its chip row, `widgetRunArgs` the source args a run uses (relative dates
 * resolved), `widgetPager` the buffered pager's state after a run. Pure, so the kind's run, `make_widget`'s preview and
 * the client mean the same thing.
 */
import { actionLabel, Json, type GinTypeDef, type ResultTable } from '@fnloom/core';
import { argsOf } from '@fnloom/sdk';
import { z } from 'zod';
import { relativeDatesFor, resolveArgValue } from './relative-dates.ts';
import type { ArgPlan, ChoiceOption, WidgetPager, WidgetPaging, WidgetShownControl, WidgetSpec } from './spec.ts';

const EnumOptions = z.object({ values: z.record(z.string(), Json) });

/** A type without its `optional` or `nullable` wrapper. */
function bare(type: GinTypeDef): GinTypeDef {
  const inner = type.name === 'optional' || type.name === 'nullable' ? type.generic?.['T'] : undefined;
  return inner === undefined ? type : bare(inner);
}

/** An enum type's values by label, or `undefined` when the type is not an enum. */
function enumValues(type: GinTypeDef): Record<string, Json> | undefined {
  const bareType = bare(type);
  if (bareType.name !== 'enum') { return undefined; }
  const parsed = EnumOptions.safeParse(bareType.options);
  return parsed.success ? parsed.data.values : undefined;
}

/** The args the widget's pager and range claim drive. */
function claimedArgs(spec: Pick<WidgetSpec, 'paging' | 'range'>): Set<string> {
  return new Set([spec.paging?.offset, spec.paging?.limit, spec.range?.from, spec.range?.to].filter((arg): arg is string => arg !== undefined));
}

/**
 * Whether an arg's "Any" is sent as `null`: its chip may be cleared and the widget's plan fills it with a default when
 * it is left out, so only `null` says "explicitly unset". `widgetRunArgs` then leaves it out of the source's args.
 */
function clearsToNull(plan: ArgPlan | undefined, required: boolean): boolean {
  return !required && plan?.show === 'control' && plan.default !== undefined;
}

/**
 * The widget's args type (the kind's `describe`): its source's args minus the pinned ones, with the paging and range
 * args made optional (the view drives them; a run without them reads the first window of the range the widget opens
 * on, its range chips' defaults, which `checkWidget` requires of a required range arg). An arg whose "Any" is sent as
 * `null` (`clearsToNull`) takes `null` too.
 */
export function widgetArgs(source: GinTypeDef, spec: Pick<WidgetSpec, 'args' | 'paging' | 'range'>): GinTypeDef {
  const claimed = claimedArgs(spec);
  const props = Object.fromEntries(Object.entries(source.props ?? {}).flatMap(([name, prop]) => {
    if (spec.args[name]?.show === 'pinned') { return []; }
    const optional = prop.type.name === 'optional';
    if (clearsToNull(spec.args[name], !optional && prop.default === undefined)) {
      const inner = optional ? prop.type.generic?.['T'] ?? prop.type : prop.type;
      return [[name, { ...prop, type: { name: 'optional', generic: { T: { name: 'nullable', generic: { T: inner } } } } }]];
    }
    const asIs = !claimed.has(name) || optional || prop.default !== undefined;
    return [[name, asIs ? prop : { ...prop, type: { name: 'optional', generic: { T: prop.type } } }]];
  }));
  return { ...source, props };
}

/** An enum's members as choices (label and value), or `undefined` when the type is not an enum. */
function enumChoices(type: GinTypeDef): ChoiceOption[] | undefined {
  const values = enumValues(type);
  return values === undefined ? undefined : Object.entries(values).map(([label, value]) => ({ label, value: { literal: value } }));
}

/**
 * The chip row (`WidgetResult.controls`), in the source's arg order: every arg not pinned, hidden or driven by the
 * pager, with its plan's words and choices (an enum's members when the plan names none; an "Any" row first on an
 * optional arg), and its value: the one the run used (`given`), else the plan's default. Range args are chips too, so
 * a visual that doesn't draw the range still lets the person set it.
 */
export function widgetControls(source: GinTypeDef, spec: Pick<WidgetSpec, 'args' | 'paging'>, given: Readonly<Record<string, Json>> = {}): WidgetShownControl[] {
  const paging = new Set([spec.paging?.offset, spec.paging?.limit]);
  return argsOf(source).flatMap((arg): WidgetShownControl[] => {
    const plan: ArgPlan | undefined = spec.args[arg.name];
    if (paging.has(arg.name) || plan?.show === 'pinned' || plan?.show === 'hidden') { return []; }
    const planned = plan?.choices;
    const offered = planned ?? enumChoices(arg.type);
    const choices = offered === undefined || arg.required || offered.some((choice) => choice.value === undefined) ? offered : [{ label: 'Any' }, ...offered];
    // a null given is "Any" (cleared): no value, never the plan's default
    const set = given[arg.name];
    const value = set === null ? undefined : set !== undefined ? { literal: set } : plan?.default;
    return [{
      arg: arg.name,
      label: plan?.label ?? actionLabel(arg.name),
      argType: arg.type,
      optional: !arg.required,
      ...(clearsToNull(plan, arg.required) ? { defaulted: true } : {}),
      ...(choices === undefined ? {} : { choices }),
      custom: plan?.custom ?? offered === undefined,
      relative: relativeDatesFor(arg.type.name).length > 0,
      ...(value === undefined ? {} : { value }),
    }];
  });
}

/** When and where a widget runs: the moment and time zone relative dates resolve in, and the pager's window. */
export interface WidgetRunOptions {
  readonly now: Date;
  /** The person's time zone (an IANA name). */
  readonly zone: string;
  /** The person's first day of the week (1 Monday … 7 Sunday), for "start of this week"; Monday when absent. */
  readonly weekStart?: number | undefined;
  /** The rows a run asks for when the widget pages (its first visual's page size, or the pager's). */
  readonly window: number;
}

/**
 * The source args a widget run uses: pinned values, then the args given (the chips the person set), then each plan's
 * default, relative dates resolved; an arg with none of these, or given as `null` ("Any"), is left out (it takes the
 * source's default). A paged
 * widget asks for `window` rows from the given offset (0 when none).
 */
export function widgetRunArgs(source: GinTypeDef, spec: Pick<WidgetSpec, 'args' | 'paging'>, given: Readonly<Record<string, Json>>, options: WidgetRunOptions): Record<string, Json> {
  const out: Record<string, Json> = {};
  for (const arg of argsOf(source)) {
    const plan = spec.args[arg.name];
    const value = given[arg.name];
    if (plan?.show === 'pinned') { out[arg.name] = resolveArgValue(plan.value, options.now, options.zone, options.weekStart); continue; }
    if (value === null) { continue; }
    if (value !== undefined) { out[arg.name] = value; continue; }
    if (plan?.show === 'control' && plan.default !== undefined) { out[arg.name] = resolveArgValue(plan.default, options.now, options.zone, options.weekStart); }
  }
  if (spec.paging !== undefined) {
    const offset = given[spec.paging.offset];
    out[spec.paging.offset] = typeof offset === 'number' ? offset : 0;
    out[spec.paging.limit] = options.window;
  }
  return out;
}

/** The pager's state after a run that asked for `window` rows: a full window means more may follow. */
export function widgetPager(paging: WidgetPaging, table: Pick<ResultTable, 'rows'>, window: number): WidgetPager {
  return { ...paging, window, more: table.rows.length >= window };
}

