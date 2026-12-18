<script setup lang="ts">
/**
 * A chart family drawn with ECharts (vue-echarts, bundled with the widgets system): the family's option from the
 * table, binding and style, the palette's theme (set again on a theme change, no remount), SVG under `SVG_MAX_POINTS`
 * marks and canvas above, coarse-pointer hit testing, and a resize with its frame. A click on a mark that stands for
 * one row emits `drill` (where nothing opens from a mark, no drill and no row menu, the marks don't point); a zoom of a
 * range axis, or a calendar's period, emits `range` (debounced). While mounted it offers PNG and SVG export to the
 * result view around it (the sdk's `VISUAL_IMAGE`). A family that can't lay this data out says why instead.
 *
 * A family that draws row labels beside the chart (a gantt's `side`) gets them as a column of the page, lined up with
 * its lanes, and the chart scrolls sideways inside its own scroller when it is wider than the room left (`minWidth`),
 * with a fade at the edge that has more; the labels stay put. A picture of it draws the labels in (`picture`).
 */
import { APP_COMPONENTS, VISUAL_DRILLABLE, VISUAL_EMITS, VISUAL_IMAGE, type VisualRowOpener, type VisualView } from '@fnloom/sdk';
import { z } from 'zod';
import { computed, inject, onBeforeUnmount, ref, watch } from 'vue';
import VChart from 'vue-echarts';
import type { ChartFamily } from '../../shared/charts.ts';
import { isoOf, type ChartClick, type ChartDraw, type RangeAxis } from './chart-data.ts';
import { chartTheme } from './echarts-setup.ts';
import { chartImage } from './export.ts';
import { drawChart } from './chart-options.ts';
import { PHONE_WIDTH, useMediaQuery, useWidth } from './size.ts';

/** Above this many marks a chart draws on canvas; below it in SVG (crisper text, prints cleanly). */
const SVG_MAX_POINTS = 2000;
/** The usual chart height, in pixels. */
const CHART_HEIGHT = 320;
/** How long a zoom rests before it sets the range. */
const RANGE_DEBOUNCE_MS = 400;

defineOptions({ inheritAttrs: false });
/**
 * Its props, declared here rather than as `VisualView`'s type: a system bundle's build can't always read a type from
 * another package, and an undeclared `style` would arrive as CSS. The style picked is `chartStyle` here (the registry
 * component in `index.ts` hands the view's `style` on as it).
 */
interface ChartProps {
  table: VisualView['table'];
  facts: VisualView['facts'];
  bind: VisualView['bind'];
  chartStyle: string;
  palette: VisualView['palette'];
  title?: string | undefined;
  opener?: VisualRowOpener | undefined;
  family: ChartFamily;
  /** The chart's look (`ChartOptions`: colours, legend, value axis, value labels); absent: the family's own. */
  options?: VisualView['options'];
}
const props = defineProps<ChartProps>();
const emit = defineEmits(VISUAL_EMITS);

const frame = ref<HTMLElement | null>(null);
const width = useWidth(frame);
const phone = computed(() => width.value > 0 && width.value < PHONE_WIDTH);
/** Periods back from the latest (the calendar). */
const shift = ref(0);
watch(() => [props.table, props.chartStyle] as const, () => { shift.value = 0; });

const built = computed(() => drawChart(props.family, {
  table: props.table, facts: props.facts, bind: props.bind, style: props.chartStyle, palette: props.palette, phone: phone.value, shift: shift.value,
}, props.options));
const draw = computed((): ChartDraw | undefined => ('problem' in built.value ? undefined : built.value));
const problem = computed(() => ('problem' in built.value ? built.value.problem : undefined));
const theme = computed(() => chartTheme(props.palette));
/** Charts draw at once, without their entry animation, for a person who asks for reduced motion (and for screenshots). */
const still = useMediaQuery('(prefers-reduced-motion: reduce)');
/** The app's own buttons (the calendar's earlier and later), else plain ones (a test with no app around it). */
const app = inject(APP_COMPONENTS, undefined);

/** Whether a mark opens anything (a drill, or the row's menu): if not, the marks don't point. */
const drillable = inject(VISUAL_DRILLABLE, undefined);
const clickable = computed(() => drillable === undefined || drillable.value || props.opener !== undefined);
/** The option drawn: without the entry animation when asked, and with marks that don't point when they open nothing. */
const option = computed(() => {
  const shown = draw.value?.option;
  if (shown === undefined) { return undefined; }
  const base = still.value ? { ...shown, animation: false } : shown;
  if (clickable.value) { return base; }
  const series = base.series;
  return { ...base, series: (Array.isArray(series) ? series : series === undefined ? [] : [series]).map((one: object) => ({ ...one, cursor: 'default' })) };
});

