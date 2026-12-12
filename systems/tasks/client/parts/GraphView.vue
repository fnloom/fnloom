<script setup lang="ts">
/**
 * The graph view, drawn with Cytoscape.js (bundled with this client: a system's build is one file) like the app's graph page: each task a node coloured by
 * its state and sized by its estimate, a red ring when it is overdue and a heavy outline on the critical path; each
 * relation an edge styled by its kind (the kinds shown are chosen above it, `?kinds=`); laid out top to bottom by
 * level (`layOut`). Pan and zoom by drag, wheel or pinch; hovering a task lights its neighbours; a click or tap opens
 * the details panel with Open. It follows light and dark, fits again when its box changes size, and on a phone it is
 * read-only with "Show as a list".
 */
import cytoscape, { type Core, type ElementDefinition, type EventObjectNode, type NodeSingular } from 'cytoscape';
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import { RELATION_KINDS, type RelationKind, type TaskRow } from '../../shared/index.ts';
import { useTasks } from '../context.ts';
import { assigneeLabel, dueWords, durationWords } from '../logic/format.ts';
import { DEFAULT_KINDS, EDGE_STYLES, layOut, nodeLooks, shownEdges } from '../logic/graph.ts';
import { useFilters, useTaskGraph } from '../loaders.ts';
import { useWidth } from '../size.ts';
import { useDark } from '../theme.ts';
import FilterBar from './FilterBar.vue';
import StateBadge from './StateBadge.vue';

const tasks = useTasks();
const { host, me, now, setup } = tasks;
const { Button, LoadState, Icon } = host.components;
const filters = useFilters();
const graph = useTaskGraph(filters);
const dark = useDark();
const frame = ref<HTMLElement | null>(null);
const canvas = ref<HTMLElement | null>(null);
const { narrow } = useWidth(frame);
const cy = shallowRef<Core | undefined>(undefined);
const problem = ref('');
const picked = shallowRef<TaskRow | undefined>(undefined);
const hovered = shallowRef<{ task: TaskRow; x: number; y: number } | undefined>(undefined);

const kindsText = host.query.bind('kinds', DEFAULT_KINDS.join(','));
const kinds = computed((): RelationKind[] => kindsText.value.split(',').flatMap((k) => { const kind = RELATION_KINDS.find((one) => one === k); return kind === undefined ? [] : [kind]; }));
/** Whether the links shown differ from the usual ones (counted on the phone's Filters button). */
const kindsChanged = computed(() => [...kinds.value].sort().join(',') !== [...DEFAULT_KINDS].sort().join(','));
const toggleKind = (kind: RelationKind) => { kindsText.value = (kinds.value.includes(kind) ? kinds.value.filter((k) => k !== kind) : [...kinds.value, kind]).join(','); };
const states = computed(() => [...new Set(graph.tasks.value.map((t) => t.state))]);
const count = computed(() => (graph.loaded.value ? `${String(graph.tasks.value.length)} tasks${graph.more.value ? '+' : ''}` : ''));
const byId = computed(() => new Map(graph.tasks.value.map((t) => [t.id, t])));

/** The elements to draw: nodes at their places, edges of the kinds shown. */
function elements(): ElementDefinition[] {
  const looks = nodeLooks(graph.tasks.value, now.value, dark.value, (state) => setup.look('state', state).color);
  const edges = shownEdges(graph.tasks.value, graph.relations.value, kinds.value);
  const places = layOut(graph.tasks.value, edges);
  const ring = setup.look('marker', 'overdue').color;
  return [
    ...looks.map((look): ElementDefinition => ({
      group: 'nodes', data: { id: look.id, label: look.label, color: look.color, size: look.size, ring },
      position: places.get(look.id) ?? { x: 0, y: 0 },
      classes: [look.overdue ? 'overdue' : '', look.critical ? 'critical' : '', look.state].filter((c) => c !== '').join(' '),
    })),
    ...edges.map((edge, i): ElementDefinition => ({ group: 'edges', data: { id: `e${String(i)}`, source: edge.from, target: edge.to, kind: edge.kind }, classes: edge.kind })),
  ];
}

