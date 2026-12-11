/**
 * A widget's chip row, apart from any component (moved here from the web app on 2026-11-29): a chip's words and the
 * relative dates it offers, the args a chip set runs with, and `ChipState`, which stages chip changes and applies them
 * together (relative dates resolved then) through the app's result view (its `controls` slot runs the widget again
 * with other args); a preset sets its args and runs at once. Also the request that asks the agent to make a widget
 * from a plain result (the result view's "Make a widget" item, `client({ resultItems })`).
 */
import type { Json, QualifiedName } from '@fnloom/core';
import type { ResultControls } from '@fnloom/sdk';
import { computed, shallowRef } from 'vue';
import { relativeDatesFor, resolveArgValue } from '../shared/relative-dates.ts';
import { RELATIVE_DATES, WidgetResult, type ArgValue, type WidgetPreset, type WidgetShownControl } from '../shared/spec.ts';

// ─── The chip row ─────────────────────────────────────────────────────────────

/** A chip's staged value: an `ArgValue`, or `null` for "Any" (the arg is cleared). */
export type ChipValue = ArgValue | null;

/** A value as a chip shows it: "Any" when unset, text as it is, yes or no, a list joined, else compact JSON. */
export function jsonText(value: Json | undefined): string {
  if (value === undefined || value === null || value === '') { return 'Any'; }
  if (typeof value === 'string') { return value; }
  if (typeof value === 'number') { return String(value); }
  if (typeof value === 'boolean') { return value ? 'Yes' : 'No'; }
  if (Array.isArray(value)) { return value.length === 0 ? 'Any' : value.map((item) => jsonText(item)).join(', '); }
  return JSON.stringify(value);
}

const sameJson = (a: Json | undefined, b: Json | undefined): boolean => JSON.stringify(a) === JSON.stringify(b);

/** Whether two staged values are the same. */
export function sameValue(a: ChipValue | undefined, b: ChipValue | undefined): boolean {
  if (a === undefined || a === null || b === undefined || b === null) { return (a ?? null) === (b ?? null); }
  if ('relative' in a || 'relative' in b) { return 'relative' in a && 'relative' in b && a.relative === b.relative; }
  return sameJson(a.literal, b.literal);
}

/** A chip's value in words: a choice's label, a relative date's words, the value, or "Any". */
export function chipText(control: Pick<WidgetShownControl, 'choices'>, value: ChipValue | undefined): string {
  if (value === undefined || value === null) { return 'Any'; }
  const choice = control.choices?.find((c) => c.value !== undefined && sameValue(c.value, value));
  if (choice !== undefined) { return choice.label; }
  return 'relative' in value ? RELATIVE_DATES[value.relative].label : jsonText(value.literal);
}

/** The relative dates a chip's popover offers: days for a date argument, instants for a timestamp, else none. */
export function relativeChoices(control: Pick<WidgetShownControl, 'relative' | 'argType'>): { readonly value: ArgValue; readonly label: string }[] {
  if (!control.relative) { return []; }
  return relativeDatesFor(control.argType.name).map((relative) => ({ value: { relative }, label: RELATIVE_DATES[relative].label }));
}