/** The label column beside the chart, and the scroller's fades at the edges that have more to see. */
const side = computed(() => draw.value?.side);
const scroller = ref<HTMLElement | null>(null);
const fade = ref({ start: false, end: false });
function onScroll(): void {
  const el = scroller.value;
  if (el === null) { fade.value = { start: false, end: false }; return; }
  fade.value = { start: el.scrollLeft > 1, end: el.scrollLeft + el.clientWidth < el.scrollWidth - 1 };
}
watch([width, draw], () => { requestAnimationFrame(onScroll); }, { flush: 'post' });
const chartWidth = computed(() => (draw.value?.minWidth === undefined ? undefined : `${String(draw.value.minWidth)}px`));

const renderer = computed((): 'canvas' | 'svg' => ((draw.value?.points ?? 0) > SVG_MAX_POINTS ? 'canvas' : 'svg'));
const initOptions = computed(() => ({ renderer: renderer.value, useCoarsePointer: true, pointerSize: 24 }));
const height = computed(() => `${String(draw.value?.height ?? CHART_HEIGHT)}px`);

function onClick(event: ChartClick): void {
  const row = draw.value?.rowOf?.(event);
  if (row !== undefined && row >= 0) { emit('drill', row); }
}

const chart = ref<InstanceType<typeof VChart> | null>(null);
const ZoomState = z.object({ dataZoom: z.array(z.object({ startValue: z.union([z.number(), z.string()]).optional(), endValue: z.union([z.number(), z.string()]).optional() })).optional() });
let resting: ReturnType<typeof setTimeout> | undefined;

/** A zoom end as the range's value: an ISO day or instant on a time axis, the category's value on a category axis. */
function rangeValue(axis: RangeAxis, value: number | string | undefined): string | undefined {
  if (value === undefined) { return undefined; }
  if (axis.kind === 'time') { return typeof value === 'number' ? isoOf(value, axis.day) : value; }
  const at = typeof value === 'number' ? axis.values[value] : value;
  return at === undefined || at === null ? undefined : String(at);
}

function onZoom(): void {
  const axis = draw.value?.range;
  if (axis === undefined) { return; }
  clearTimeout(resting);
  resting = setTimeout(() => {
    const state = ZoomState.safeParse(chart.value?.getOption());
    const [zoomed] = state.success ? state.data.dataZoom ?? [] : [];
    const from = rangeValue(axis, zoomed?.startValue); const to = rangeValue(axis, zoomed?.endValue);
    if (from !== undefined && to !== undefined) { emit('range', { from, to }); }
  }, RANGE_DEBOUNCE_MS);
}

function moveBy(step: number): void {
  shift.value = Math.max(0, shift.value + step);
  const period = draw.value?.period;
  if (period !== undefined) { emit('range', { from: period.from, to: period.to }); }
}

const slot = inject(VISUAL_IMAGE, undefined);
watch(draw, (shown) => {
  slot?.set(shown === undefined ? undefined : (kind) => chartImage({
    option: shown.picture ?? shown.option, theme: theme.value, width: frame.value?.clientWidth ?? PHONE_WIDTH, height: draw.value?.height ?? CHART_HEIGHT, background: props.palette.surface,
  }, kind));
}, { immediate: true });
onBeforeUnmount(() => { clearTimeout(resting); slot?.set(undefined); });
</script>