/** The graph's style: the theme's colours, each kind's line. */
function style(): unknown[] {
  const text = dark.value ? '#e6e7ea' : '#1d1f24';
  const line = dark.value ? '#8a8f9a' : '#8b909b';
  const critical = setup.look('marker', 'critical').color;
  return [
    { selector: 'node', style: { 'background-color': 'data(color)', width: 'data(size)', height: 'data(size)', label: 'data(label)', color: text, 'font-size': 12, 'text-valign': 'bottom', 'text-margin-y': 6, 'text-wrap': 'wrap', 'text-max-width': '130px', 'border-width': 0, 'min-zoomed-font-size': 7 } },
    { selector: 'node.critical', style: { 'border-width': 3, 'border-color': critical, 'border-style': 'double' } },
    { selector: 'node.overdue', style: { 'outline-width': 4, 'outline-color': 'data(ring)', 'outline-offset': 2 } },
    { selector: 'node.done, node.cancelled', style: { opacity: 0.75 } },
    { selector: 'edge', style: { width: 1.5, 'line-color': line, 'target-arrow-color': line, 'curve-style': 'bezier', 'arrow-scale': 0.9 } },
    ...RELATION_KINDS.map((kind) => {
      const look = EDGE_STYLES[kind];
      const lineColor = setup.look('relation', kind).color;
      return { selector: `edge.${kind}`, style: { 'line-color': lineColor, 'target-arrow-color': lineColor, 'line-style': look.line, width: look.width, 'target-arrow-shape': look.arrow ? 'triangle' : 'none', opacity: look.faint ? 0.55 : 0.9 } };
    }),
    { selector: '.faded', style: { opacity: 0.15 } },
    { selector: 'node.lit', style: { 'font-weight': 'bold' } },
    { selector: 'edge.lit', style: { width: 3, opacity: 1 } },
  ];
}

/** Light a task's neighbourhood and fade the rest. */
function light(node: NodeSingular | undefined): void {
  const core = cy.value;
  if (core === undefined) { return; }
  core.elements().removeClass('lit faded');
  if (node === undefined) { return; }
  const near = node.closedNeighborhood();
  core.elements().not(near).addClass('faded');
  near.addClass('lit');
}

function draw(): void {
  const core = cy.value;
  if (core === undefined) { return; }
  picked.value = undefined;
  hovered.value = undefined;
  core.elements().remove();
  core.add(elements());
  core.style(style() as never); // eslint-disable-line @typescript-eslint/consistent-type-assertions -- Cytoscape's stylesheet type is loose JSON
  fit();
}

function fit(): void {
  const core = cy.value;
  if (core === undefined || core.elements().length === 0) { return; }
  core.fit(undefined, 32);
  if (core.zoom() > 1.3) { core.zoom(1.3); core.center(); }
}
const zoom = (by: number) => { const core = cy.value; if (core !== undefined) { core.zoom({ level: core.zoom() * by, renderedPosition: { x: core.width() / 2, y: core.height() / 2 } }); } };

let resize: ResizeObserver | undefined;
onMounted(() => {
  try {
    if (canvas.value === null) { return; }
    const core = cytoscape({ container: canvas.value, elements: [], layout: { name: 'preset' }, minZoom: 0.2, maxZoom: 3, wheelSensitivity: 0.3, boxSelectionEnabled: false, autoungrabify: true });
    core.on('mouseover', 'node', (event: EventObjectNode) => {
      light(event.target);
      const task = byId.value.get(event.target.id());
      const at = event.renderedPosition;
      hovered.value = task === undefined ? undefined : { task, x: at.x, y: at.y };
    });
    core.on('mouseout', 'node', () => { light(picked.value === undefined ? undefined : core.getElementById(picked.value.id)); hovered.value = undefined; });
    core.on('tap', 'node', (event: EventObjectNode) => { picked.value = byId.value.get(event.target.id()); light(event.target); hovered.value = undefined; });
    core.on('tap', (event) => { if (event.target === core) { picked.value = undefined; light(undefined); } });
    cy.value = core;
    draw();
    resize = new ResizeObserver(() => { core.resize(); fit(); });
    resize.observe(canvas.value);
  } catch (error) {
    problem.value = error instanceof Error ? error.message : 'The graph could not be drawn.';
  }
});
onBeforeUnmount(() => { resize?.disconnect(); cy.value?.destroy(); });
watch([() => graph.tasks.value, () => graph.relations.value, kinds, dark, () => setup.source.value], () => { void nextTick(draw); });

