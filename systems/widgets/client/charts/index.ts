/**
 * The chart families as the client registers them in the hub's visual registry (`client({ visuals: { [HUB_VISUALS]:
 * … } })`): one component per family, each drawing `ChartVisual` with its family, so the result view mounts a chart
 * like any system's visual (it gets `VisualView` and the widgets system's client, and emits `drill` and `range`).
 */
import { VISUAL_EMITS, type VisualEntry, type VisualView, type WithSystem } from '@fnloom/sdk';
import { defineComponent, h, markRaw, type Component } from 'vue';
import type { ChartFamily } from '../../shared/charts.ts';
import type { WidgetsContract } from '../../shared/index.ts';
import ChartVisual from './ChartVisual.vue';

type Defs = WidgetsContract['defs'];

/** Every prop a visual is drawn with (`VisualView`, and the system's client), declared so none falls through as an attribute. */
const VIEW_PROPS = ['table', 'facts', 'bind', 'style', 'palette', 'title', 'opener', 'options', 'system'] as const;

/**
 * A family's component: it declares the view's props (a visual's `style` is the style picked, which an undeclared
 * prop would hand on as CSS) and draws the chart with its family, passing its `drill` and `range` on.
 */
export function chartComponent(family: ChartFamily): Component<VisualView & WithSystem<Defs>> {
  return markRaw(defineComponent((props: VisualView & WithSystem<Defs>, { emit }) => () => h(ChartVisual, {
    table: props.table, facts: props.facts, bind: props.bind, chartStyle: props.style, palette: props.palette, title: props.title, opener: props.opener, options: props.options, family,
    onDrill: (row: number) => { emit('drill', row); }, onRange: (range: { from: string; to: string }) => { emit('range', range); },
    // the props' types are VisualView's (the setup's signature); the names only keep them from falling through
    // eslint-disable-next-line vue/require-prop-types -- typed by the setup function's VisualView, checked by vue-tsc
  }), { name: `Chart-${family}`, props: [...VIEW_PROPS], emits: VISUAL_EMITS }));
}

const entry = (family: ChartFamily): VisualEntry<Defs> => ({ component: chartComponent(family) });

/** Every chart family's registry entry, by name (`CHART_FAMILIES`, the contract's `contributes`). */
export const CHART_ENTRIES: Readonly<Record<ChartFamily, VisualEntry<Defs>>> = {
  part: entry('part'), category: entry('category'), time: entry('time'), distribution: entry('distribution'), crosstab: entry('crosstab'),
  calendar: entry('calendar'), timeline: entry('timeline'), network: entry('network'), hierarchy: entry('hierarchy'), gauge: entry('gauge'),
  finance: entry('finance'), range: entry('range'), profile: entry('profile'), progress: entry('progress'),
};