<template>
  <div ref="frame" class="chart" data-testid="chart-visual" :data-family="family" :data-style="chartStyle" :data-renderer="renderer" :style="{ '--chart-h': height }">
    <div v-if="draw?.period" class="period" data-testid="chart-period">
      <component
        :is="app?.Button ?? 'button'" variant="ghost" size="sm" icon="chevron-left" aria-label="Earlier" title="Earlier" :disabled="!draw.period.before"
        data-testid="chart-period-earlier" @click="moveBy(1)"
      >
        <template v-if="!app">‹</template>
      </component>
      <span class="label">{{ draw.period.label }}</span>
      <component
        :is="app?.Button ?? 'button'" variant="ghost" size="sm" icon="chevron-right" aria-label="Later" title="Later" :disabled="shift === 0"
        data-testid="chart-period-later" @click="moveBy(-1)"
      >
        <template v-if="!app">›</template>
      </component>
    </div>
    <p v-if="problem" class="problem" data-testid="chart-problem">{{ problem }}</p>
    <div
      v-else-if="draw && side" class="sided" data-testid="chart-sided"
      :style="{ '--side-w': `${side.width}px`, '--side-top': `${side.top}px`, '--side-row': `${side.rowHeight}px`, '--chart-ground': palette.surface }"
    >
      <ol class="side" data-testid="chart-side" :aria-label="title ? `${title}: rows` : 'Rows'">
        <li
          v-for="(row, at) in side.rows" :key="at" :class="{ header: row.header, nested: row.nested, late: row.late, critical: row.critical }" :title="row.text"
          :style="{ top: `calc(var(--side-top) + ${at} * var(--side-row))` }"
        >
          <span class="text">{{ row.text }}</span>
          <span v-if="row.late" class="mark" data-testid="chart-side-late">late</span>
        </li>
      </ol>
      <div class="scroll-wrap" :class="{ 'fade-start': fade.start, 'fade-end': fade.end }">
        <div ref="scroller" class="scroller" data-testid="chart-scroller" tabindex="0" role="region" :aria-label="title ? `${title}, scrolls sideways` : 'Chart, scrolls sideways'" @scroll.passive="onScroll">
          <VChart
            :key="renderer" ref="chart" class="canvas" :style="{ minWidth: chartWidth }" :option="option ?? draw.option" :theme="theme" :init-options="initOptions" autoresize
            :aria-label="title" @click="onClick" @datazoom="onZoom"
          />
        </div>
      </div>
    </div>
    <VChart
      v-else-if="draw" :key="renderer" ref="chart" class="canvas" :option="option ?? draw.option" :theme="theme" :init-options="initOptions" autoresize
      :aria-label="title" @click="onClick" @datazoom="onZoom"
    />
    <ul v-if="draw?.key" class="key" data-testid="chart-key">
      <li v-for="item in draw.key" :key="item.label">
        <svg width="28" height="10" viewBox="0 0 28 10" aria-hidden="true">
          <line x1="1" y1="5" :x2="item.arrow ? 21 : 27" y2="5" :stroke="item.colour" stroke-width="2" :stroke-dasharray="item.line === 'dashed' ? '5 3' : item.line === 'dotted' ? '1.5 2.5' : undefined" stroke-linecap="round" />
          <polygon v-if="item.arrow" points="27,5 20,1.5 20,8.5" :fill="item.colour" />
        </svg>
        <span>{{ item.label }}</span>
      </li>
    </ul>
  </div>
</template>

<style scoped>
.chart { display: grid; gap: var(--space-1); width: 100%; min-width: 0; }
.canvas { width: 100%; min-width: 0; height: var(--chart-full, var(--chart-h)); }
.period { display: flex; align-items: center; justify-content: center; gap: var(--space-2); }
.period .label { min-width: 10ch; color: var(--text); font-size: var(--text-sm); font-weight: var(--weight-medium); text-align: center; }
.sided { position: relative; display: grid; grid-template-columns: var(--side-w) minmax(0, 1fr); min-width: 0; }
.side { position: relative; margin: 0; padding: 0; list-style: none; height: var(--chart-full, var(--chart-h)); border-right: 1px solid var(--border); }
.side li {
  position: absolute; left: 0; right: 0; display: flex; align-items: center; gap: var(--space-1); height: var(--side-row); padding: 0 var(--space-2) 0 var(--space-1);
  color: var(--text); font-size: var(--text-xs); line-height: 1.2;
}
.side li .text { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.side li.header { font-weight: var(--weight-strong); }
.side li.nested { padding-left: var(--space-3); }
.side li.critical .text { color: var(--danger); }
.side li .mark { flex: none; padding: 0 4px; border-radius: var(--radius-sm); background: var(--danger-soft, transparent); color: var(--danger); font-size: 10px; font-weight: var(--weight-medium); }
.scroll-wrap { position: relative; min-width: 0; }
.scroll-wrap::before, .scroll-wrap::after { content: ''; position: absolute; top: 0; bottom: 0; z-index: 1; width: 28px; pointer-events: none; opacity: 0; transition: opacity var(--fast, 120ms); }
.scroll-wrap::before { left: 0; background: linear-gradient(to right, var(--chart-ground), transparent); }
.scroll-wrap::after { right: 0; background: linear-gradient(to left, var(--chart-ground), transparent); }
.scroll-wrap.fade-start::before, .scroll-wrap.fade-end::after { opacity: 1; }
.scroller { overflow-x: auto; overflow-y: hidden; overscroll-behavior-x: contain; -webkit-overflow-scrolling: touch; scrollbar-width: thin; }
.scroller:focus-visible { outline: 2px solid var(--ring); outline-offset: -2px; }
.key { display: flex; flex-wrap: wrap; justify-content: center; gap: var(--space-1) var(--space-3); margin: 0; padding: 0; list-style: none; color: var(--text-dim); font-size: var(--text-xs); }
.key li { display: inline-flex; align-items: center; gap: var(--space-1); }
.problem { margin: 0; padding: var(--space-4); border: 1px dashed var(--border-strong); border-radius: var(--radius); color: var(--text-dim); font-size: var(--text-sm); }
</style>