const hoverStyle = computed(() => {
  const at = hovered.value;
  const box = canvas.value;
  if (at === undefined || box === null) { return {}; }
  const width = Math.min(260, box.clientWidth - 16);
  return { left: `${String(Math.max(8, Math.min(at.x + 14, box.clientWidth - width - 8)))}px`, top: `${String(Math.min(at.y + 14, Math.max(8, box.clientHeight - 120)))}px`, width: `${String(width)}px` };
});
const listHref = computed(() => host.href({ page: 'list', query: { ...host.query.values, kinds: undefined } }));
const color = (state: TaskRow['state']) => setup.look('state', state).color;
</script>

<template>
  <section ref="frame" class="graph-view" data-testid="tasks-graph">
    <FilterBar :count="count" :view-count="kindsChanged ? 1 : 0">
      <template #default="{ sheet }">
        <fieldset v-if="sheet" class="sheet-kinds">
          <legend>Links shown</legend>
          <div class="kinds" role="group" aria-label="Relations shown">
            <button v-for="kind in RELATION_KINDS" :key="kind" type="button" class="kind" :aria-pressed="kinds.includes(kind)" :data-testid="`graph-kind-${kind}`" @click="toggleKind(kind)">
              <svg width="26" height="8" aria-hidden="true"><line x1="1" y1="4" x2="25" y2="4" stroke="currentColor" stroke-width="2" :stroke-dasharray="EDGE_STYLES[kind].line === 'dashed' ? '6 3' : EDGE_STYLES[kind].line === 'dotted' ? '2 3' : undefined" /></svg>
              {{ setup.look('relation', kind).label }}
            </button>
          </div>
        </fieldset>
      </template>
    </FilterBar>
    <div v-if="!narrow" class="kinds" role="group" aria-label="Relations shown">
      <button v-for="kind in RELATION_KINDS" :key="kind" type="button" class="kind" :aria-pressed="kinds.includes(kind)" :data-testid="`graph-kind-${kind}`" @click="toggleKind(kind)">
        <svg width="26" height="8" aria-hidden="true"><line x1="1" y1="4" x2="25" y2="4" stroke="currentColor" stroke-width="2" :stroke-dasharray="EDGE_STYLES[kind].line === 'dashed' ? '6 3' : EDGE_STYLES[kind].line === 'dotted' ? '2 3' : undefined" /></svg>
        {{ setup.look('relation', kind).label }}
      </button>
    </div>
    <component :is="LoadState" :loading="graph.loading.value" :problem="graph.problem.value || problem" :ready="graph.loaded.value" :empty="false" @retry="graph.reload">
      <span />
    </component>
    <div class="stage" :class="{ panel: picked !== undefined && !narrow }">
      <div class="frame">
        <div ref="canvas" class="canvas" data-testid="graph-canvas" role="img" :aria-label="`A graph of ${graph.tasks.value.length} tasks and how they connect`" />
        <p v-if="graph.loaded.value && graph.tasks.value.length === 0" class="empty">No tasks match these filters.</p>
        <a v-if="narrow" class="as-list" :href="listHref" data-testid="graph-as-list" @click.prevent="host.go({ page: 'list', query: { ...host.query.values, kinds: undefined } })">Show as a list</a>
        <div class="zoom">
          <component :is="Button" size="sm" variant="secondary" icon="zoom-in" aria-label="Zoom in" @click="zoom(1.25)" />
          <component :is="Button" size="sm" variant="secondary" icon="zoom-out" aria-label="Zoom out" @click="zoom(0.8)" />
          <component :is="Button" size="sm" variant="secondary" icon="maximize" aria-label="Fit the whole graph" data-testid="graph-fit" @click="fit" />
        </div>
        <ul class="legend" aria-label="States">
          <li v-for="state in states" :key="state"><span class="swatch" :style="{ background: color(state) }" />{{ setup.stateLabel(state) }}</li>
          <li><span class="swatch ring" :style="{ borderColor: setup.look('marker', 'overdue').color }" />{{ setup.look('marker', 'overdue').label }}</li>
          <li><span class="swatch crit" :style="{ borderColor: setup.look('marker', 'critical').color }" />{{ setup.look('marker', 'critical').label }}</li>
        </ul>
        <div v-if="hovered" class="hover" :style="hoverStyle" role="tooltip">
          <strong>{{ hovered.task.name }}</strong>
          <span>{{ setup.stateLabel(hovered.task.state) }} · {{ durationWords(hovered.task.estimate) }}</span>
          <span v-if="dueWords(hovered.task, now)" :class="{ late: dueWords(hovered.task, now)?.late }">{{ dueWords(hovered.task, now)?.text }}</span>
        </div>
      </div>
      <aside v-if="picked" class="details" data-testid="graph-details" :aria-label="`About ${picked.name}`">
        <div class="details-head">
          <h3>{{ picked.name }}</h3>
          <component :is="Button" size="sm" variant="ghost" icon="x" aria-label="Close" @click="picked = undefined; light(undefined)" />
        </div>
        <StateBadge :state="picked.state" :blocked="picked.blocked" :ready="picked.ready" :critical="picked.critical" />
        <dl>
          <dt>Assigned to</dt><dd><component :is="Icon" name="user" :size="13" /> {{ assigneeLabel(picked.assignee, me) }}</dd>
          <dt>Estimate</dt><dd>{{ durationWords(picked.estimate) }}</dd>
          <dt>Due</dt><dd :class="{ late: dueWords(picked, now)?.late }">{{ dueWords(picked, now)?.text ?? 'No due date' }}</dd>
          <dt>Level</dt><dd>{{ picked.level ?? '—' }}</dd>
          <dt>Slack</dt><dd>{{ picked.slack === undefined ? '—' : durationWords(picked.slack) }}</dd>
        </dl>
        <component :is="Button" variant="primary" size="sm" data-testid="graph-open" @click="tasks.openTask(picked.id)">Open</component>
      </aside>
    </div>
  </section>