/** The person's time zone, for relative dates. */
export function localZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/** The browser's first day of the week (1 Monday … 7 Sunday), for "start of this week"; undefined where it can't tell. */
export function localWeekStart(locale = typeof navigator === 'undefined' ? 'en-US' : navigator.language): number | undefined {
  try {
    // `getWeekInfo()` in newer browsers, the `weekInfo` getter in older ones; neither in some
    const info: object = new Intl.Locale(locale);
    const week: unknown = 'getWeekInfo' in info && typeof info.getWeekInfo === 'function' ? info.getWeekInfo.call(info) : 'weekInfo' in info ? info.weekInfo : undefined;
    const firstDay = typeof week === 'object' && week !== null && 'firstDay' in week ? week.firstDay : undefined;
    return typeof firstDay === 'number' && firstDay >= 1 && firstDay <= 7 ? firstDay : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The widget args a chip row runs with: each chip's staged value (else the one it ran with), relative dates resolved
 * now. A value the widget filled in from its own default (a relative one) is left out, so the widget keeps it current;
 * "Any" leaves the arg out, or sends `null` where the widget would otherwise fill in its default (`defaulted`).
 */
export function chipArgs(controls: readonly WidgetShownControl[], staged: Readonly<Record<string, ChipValue>>, now: Date, zone: string, weekStart?: number): Record<string, Json> {
  const args: Record<string, Json> = {};
  for (const control of controls) {
    const set = Object.hasOwn(staged, control.arg) ? staged[control.arg] : undefined;
    const value = set === undefined ? control.value : set;
    if (value === undefined || value === null) {
      // "Any" over a chip the widget would fill from its default is sent as null, which clears it
      if (control.defaulted === true) { args[control.arg] = null; }
      continue;
    }
    if (set === undefined && 'relative' in value) { continue; }
    args[control.arg] = resolveArgValue(value, now, zone, weekStart);
  }
  return args;
}


/** The request that asks the agent to make a widget from a run's fn and args (it proposes; the person saves). */
export function saveWidgetRequest(fn: QualifiedName, args: Json | undefined): string {
  const asked = args === undefined || (typeof args === 'object' && args !== null && Object.keys(args).length === 0) ? '' : ` with ${JSON.stringify(args)}`;
  return `Make a widget from ${fn}${asked} that I can open again (use widgets/make_widget). Keep controls for its arguments and the visuals that fit.`;
}


// ─── Staged chips ─────────────────────────────────────────────────────────────

/** When and where chips resolve relative dates (a test passes a fixed one). */
export interface ChipClock {
  now(): Date;
  zone(): string;
  /** The first day of the week (1 Monday … 7 Sunday); Monday when absent or undefined. */
  weekStart?(): number | undefined;
}

const SYSTEM_CLOCK: ChipClock = { now: () => new Date(), zone: localZone, weekStart: () => localWeekStart() };

/** A widget result's chip row, read from what the result view last drew (its latest run's output). */
export function controlsOf(value: Json | undefined): readonly WidgetShownControl[] {
  const parsed = WidgetResult.safeParse(value);
  return parsed.success ? parsed.data.controls : [];
}

/**
 * One chip row's state: changes staged and applied together through the result view (`controls.run`, which runs the
 * level again with other args), a preset applied at once. Chip values not staged are the ones the level ran with.
 */
export class ChipState {
  readonly #view: () => ResultControls;
  readonly #clock: ChipClock;
  /** Chip values changed but not applied yet (`null` is "Any"). */
  readonly staged = shallowRef<Readonly<Record<string, ChipValue>>>({});

  constructor(view: () => ResultControls, clock: ChipClock = SYSTEM_CLOCK) {
    this.#view = view;
    this.#clock = clock;
  }

  /** The chips of the level shown. */
  readonly controls = computed(() => controlsOf(this.#view().value));
  /** Whether the chip row has changes to apply. */
  readonly dirty = computed(() => this.controls.value.some((c) => Object.hasOwn(this.staged.value, c.arg) && !sameValue(this.staged.value[c.arg], c.value)));

  /** A chip's value now: staged, else the one it ran with. */
  value(arg: string): ChipValue | undefined {
    if (Object.hasOwn(this.staged.value, arg)) { return this.staged.value[arg]; }
    return this.controls.value.find((c) => c.arg === arg)?.value;
  }

  /** Stage a chip's value (`null` is "Any"). */
  stage(arg: string, value: ChipValue): void {
    this.staged.value = { ...this.staged.value, [arg]: value };
  }

  /** Drop the staged chip values. */
  discard(): void {
    this.staged.value = {};
  }

  /** Run with the staged chip values (each chip's, else the one it ran with); whether it worked. */
  async apply(): Promise<boolean> {
    const ok = await this.#view().run(chipArgs(this.controls.value, this.staged.value, this.#clock.now(), this.#clock.zone(), this.#clock.weekStart?.()));
    if (ok) { this.discard(); }
    return ok;
  }

  /** A preset: set its args and run at once. */
  async preset(preset: WidgetPreset): Promise<boolean> {
    this.staged.value = { ...this.staged.value, ...preset.sets };
    return this.apply();
  }
}