</template>

<style scoped>
.graph-view { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-3); min-width: 0; }
.kinds { display: flex; flex-wrap: wrap; gap: var(--space-1); align-items: center; }
.kind { display: inline-flex; align-items: center; gap: 6px; padding: 3px 10px; border: 1px solid var(--border); border-radius: var(--radius-full); background: var(--surface); color: var(--text-dim); font: inherit; font-size: var(--text-sm); cursor: pointer; }
.kind[aria-pressed='true'] { border-color: var(--accent); color: var(--text); background: var(--accent-soft); }
.as-list { position: absolute; top: var(--space-2); left: var(--space-2); z-index: 1; padding: 2px 8px; border-radius: var(--radius-full); background: color-mix(in srgb, var(--surface) 85%, transparent); font-size: var(--text-sm); color: var(--accent); }
.sheet-kinds { border: 0; margin: 0; padding: 0; min-width: 0; }
.sheet-kinds legend { padding: 0; margin-bottom: var(--space-1); font-size: var(--text-sm); color: var(--text-dim); }
.stage { display: grid; gap: var(--space-3); min-width: 0; }
.stage.panel { grid-template-columns: minmax(0, 1fr) 18rem; }
.frame { position: relative; min-width: 0; height: min(70vh, 680px); border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); overflow: hidden; }
.canvas { position: absolute; inset: 0; touch-action: none; }
.empty { position: absolute; inset: 0; display: grid; place-items: center; margin: 0; color: var(--text-dim); }
.zoom { position: absolute; top: var(--space-2); right: var(--space-2); display: flex; flex-direction: column; gap: var(--space-1); }
.legend { position: absolute; left: var(--space-2); bottom: var(--space-2); display: flex; flex-wrap: wrap; gap: var(--space-1) var(--space-3); max-width: calc(100% - 4rem); margin: 0; padding: var(--space-1) var(--space-2); list-style: none; border-radius: var(--radius); background: color-mix(in srgb, var(--surface) 88%, transparent); font-size: var(--text-xs); color: var(--text-dim); }
.legend li { display: inline-flex; align-items: center; gap: 4px; }
.swatch { width: 10px; height: 10px; border-radius: 50%; }
.swatch.ring { border: 2px solid var(--danger); background: transparent; }
.swatch.crit { border: 3px double var(--text); background: transparent; }
.hover { position: absolute; display: grid; gap: 2px; padding: var(--space-2); border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface); box-shadow: var(--shadow); font-size: var(--text-sm); pointer-events: none; }
.details { display: grid; align-content: start; gap: var(--space-2); padding: var(--space-3); border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); min-width: 0; }
.details-head { display: flex; justify-content: space-between; gap: var(--space-2); }
.details h3 { margin: 0; font-size: var(--text-md); overflow-wrap: anywhere; }
dl { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: var(--space-1) var(--space-3); margin: 0; font-size: var(--text-sm); }
dt { color: var(--text-dim); }
dd { margin: 0; }
.late { color: var(--danger); }
@media (max-width: 720px) { .frame { height: max(22rem, calc(100dvh - var(--topbar, 56px) - 10.5rem)); } .graph-view { gap: var(--space-2); } }
</style>
